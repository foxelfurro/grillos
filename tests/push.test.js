'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { prepararEntorno, vaciarTablas, suscripcionValida } = require('./helpers');
const { validarSuscripcion, crearNotificador, MAX_SUSCRIPCIONES } = require('../src/push');
const { leerConfig } = require('../src/config');

const VAPID = {
  clavePublica: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
  clavePrivada: 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls',
  sujeto: 'mailto:alertas@ejemplo.com',
};

describe('validarSuscripcion', () => {
  it('acepta suscripciones de Chrome, Safari, Firefox y Edge', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://web.push.apple.com/QGuQyavXutnMH',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://wns2-par02p.notify.windows.com/w/?token=abc',
    ]) {
      const r = validarSuscripcion(suscripcionValida({ endpoint }));
      assert.equal(r.ok, true, endpoint);
    }
  });

  it('rechaza endpoints que no son de un servicio push', () => {
    for (const endpoint of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://ejemplo.com/push',
      'https://fcm.googleapis.com.ejemplo.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://169.254.169.254/latest',
      'no es url',
      42,
    ]) {
      assert.equal(validarSuscripcion(suscripcionValida({ endpoint })).ok, false, String(endpoint));
    }
  });

  it('rechaza claves ausentes o con caracteres no válidos', () => {
    assert.equal(validarSuscripcion(suscripcionValida({ keys: undefined })).ok, false);
    assert.equal(validarSuscripcion(suscripcionValida({ keys: { p256dh: 'a b', auth: 'x' } })).ok, false);
    assert.equal(validarSuscripcion(suscripcionValida({ keys: { p256dh: 'abc', auth: 'x'.repeat(101) } })).ok, false);
    assert.equal(validarSuscripcion(null).ok, false);
    assert.equal(validarSuscripcion([]).ok, false);
  });
});

