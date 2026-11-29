-- Permite saltar al siguiente dispositivo y tomar su primera lectura en el orden requerido.
CREATE INDEX IF NOT EXISTS lecturas_dispositivo_capturado_id_idx
  ON lecturas (dispositivo COLLATE "C", capturado_en DESC, id DESC);
