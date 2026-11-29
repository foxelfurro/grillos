-- Lectura del sensor de gas MQ135 (entrada analógica de 10 bits: 0 a 1023).
-- Es opcional: los dispositivos sin el sensor no la envían y queda en NULL.
ALTER TABLE lecturas
  ADD COLUMN IF NOT EXISTS mq135 INTEGER
  CHECK (mq135 IS NULL OR (mq135 >= 0 AND mq135 <= 1023));
