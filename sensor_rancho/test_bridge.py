"""Pruebas del puente sin broker, conexión a Render ni credenciales reales."""

import json
import os
import queue
import signal
import sqlite3
import tempfile
import threading
import time
import unittest
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

import bridge


def mensaje(temperatura, retenido=False):
    return SimpleNamespace(
        retain=retenido,
        payload=json.dumps({
            "id": int(temperatura),
            "capturado_en": 2000 * int(temperatura),
            "dispositivo": "sensor-en-mqtt",
            "temperatura": temperatura,
            "humedad": 65,
            "mq135": 300 + int(temperatura),
        }).encode(),
    )


class BridgeTest(unittest.TestCase):
    def test_mqtt_sigue_recibiendo_y_el_post_reintenta_con_el_mismo_uuid(self):
        client = Mock()
        session = MagicMock()
        session.__enter__.return_value = session
        ready = threading.Event()
        slow_started = threading.Event()
        slow_finished = threading.Event()
        all_delivered = threading.Event()
        client.loop_start.side_effect = ready.set
        stored = {}
        attempts = []
        handlers = {}
        expected_temperatures = list(range(20, 28))

        def post(url, *, data, timeout, allow_redirects, stream):
            self.assertEqual(url, "https://example.test/api/lecturas")
            self.assertEqual(timeout, (3, 10))
            self.assertFalse(allow_redirects)
            self.assertTrue(stream)
            payload = json.loads(data)
            reading_id = payload["id"]
            response = MagicMock()
            response.__enter__.return_value = response
            response.status_code = 200 if reading_id in stored else 201
            stored.setdefault(reading_id, payload)
            attempts.append((reading_id, data))
            if len(attempts) == 1:
                # El backend guardó la fila, pero devolvió 500 tras la espera.
                slow_started.set()
                time.sleep(3)
                response.status_code = 500
                slow_finished.set()
            if len(stored) == len(expected_temperatures):
                all_delivered.set()
            return response

        session.post.side_effect = post
        with tempfile.TemporaryDirectory() as directory:
            outbox = Path(directory) / "outbox.sqlite3"
            environment = {
                "INGEST_URL": "https://example.test/api/lecturas",
                "INGEST_TOKEN": "token-de-prueba",
                "DEVICE_ID": "sensor-de-prueba",
                "OUTBOX_PATH": str(outbox),
                "MQTT_USER": "usuario",
                "MQTT_PASSWORD": "prueba",
            }
            with (
                patch.dict(os.environ, environment),
                patch.object(bridge.mqtt, "Client", return_value=client),
                patch.object(bridge.requests, "Session", return_value=session),
                patch.object(bridge, "wait_for_clock"),
                patch.object(bridge.signal, "signal", side_effect=handlers.__setitem__),
                ThreadPoolExecutor(max_workers=1) as executor,
            ):
                running = executor.submit(bridge.main)
                try:
                    self.assertTrue(ready.wait(5), "no arrancó MQTT")
                    client.on_message(client, None, mensaje(expected_temperatures[0]))
                    self.assertTrue(slow_started.wait(5), "no empezó el POST simulado")
                    started = time.monotonic()
                    client.on_message(client, None, mensaje(99, retenido=True))
                    for temperature in expected_temperatures[1:]:
                        client.on_message(client, None, mensaje(temperature))
                    self.assertLess(time.monotonic() - started, 1)
                    self.assertFalse(slow_finished.is_set(), "MQTT esperó al POST")
                    self.assertTrue(all_delivered.wait(10), "faltan lecturas")
                finally:
                    handler = handlers.get(signal.SIGTERM)
                    if handler is not None:
                        handler(signal.SIGTERM, None)
                    running.result(timeout=10)
            with closing(sqlite3.connect(outbox)) as database:
                self.assertEqual(database.execute("SELECT COUNT(*) FROM outbox").fetchone(), (0,))

        self.assertEqual(len(stored), len(expected_temperatures))
        self.assertCountEqual(
            [item["temperatura"] for item in stored.values()], expected_temperatures,
        )
        for reading_id, item in stored.items():
            self.assertEqual(uuid.UUID(reading_id).version, 4)
            self.assertEqual(set(item), {"id", "capturado_en", "dispositivo", "temperatura", "humedad", "mq135"})
            self.assertEqual(item["mq135"], 300 + item["temperatura"])
            self.assertEqual(item["dispositivo"], "sensor-en-mqtt")
            self.assertTrue(item["capturado_en"].endswith("Z"))
        self.assertEqual(attempts[0], attempts[1])
        counts = Counter(reading_id for reading_id, _ in attempts)
        self.assertEqual(counts.pop(attempts[0][0]), 2)
        self.assertEqual(list(counts.values()), [1] * (len(expected_temperatures) - 1))

    def test_dispositivo_viene_del_mensaje_y_device_id_es_solo_respaldo(self):
        def payload(**campos):
            cuerpo = {"temperatura": 20.5, "humedad": 50}
            cuerpo.update(campos)
            return json.dumps(cuerpo).encode()

        self.assertEqual(
            bridge.parse_reading(payload(dispositivo="esp8266-rancho-02"), "respaldo")["dispositivo"],
            "esp8266-rancho-02",
        )
        self.assertEqual(bridge.parse_reading(payload(), "respaldo")["dispositivo"], "respaldo")
        for invalido in ("x y", "", "a" * 65, "-malo", "ñandú", 123, None):
            with self.subTest(dispositivo=invalido):
                with self.assertRaises(ValueError):
                    bridge.parse_reading(payload(dispositivo=invalido), "respaldo")

    def test_mq135_se_envia_si_es_valido_y_se_omite_si_no(self):
        def payload(**campos):
            cuerpo = {"dispositivo": "esp8266-rancho-01", "temperatura": 20.5, "humedad": 50}
            cuerpo.update(campos)
            return json.dumps(cuerpo).encode()

        for valor in (0, 389, 1023):
            self.assertEqual(bridge.parse_reading(payload(mq135=valor), "x")["mq135"], valor)
        # Un mensaje sin el campo sigue siendo válido.
        self.assertNotIn("mq135", bridge.parse_reading(payload(), "x"))
        # Un valor inválido se omite, pero la lectura sigue su camino.
        for invalido in ("389", 12.5, True, -1, 1024, None, [1]):
            with self.subTest(mq135=invalido):
                with self.assertLogs(level="WARNING"):
                    lectura = bridge.parse_reading(payload(mq135=invalido), "x")
                self.assertNotIn("mq135", lectura)
                self.assertEqual(lectura["temperatura"], 20.5)

    def test_cola_llena_descarta_la_mas_antigua(self):
        received = queue.Queue(maxsize=2)
        bridge.enqueue_reading(received, mensaje(20), "prueba")
        bridge.enqueue_reading(received, mensaje(21), "prueba")
        with self.assertLogs(level="WARNING"):
            bridge.enqueue_reading(received, mensaje(22), "prueba")
        for expected in (21, 22):
            self.assertEqual(received.get_nowait()["temperatura"], expected)
            received.task_done()
        self.assertEqual(received.unfinished_tasks, 0)

    def test_codigos_permanentes_y_limite_de_reintentos(self):
        session = MagicMock()
        response = session.post.return_value.__enter__.return_value
        stopping = Mock()
        stopping.is_set.return_value = False
        stopping.wait.return_value = False
        for status in (400, 413, 500):
            with self.subTest(status=status):
                session.post.reset_mock()
                stopping.wait.reset_mock()
                response.status_code = status
                with self.assertLogs(level="WARNING"):
                    finished = bridge.deliver_reading(session, "https://example.test", "id", "{}", stopping)
                self.assertEqual(finished, status in (400, 413))
                self.assertEqual(session.post.call_count, 1 if finished else bridge.HTTP_ATTEMPTS)
                self.assertEqual([call.args[0] for call in stopping.wait.call_args_list], [] if finished else [2, 4])

    def test_agotar_intentos_conserva_la_fila_y_permite_enviar_la_siguiente(self):
        with tempfile.TemporaryDirectory() as directory:
            outbox = Path(directory) / "outbox.sqlite3"
            with closing(sqlite3.connect(outbox)) as database, database:
                database.execute("CREATE TABLE outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
                database.executemany("INSERT INTO outbox VALUES (?, ?)", (("primera", "{}"), ("segunda", "{}")))
            stopping = threading.Event()

            def deliver(session, url, reading_id, payload, event):
                if send.call_count == 1:
                    return False  # Se agotó el ciclo de reintentos.
                event.set()
                return True

            with patch.object(bridge, "deliver_reading", side_effect=deliver) as send:
                bridge.transmit_readings(outbox, "https://example.test", "token", stopping)
            self.assertEqual([call.args[2] for call in send.call_args_list], ["primera", "segunda"])
            with closing(sqlite3.connect(outbox)) as database:
                self.assertEqual(database.execute("SELECT id, payload FROM outbox").fetchall(), [("primera", "{}")])


if __name__ == "__main__":
    unittest.main()
