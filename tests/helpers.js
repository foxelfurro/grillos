'use strict';

const crypto = require('node:crypto');

const { crearPool } = require('../src/db');
const { migrar } = require('../src/migrate');
const { crearApp } = require('../src/app');

/**
 * Levanta la aplicación contra TEST_DATABASE_URL en un puerto libre.
 * Las pruebas vacían la tabla lecturas, por eso exigimos una base dedicada.
 */
async function prepararEntorno({ notificador, alertas } = {}) {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'Define TEST_DATABASE_URL apuntando a una base de datos de pruebas. ' +
        'Las pruebas vacían la tabla lecturas, no uses la base de producción.'
    );
  }

  const pool = crearPool({ connectionString, ssl: process.env.DATABASE_SSL, max: 3 });
  await migrar(pool);
  await vaciarTablas(pool);

  const token = crypto.randomBytes(32).toString('hex');
  const app = crearApp({ db: pool, ingestToken: token, notificador, alertas });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();

  return {
    pool,
    token,
    baseUrl: `http://127.0.0.1:${port}`,
    async cerrar() {
      await new Promise((resolve) => server.close(resolve));
      await pool.end();
    },
  };
}

async function vaciarTablas(pool) {
  await pool.query('TRUNCATE lecturas, suscripciones_push, alertas_estado');
}

/** Lectura que cumple el contrato del puente. */
function lecturaValida(sobrescribir = {}) {
  return {
    id: crypto.randomUUID(),
    dispositivo: 'esp8266-rancho-01',
    capturado_en: '2026-11-17T21:30:00.000Z',
    temperatura: 28.5,
    humedad: 65,
    ...sobrescribir,
  };
}

/** Suscripción con la forma de PushSubscription.toJSON(). */
function suscripcionValida(sobrescribir = {}) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomBytes(16).toString('hex')}`,
    expirationTime: null,
    keys: {
      p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    ...sobrescribir,
  };
}

async function esperarHasta(condicion, { tiempo = 3000, descripcion = 'condición' } = {}) {
  const inicio = Date.now();
  while (!(await condicion())) {
    if (Date.now() - inicio > tiempo) throw new Error(`No se cumplió a tiempo: ${descripcion}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

module.exports = { prepararEntorno, vaciarTablas, lecturaValida, suscripcionValida, esperarHasta };
