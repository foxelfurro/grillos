import json
import logging
import math
import os
import re
import signal
import sqlite3
import subprocess
import threading
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import paho.mqtt.client as mqtt


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def parse_reading(payload, device_id):
    reading = json.loads(payload)
    if not isinstance(reading, dict):
        raise ValueError("se esperaba un objeto JSON")
    temperature = reading.get("temperatura")
    humidity = reading.get("humedad")
    if type(temperature) not in (int, float) or not math.isfinite(temperature):
        raise ValueError("temperatura inválida")
    if type(humidity) not in (int, float) or not 0 <= humidity <= 100:
        raise ValueError("humedad inválida")
    return {
        "id": str(uuid.uuid4()),
        "dispositivo": device_id,
        "capturado_en": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "temperatura": temperature,
        "humedad": humidity,
    }


def post_reading(opener, url, token, payload):
    request = Request(
        url,
        data=payload.encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with opener.open(request, timeout=15) as response:
        if not 200 <= response.status < 300:
            raise URLError(f"Respuesta HTTP {response.status}")


def wait_for_clock(stopping):
    logging.info("Esperando que se sincronice el reloj por NTP.")
    while not stopping.is_set():
        try:
            status = subprocess.run(
                ["timedatectl", "show", "--property=NTPSynchronized"],
                capture_output=True,
                text=True,
                check=True,
                timeout=5,
            )
        except (OSError, subprocess.SubprocessError) as error:
            raise SystemExit(f"No se pudo verificar la sincronización NTP con timedatectl: {error}")
        if status.stdout.strip() == "NTPSynchronized=yes":
            return
        stopping.wait(5)


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    url = os.environ.get("INGEST_URL", "")
    token = os.environ.get("INGEST_TOKEN", "")
    endpoint = urlsplit(url)
    if (
        endpoint.scheme != "https"
        or not endpoint.hostname
        or endpoint.username is not None
        or endpoint.password is not None
        or endpoint.fragment
        or not token
    ):
        raise SystemExit("Define una INGEST_URL HTTPS y el INGEST_TOKEN antes de iniciar.")

    device_id = os.environ.get("DEVICE_ID", "esp8266-rancho-01")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", device_id):
        raise SystemExit(
            "DEVICE_ID debe tener de 1 a 64 caracteres, empezar con una letra o número "
            "y usar solo letras ASCII, números, punto, guion o guion bajo."
        )
    topic = os.environ.get("MQTT_TOPIC", "rancho/sensores")
    outbox = Path(os.environ["OUTBOX_PATH"])
    opener = build_opener(NoRedirect)
    stopping = threading.Event()
    pending = threading.Event()

    def stop(signum, frame):
        stopping.set()
        pending.set()

    def on_connect(client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            logging.error("Mosquitto rechazó la conexión: %s", reason_code)
            return
        client.subscribe(topic, qos=0)

    def on_subscribe(client, userdata, mid, reason_codes, properties):
        if any(code.is_failure for code in reason_codes):
            logging.error("Mosquitto rechazó la suscripción a %s", topic)
            return
        logging.info("Suscrito a %s", topic)

    def on_message(client, userdata, message):
        if stopping.is_set() or message.retain:
            return
        try:
            reading = parse_reading(message.payload, device_id)
        except (ValueError, OverflowError) as error:
            logging.warning("Lectura MQTT descartada: %s", error)
            return
        try:
            with closing(sqlite3.connect(outbox)) as database, database:
                database.execute(
                    "INSERT INTO outbox (id, payload) VALUES (?, ?)",
                    (reading["id"], json.dumps(reading, allow_nan=False)),
                )
        except sqlite3.Error:
            logging.exception("No se pudo guardar la lectura MQTT en la cola local")
            return
        pending.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    wait_for_clock(stopping)
    if stopping.is_set():
        return

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    client.username_pw_set(os.environ["MQTT_USER"], os.environ["MQTT_PASSWORD"])
    client.on_connect = on_connect
    client.on_subscribe = on_subscribe
    client.on_message = on_message
    client.reconnect_delay_set(min_delay=1, max_delay=60)
    client.connect_async(os.environ.get("MQTT_HOST", "192.168.100.62"),
                         int(os.environ.get("MQTT_PORT", "1883")), keepalive=30)

    with closing(sqlite3.connect(outbox)) as database:
        with database:
            database.execute("PRAGMA journal_mode=WAL")
            database.execute("CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
        client.loop_start()
        delay = 2
        try:
            while not stopping.is_set():
                pending.clear()
                row = database.execute("SELECT id, payload FROM outbox ORDER BY rowid LIMIT 1").fetchone()
                if row is None:
                    pending.wait(timeout=5)
                    continue
                reading_id, payload = row
                try:
                    post_reading(opener, url, token, payload)
                except HTTPError as error:
                    with error:
                        if error.code in (400, 413):
                            with database:
                                database.execute("DELETE FROM outbox WHERE id = ?", (reading_id,))
                            logging.warning("Lectura %s descartada por HTTP %s", reading_id, error.code)
                            delay = 2
                            continue
                        logging.warning("Render devolvió HTTP %s; reintento en %s s", error.code, delay)
                except (URLError, OSError) as error:
                    logging.warning("Error de envío (%s); reintento en %s s", type(error).__name__, delay)
                else:
                    with database:
                        database.execute("DELETE FROM outbox WHERE id = ?", (reading_id,))
                    logging.info("Lectura entregada: %s", reading_id)
                    delay = 2
                    continue
                stopping.wait(delay)
                delay = min(60, delay * 2)
        finally:
            client.disconnect()
            client.loop_stop()


if __name__ == "__main__":
    main()
