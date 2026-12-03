'use strict';

// Columnas que se devuelven al panel y a los consumidores de la API.
const COLUMNAS = 'id, dispositivo, capturado_en, recibido_en, temperatura, humedad, mq135';
const LIMITE_HISTORIAL = 20;

// Recorre el índice (dispositivo, capturado_en DESC, id DESC): una lectura por dispositivo.
const CTE_ULTIMAS = `WITH RECURSIVE ultimas AS (
       (SELECT ${COLUMNAS}
          FROM lecturas
         ORDER BY dispositivo COLLATE "C", capturado_en DESC, id DESC
         LIMIT 1)
       UNION ALL
       SELECT siguiente.*
         FROM ultimas anterior
         CROSS JOIN LATERAL (
           SELECT ${COLUMNAS}
             FROM lecturas
            WHERE dispositivo COLLATE "C" > anterior.dispositivo COLLATE "C"
            ORDER BY dispositivo COLLATE "C", capturado_en DESC, id DESC
            LIMIT 1
         ) siguiente
     )`;

/**
 * Inserta una lectura. Si el UUID ya existe no cambia nada y devuelve
 * creada=false. ON CONFLICT lo resuelve en la base, así que es seguro
 * aunque lleguen dos envíos del mismo UUID al mismo tiempo.
 */
async function insertarLectura(db, lectura) {
  const { rowCount } = await db.query(
    `INSERT INTO lecturas (id, dispositivo, capturado_en, temperatura, humedad, mq135)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [
      lectura.id,
      lectura.dispositivo,
      lectura.capturado_en,
      lectura.temperatura,
      lectura.humedad,
      lectura.mq135 ?? null,
    ]
  );
  return { creada: rowCount === 1 };
}

/** Última lectura por fecha de captura, o null si no hay datos. */
async function ultimaLectura(db) {
  const { rows } = await db.query(
    `SELECT ${COLUMNAS}
       FROM lecturas
      ORDER BY capturado_en DESC, id DESC
      LIMIT 1`
  );
  return rows[0] ?? null;
}

/** Las 20 lecturas más recientes; [] si no hay datos. */
async function listarHistorial(db) {
  const { rows } = await db.query(
    `SELECT ${COLUMNAS}
       FROM lecturas
      ORDER BY capturado_en DESC, id DESC
      LIMIT $1`,
    [LIMITE_HISTORIAL]
  );
  return rows;
}

/** Busca el primer registro de cada dispositivo y salta al siguiente nombre. */
async function ultimasPorDispositivo(db) {
  const { rows } = await db.query(
    `${CTE_ULTIMAS}
     SELECT ${COLUMNAS},
            capturado_en < statement_timestamp() - INTERVAL '60 seconds' AS sin_datos_recientes
       FROM ultimas
      ORDER BY dispositivo COLLATE "C"`
  );
  return rows;
}

/**
 * Dispositivos cuya última lectura tiene más de `minutos` de antigüedad,
 * según el reloj de PostgreSQL.
 */
async function dispositivosSinDatos(db, minutos) {
  const { rows } = await db.query(
    `${CTE_ULTIMAS}
     SELECT dispositivo, capturado_en
       FROM ultimas
      WHERE capturado_en < statement_timestamp() - make_interval(secs => $1::double precision * 60)
      ORDER BY dispositivo COLLATE "C"`,
    [minutos]
  );
  return rows;
}

module.exports = {
  insertarLectura,
  ultimaLectura,
  listarHistorial,
  ultimasPorDispositivo,
  dispositivosSinDatos,
  LIMITE_HISTORIAL,
};
