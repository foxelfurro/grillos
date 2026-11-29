import json
import logging
import math
import os
import queue
import re
import signal
import sqlite3
import subprocess
import threading
import time
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import paho.mqtt.client as mqtt
import requests


QUEUE_SIZE = 256
HTTP_TIMEOUT = (3, 10)
HTTP_ATTEMPTS = 3
RETRY_LATER_SECONDS = 60
DEVICE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
MQ135_MAXIMO = 1023


def parse_mq135(reading, device):
    if "mq135" not in reading:
        return None
    value = reading["mq135"]
    if type(value) is int and 0 <= value <= MQ135_MAXIMO:
        return value
    # Un valor inválido no debe costar la lectura de temperatura y humedad:
    # el servidor la rechazaría entera, así que solo se omite este campo.
    logging.warning("mq135 de %s descartado: tipo %s o fuera de rango", device, type(value).__name__)
    return None


def parse_reading(payload, default_device):
    reading = json.loads(payload)
    if not isinstance(reading, dict):
        raise ValueError("se esperaba un objeto JSON")
    temperature = reading.get("temperatura")
    humidity = reading.get("humedad")
    if type(temperature) not in (int, float) or not math.isfinite(temperature):
        raise ValueError("temperatura inválida")
    if type(humidity) not in (int, float) or not 0 <= humidity <= 100:
        raise ValueError("humedad inválida")
    # Cada sensor se identifica en su mensaje; DEVICE_ID solo es el respaldo.
    device = reading.get("dispositivo", default_device)
    if not isinstance(device, str) or not DEVICE_RE.fullmatch(device):
        raise ValueError("dispositivo inválido")
    parsed = {
        "id": str(uuid.uuid4()),
        "dispositivo": device,
        "capturado_en": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "temperatura": temperature,
        "humedad": humidity,
    }
    mq135 = parse_mq135(reading, device)
    if mq135 is not None:
        parsed["mq135"] = mq135
    return parsed


def enqueue_reading(received, message, device_id):
    # Productor MQTT: valida y encola. Queue protege su sección crítica.
    if message.retain:
        return
    try:
        reading = parse_reading(message.payload, device_id)
    except (ValueError, OverflowError, RecursionError) as error:
        logging.warning("Lectura MQTT descartada: %s", error)
        return

    try:
        received.put_nowait(reading)
    except queue.Full:
        # Un solo productor. Si el consumidor ya hizo sitio, puede estar vacía.
        try:
            oldest = received.get_nowait()
        except queue.Empty:
            pass
        else:
            received.task_done()
            logging.warning("Cola llena; se descartó la lectura más antigua %s", oldest["id"])
        received.put_nowait(reading)
    logging.info("MQTT recibió %s; cola=%d", reading["id"], received.qsize())


def persist_readings(outbox, received, producer_done):
    # El consumidor local escribe en SQLite aunque HTTPS esté esperando respuesta.
    with closing(sqlite3.connect(outbox)) as database:
        while not producer_done.is_set() or not received.empty():
            try:
                reading = received.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                with database:
                    database.execute(
                        "INSERT INTO outbox (id, payload) VALUES (?, ?)",
                        (reading["id"], json.dumps(reading, allow_nan=False)),
                    )
            finally:
                received.task_done()


def deliver_reading(session, url, reading_id, payload, stopping):
    # El transmisor reutiliza el mismo cuerpo y UUID en todos los intentos.
    for attempt in range(1, HTTP_ATTEMPTS + 1):
        if stopping.is_set():
            return False
        try:
            with session.post(
                url, data=payload.encode(), timeout=HTTP_TIMEOUT, allow_redirects=False, stream=True,
            ) as response:
                status = response.status_code
            if 200 <= status < 300:
                logging.info("POST HTTP %d; lectura %s entregada", status, reading_id)
                return True
            if status in (400, 413):
                logging.warning("Lectura %s descartada por HTTP %d", reading_id, status)
                return True
            failure = f"HTTP {status}"
        except requests.RequestException as error:
            failure = type(error).__name__
        if attempt < HTTP_ATTEMPTS:
            delay = 2 ** attempt
            logging.warning("POST %s: %s; reintento %d en %d s", reading_id, failure, attempt + 1, delay)
            if stopping.wait(delay):
                return False
        else:
            logging.error("POST %s: %s; queda en SQLite para otro ciclo", reading_id, failure)
    return False


def transmit_readings(outbox, url, token, stopping):
    def bearer_auth(request):
        request.headers["Authorization"] = f"Bearer {token}"
        return request

    with closing(sqlite3.connect(outbox)) as database, requests.Session() as session:
        session.auth = bearer_auth
        session.headers["Content-Type"] = "application/json"
        # Los plazos son temporales. El esquema de la cola en disco sigue igual.
        database.execute("CREATE TEMP TABLE retry_schedule (id TEXT PRIMARY KEY, ready_at REAL NOT NULL)")
        while not stopping.is_set():
            row = database.execute(
                """SELECT outbox.id, outbox.payload FROM outbox
                   LEFT JOIN retry_schedule ON retry_schedule.id = outbox.id
                   WHERE retry_schedule.ready_at IS NULL OR retry_schedule.ready_at <= ?
                   ORDER BY outbox.rowid LIMIT 1""",
                (time.monotonic(),),
            ).fetchone()
            if row is None:
                stopping.wait(1)
                continue
            reading_id, payload = row
            finished = deliver_reading(session, url, reading_id, payload, stopping)
            with database:
                if finished:
                    database.execute("DELETE FROM outbox WHERE id = ?", (reading_id,))
                    database.execute("DELETE FROM retry_schedule WHERE id = ?", (reading_id,))
                elif not stopping.is_set():
                    database.execute(
                        "INSERT OR REPLACE INTO retry_schedule (id, ready_at) VALUES (?, ?)",
                        (reading_id, time.monotonic() + RETRY_LATER_SECONDS),
                    )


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
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(threadName)s %(message)s")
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
    if not DEVICE_RE.fullmatch(device_id):
        raise SystemExit(
            "DEVICE_ID debe tener de 1 a 64 caracteres, empezar con una letra o número "
            "y usar solo letras ASCII, números, punto, guion o guion bajo."
        )
    topic = os.environ.get("MQTT_TOPIC", "rancho/sensores")
    outbox = Path(os.environ["OUTBOX_PATH"])
    received = queue.Queue(maxsize=QUEUE_SIZE)
    stopping = threading.Event()
    producer_done = threading.Event()
    worker_failed = threading.Event()

    def stop(signum, frame):
        stopping.set()

    def run_worker(target, *args):
        try:
            target(*args)
        except Exception:
            logging.exception("Falló el trabajador %s", target.__name__)
            worker_failed.set()
            stopping.set()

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
        if not stopping.is_set():
            enqueue_reading(received, message, device_id)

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

    with closing(sqlite3.connect(outbox)) as database, database:
        database.execute("PRAGMA journal_mode=WAL")
        database.execute("CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")

    writer = threading.Thread(
        name="sqlite", target=run_worker, args=(persist_readings, outbox, received, producer_done),
    )
    transmitter = threading.Thread(
        name="https", target=run_worker, args=(transmit_readings, outbox, url, token, stopping),
    )
    writer.start()
    transmitter.start()
    try:
        client.loop_start()
        stopping.wait()
    finally:
        stopping.set()
        try:
            client.disconnect()
        finally:
            client.loop_stop()
            producer_done.set()
            writer.join()
            transmitter.join()
    if worker_failed.is_set():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