describe('Configuración de alertas', () => {
  const base = { DATABASE_URL: 'postgres://u:c@localhost/db', INGEST_TOKEN: 'x'.repeat(32) };

  it('sin claves VAPID las alertas quedan apagadas y los umbrales usan sus valores por defecto', () => {
    const c = leerConfig(base);
    assert.equal(c.vapid, null);
    assert.deepEqual(c.alertas, { temperaturaMax: 30, humedadMax: 70, sinDatosMinutos: 5 });
  });

  it('con las tres claves VAPID las activa', () => {
    const c = leerConfig({ ...base, VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv', VAPID_SUBJECT: 'mailto:a@b.com' });
    assert.deepEqual(c.vapid, { clavePublica: 'pub', clavePrivada: 'priv', sujeto: 'mailto:a@b.com' });
  });

  it('falla si falta una clave VAPID o el sujeto no es mailto/https', () => {
    assert.throws(() => leerConfig({ ...base, VAPID_PUBLIC_KEY: 'pub' }), /VAPID_PRIVATE_KEY, VAPID_SUBJECT/);
    assert.throws(
      () => leerConfig({ ...base, VAPID_PUBLIC_KEY: 'p', VAPID_PRIVATE_KEY: 'q', VAPID_SUBJECT: 'correo@b.com' }),
      /mailto:/
    );
  });

  it('lee los umbrales y rechaza valores no numéricos', () => {
    const c = leerConfig({ ...base, ALERTA_TEMP_MAX: '32.5', ALERTA_HUM_MAX: '80', ALERTA_SIN_DATOS_MIN: '10' });
    assert.deepEqual(c.alertas, { temperaturaMax: 32.5, humedadMax: 80, sinDatosMinutos: 10 });
    assert.throws(() => leerConfig({ ...base, ALERTA_TEMP_MAX: 'treinta' }), /ALERTA_TEMP_MAX/);
    assert.throws(() => leerConfig({ ...base, ALERTA_SIN_DATOS_MIN: '0' }), /ALERTA_SIN_DATOS_MIN/);
  });
});

describe('API de suscripciones push', () => {
  let env;
  const enviados = [];

  before(async () => {
    // La API solo usa habilitado y clavePublica; el envío se prueba abajo con crearNotificador.
    env = await prepararEntorno({ notificador: { habilitado: true, clavePublica: VAPID.clavePublica, enviar: async () => 0 } });
  });

  after(async () => {
    if (env) await env.cerrar();
  });

  beforeEach(async () => {
    await vaciarTablas(env.pool);
    enviados.length = 0;
  });

  function post(cuerpo) {
    return fetch(`${env.baseUrl}/api/push/suscripciones`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
    });
  }

  async function contar() {
    const { rows } = await env.pool.query('SELECT count(*)::int AS n FROM suscripciones_push');
    return rows[0].n;
  }

  it('GET /api/push/clave devuelve la clave pública', async () => {
    const res = await fetch(`${env.baseUrl}/api/push/clave`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { clave: VAPID.clavePublica });
  });

  it('POST guarda la suscripción y repetirla no la duplica', async () => {
    const s = suscripcionValida();
    assert.equal((await post(s)).status, 201);
    assert.equal((await post(s)).status, 201);
    assert.equal(await contar(), 1);
  });

  it('POST con una suscripción inválida responde 400 y no guarda nada', async () => {
    const res = await post(suscripcionValida({ endpoint: 'https://ejemplo.com/x' }));
    assert.equal(res.status, 400);
    assert.equal(await contar(), 0);
  });

  it(`POST responde 409 al llegar a ${MAX_SUSCRIPCIONES} suscripciones, pero deja actualizar las existentes`, async () => {
    await env.pool.query(
      `INSERT INTO suscripciones_push (endpoint, p256dh, auth)
       SELECT 'https://fcm.googleapis.com/fcm/send/' || g, 'BA', 'AA' FROM generate_series(1, $1) g`,
      [MAX_SUSCRIPCIONES]
    );
    assert.equal((await post(suscripcionValida())).status, 409);
    assert.equal(await contar(), MAX_SUSCRIPCIONES);
    const existente = suscripcionValida({ endpoint: 'https://fcm.googleapis.com/fcm/send/1' });
    assert.equal((await post(existente)).status, 201);
  });

  it('DELETE elimina la suscripción', async () => {
    const s = suscripcionValida();
    await post(s);
    const res = await fetch(`${env.baseUrl}/api/push/suscripciones`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: s.endpoint }),
    });
    assert.equal(res.status, 204);
    assert.equal(await contar(), 0);
  });

  it('el notificador envía a todas y borra las que el servicio push reporta vencidas', async () => {
    const viva = suscripcionValida();
    const vencida = suscripcionValida();
    await post(viva);
    await post(vencida);

    const notificador = crearNotificador({
      db: env.pool,
      vapid: VAPID,
      enviarPush: async (suscripcion, cuerpo) => {
        if (suscripcion.endpoint === vencida.endpoint) {
          throw Object.assign(new Error('Gone'), { statusCode: 410 });
        }
        enviados.push({ endpoint: suscripcion.endpoint, keys: suscripcion.keys, cuerpo: JSON.parse(cuerpo) });
      },
    });

    const entregadas = await notificador.enviar({ titulo: 'Temperatura alta', cuerpo: 'x', etiqueta: 'd:temperatura' });
    assert.equal(entregadas, 1);
    assert.deepEqual(enviados, [
      {
        endpoint: viva.endpoint,
        keys: viva.keys,
        cuerpo: { titulo: 'Temperatura alta', cuerpo: 'x', etiqueta: 'd:temperatura' },
      },
    ]);
    const { rows } = await env.pool.query('SELECT endpoint FROM suscripciones_push');
    assert.deepEqual(rows, [{ endpoint: viva.endpoint }]);
  });

  it('un error temporal del servicio push no borra la suscripción', async () => {
    await post(suscripcionValida());
    const fallo = Object.assign(new Error('Unavailable'), { statusCode: 503 });
    const notificador = crearNotificador({ db: env.pool, vapid: VAPID, enviarPush: async () => { throw fallo; } });
    assert.equal(await notificador.enviar({ titulo: 't', cuerpo: 'c', etiqueta: 'e' }), 0);
    assert.equal(await contar(), 1);
  });
});

describe('API de suscripciones push sin claves VAPID', () => {
  let env;

  before(async () => {
    env = await prepararEntorno();
  });

  after(async () => {
    if (env) await env.cerrar();
  });

  it('la clave y el alta responden 503', async () => {
    assert.equal((await fetch(`${env.baseUrl}/api/push/clave`)).status, 503);
    const res = await fetch(`${env.baseUrl}/api/push/suscripciones`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(suscripcionValida()),
    });
    assert.equal(res.status, 503);
  });

  it('sirve el manifest y el service worker de la PWA', async () => {
    const manifest = await fetch(`${env.baseUrl}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get('content-type'), /application\/manifest\+json/);
    const datos = await manifest.json();
    assert.equal(datos.display, 'standalone');
    assert.ok(datos.icons.some((i) => i.sizes === '512x512'));

    const sw = await fetch(`${env.baseUrl}/sw.js`);
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get('content-type'), /javascript/);

    for (const icono of datos.icons) {
      assert.equal((await fetch(`${env.baseUrl}${icono.src}`)).status, 200, icono.src);
    }
  });
});
