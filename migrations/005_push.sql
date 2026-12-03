-- Suscripciones Web Push de los navegadores que activaron las alertas.
-- endpoint: URL del servicio push del navegador (FCM, Apple, Mozilla, Windows); identifica la suscripción.
-- p256dh y auth: claves públicas del navegador para cifrar el contenido de la notificación.
CREATE TABLE IF NOT EXISTS suscripciones_push (
  endpoint   TEXT        PRIMARY KEY,
  p256dh     TEXT        NOT NULL,
  auth       TEXT        NOT NULL,
  creada_en  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Estado de cada alerta por dispositivo. Solo se notifica cuando "activa" cambia,
-- así una temperatura alta sostenida produce un aviso y no uno cada 10 s.
-- Vive en la base para que un reinicio del servicio no repita avisos.
CREATE TABLE IF NOT EXISTS alertas_estado (
  dispositivo  TEXT        NOT NULL,
  tipo         TEXT        NOT NULL CHECK (tipo IN ('temperatura', 'humedad', 'sin_datos')),
  activa       BOOLEAN     NOT NULL,
  cambiada_en  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (dispositivo, tipo)
);
