'use strict';

const webpush = require('web-push');

// Tope de suscripciones: el endpoint de alta es público y no debe llenar la base.
const MAX_SUSCRIPCIONES = 200;
// Si el teléfono está apagado, el servicio push guarda el aviso hasta 1 hora.
const TTL_SEGUNDOS = 60 * 60;

// Solo se aceptan endpoints de los servicios push de los navegadores.
// Así el servidor nunca envía peticiones a direcciones que elija quien se suscribe.
const HOSTS_PUSH = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge en Android, Brave, Opera
  /^android\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/, // Safari en iPhone, iPad y Mac
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, // Firefox
  /^([a-z0-9-]+\.)*notify\.windows\.com$/, // Edge en Windows
];
const PATRON_CLAVE = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Valida el cuerpo de PushSubscription.toJSON() que envía el navegador.
 * Devuelve { ok: true, valor } o { ok: false, error }.
 */
function validarSuscripcion(cuerpo) {
  if (cuerpo === null || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) {
    return { ok: false, error: 'El cuerpo debe ser un objeto JSON.' };
  }
  const { endpoint, keys } = cuerpo;
  if (typeof endpoint !== 'string' || endpoint.length > 1024) {
    return { ok: false, error: 'endpoint inválido.' };
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, error: 'endpoint inválido.' };
  }
  if (url.protocol !== 'https:' || url.port !== '' || !HOSTS_PUSH.some((p) => p.test(url.hostname))) {
    return { ok: false, error: 'endpoint no pertenece a un servicio push conocido.' };
  }
  if (keys === null || typeof keys !== 'object') {
    return { ok: false, error: 'Faltan las claves de la suscripción.' };
  }
  const { p256dh, auth } = keys;
  if (typeof p256dh !== 'string' || p256dh.length > 200 || !PATRON_CLAVE.test(p256dh)) {
    return { ok: false, error: 'keys.p256dh inválida.' };
  }
  if (typeof auth !== 'string' || auth.length > 100 || !PATRON_CLAVE.test(auth)) {
    return { ok: false, error: 'keys.auth inválida.' };
  }
  return { ok: true, valor: { endpoint, p256dh, auth } };
}

/** Guarda o actualiza una suscripción. Devuelve false si ya se llegó al tope. */
async function guardarSuscripcion(db, { endpoint, p256dh, auth }) {
  const { rowCount } = await db.query(
    `INSERT INTO suscripciones_push (endpoint, p256dh, auth)
     SELECT $1, $2, $3
      WHERE (SELECT count(*) FROM suscripciones_push) < $4
         OR EXISTS (SELECT 1 FROM suscripciones_push WHERE endpoint = $1)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [endpoint, p256dh, auth, MAX_SUSCRIPCIONES]
  );
  return rowCount === 1;
}

async function borrarSuscripcion(db, endpoint) {
  await db.query('DELETE FROM suscripciones_push WHERE endpoint = $1', [endpoint]);
}

/**
 * Crea el notificador. Sin claves VAPID queda deshabilitado y enviar() no hace nada.
 * @param {object} opciones
 * @param {import('pg').Pool} opciones.db
 * @param {{clavePublica, clavePrivada, sujeto} | null} opciones.vapid
 * @param {Function} [opciones.enviarPush]  Sustituto de webpush.sendNotification para pruebas.
 */
function crearNotificador({ db, vapid, enviarPush }) {
  if (!vapid) {
    return { habilitado: false, clavePublica: null, enviar: async () => 0 };
  }

  const detallesVapid = { subject: vapid.sujeto, publicKey: vapid.clavePublica, privateKey: vapid.clavePrivada };
  const enviarUno =
    enviarPush ||
    ((suscripcion, cuerpo) =>
      webpush.sendNotification(suscripcion, cuerpo, { TTL: TTL_SEGUNDOS, urgency: 'high', vapidDetails: detallesVapid }));

  /**
   * Envía la notificación a todas las suscripciones. Las que el servicio push
   * reporta como vencidas (404/410) se eliminan. Devuelve cuántas se entregaron.
   */
  async function enviar({ titulo, cuerpo, etiqueta }) {
    const contenido = JSON.stringify({ titulo, cuerpo, etiqueta });
    const { rows } = await db.query('SELECT endpoint, p256dh, auth FROM suscripciones_push');

    const resultados = await Promise.allSettled(
      rows.map((s) => enviarUno({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, contenido))
    );

    let entregadas = 0;
    for (let i = 0; i < resultados.length; i += 1) {
      const r = resultados[i];
      if (r.status === 'fulfilled') {
        entregadas += 1;
      } else if (r.reason && (r.reason.statusCode === 404 || r.reason.statusCode === 410)) {
        await borrarSuscripcion(db, rows[i].endpoint);
        console.log('Suscripción push vencida eliminada.');
      } else {
        console.error('No se pudo enviar una notificación push:', r.reason && (r.reason.statusCode || r.reason.message));
      }
    }
    console.log(`Notificación "${titulo}" enviada a ${entregadas} de ${rows.length} suscripciones.`);
    return entregadas;
  }

  return { habilitado: true, clavePublica: vapid.clavePublica, enviar };
}

module.exports = { crearNotificador, validarSuscripcion, guardarSuscripcion, borrarSuscripcion, MAX_SUSCRIPCIONES };
