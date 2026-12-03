'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { prepararEntorno, vaciarTablas, lecturaValida, esperarHasta } = require('./helpers');
const { crearAlertas, aplicarHisteresis } = require('../src/alertas');
const { insertarLectura } = require('../src/lecturas');

const UMBRALES = { temperaturaMax: 30, humedadMax: 70, sinDatosMinutos: 5 };

describe('aplicarHisteresis', () => {
  it('enciende en el límite y apaga solo por debajo del límite menos el margen', () => {
    assert.equal(aplicarHisteresis(29.9, 30, 1.5, false), false);
    assert.equal(aplicarHisteresis(30, 30, 1.5, false), true);
    assert.equal(aplicarHisteresis(28.6, 30, 1.5, true), true);
    assert.equal(aplicarHisteresis(28.5, 30, 1.5, true), false);
  });
});

describe('Alertas', () => {
  let env;
  const avisos = [];
  const notificador = {
    habilitado: true,
    clavePublica: 'clave',
    enviar: async (aviso) => {
      avisos.push(aviso);
      return 1;
    },
  };
  let alertas;

  before(async () => {
    // El pool existe hasta que se arma el entorno; la app usa las alertas reales a través de este puente.
    alertas = { procesarLectura: (l) => alertasReales().procesarLectura(l) };
    env = await prepararEntorno({ notificador, alertas });
  });

  after(async () => {
    if (env) await env.cerrar();
  });

  beforeEach(async () => {
    await vaciarTablas(env.pool);
    avisos.length = 0;
  });

  function alertasReales() {
    return crearAlertas({ db: env.pool, notificador, umbrales: UMBRALES });
  }

  /** Lectura capturada ahora (o hace `minutos`), con los valores dados. */
  function lectura(valores, { minutos = 0, dispositivo = 'esp8266-rancho-01' } = {}) {
    const capturado = new Date(Date.now() - minutos * 60 * 1000).toISOString();
    return lecturaValida({ dispositivo, capturado_en: capturado, temperatura: 25, humedad: 50, ...valores });
  }

  async function procesar(valores, opciones) {
    const l = lectura(valores, opciones);
    await insertarLectura(env.pool, l);
    await alertasReales().procesarLectura(l);
    return l;
  }

  const titulos = () => avisos.map((a) => a.titulo);

  it('avisa una sola vez mientras la temperatura sigue alta y otra al normalizarse', async () => {
    await procesar({ temperatura: 31.2 });
    await procesar({ temperatura: 32 });
    await procesar({ temperatura: 29 }); // dentro del margen: sigue activa
    assert.deepEqual(titulos(), ['Temperatura alta']);
    assert.match(avisos[0].cuerpo, /esp8266-rancho-01: 31\.2 °C \(límite 30 °C\)/);
    assert.equal(avisos[0].etiqueta, 'esp8266-rancho-01:temperatura');

    await procesar({ temperatura: 28 });
    assert.deepEqual(titulos(), ['Temperatura alta', 'Temperatura normal']);
  });

  it('evalúa la humedad y cada dispositivo por separado', async () => {
    await procesar({ humedad: 75 });
    await procesar({ humedad: 80, temperatura: 30 }, { dispositivo: 'esp8266-rancho-02' });
    assert.deepEqual(
      avisos.map((a) => [a.titulo, a.etiqueta]),
      [
        ['Humedad alta', 'esp8266-rancho-01:humedad'],
        ['Temperatura alta', 'esp8266-rancho-02:temperatura'],
        ['Humedad alta', 'esp8266-rancho-02:humedad'],
      ]
    );
  });

  it('no avisa con lecturas atrasadas, como la cola del puente después de un corte', async () => {
    await procesar({ temperatura: 40 }, { minutos: 10 });
    assert.deepEqual(avisos, []);
  });

  it('el estado sobrevive a un reinicio: no repite el aviso con una instancia nueva', async () => {
    await procesar({ temperatura: 35 });
    const otra = crearAlertas({ db: env.pool, notificador, umbrales: UMBRALES });
    const l = lectura({ temperatura: 35 });
    await insertarLectura(env.pool, l);
    await otra.procesarLectura(l);
    assert.deepEqual(titulos(), ['Temperatura alta']);
  });

  it('dos lecturas simultáneas producen un solo aviso', async () => {
    const a = lectura({ temperatura: 33 });
    const b = lectura({ temperatura: 34 });
    await insertarLectura(env.pool, a);
    await insertarLectura(env.pool, b);
    await Promise.all([alertasReales().procesarLectura(a), alertasReales().procesarLectura(b)]);
    assert.deepEqual(titulos(), ['Temperatura alta']);
  });

  it('avisa una vez cuando un dispositivo deja de reportar y otra cuando vuelve', async () => {
    await insertarLectura(env.pool, lectura({}, { minutos: 12, dispositivo: 'esp8266-rancho-03' }));
    await insertarLectura(env.pool, lectura({}, { dispositivo: 'esp8266-rancho-01' }));

    await alertasReales().revisarSinDatos();
    await alertasReales().revisarSinDatos();
    assert.deepEqual(titulos(), ['Dispositivo sin datos']);
    assert.match(avisos[0].cuerpo, /^esp8266-rancho-03 no envía lecturas desde hace 12 min\.$/);

    await procesar({}, { dispositivo: 'esp8266-rancho-03' });
    assert.deepEqual(titulos(), ['Dispositivo sin datos', 'Datos restablecidos']);
    assert.equal(avisos[1].etiqueta, 'esp8266-rancho-03:sin_datos');
  });

  it('el POST del puente dispara la evaluación sin esperar al envío', async () => {
    const res = await fetch(`${env.baseUrl}/api/lecturas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.token}` },
      body: JSON.stringify(lectura({ temperatura: 36 })),
    });
    assert.equal(res.status, 201);
    await esperarHasta(() => avisos.length === 1, { descripcion: 'aviso de temperatura alta' });
    assert.equal(avisos[0].titulo, 'Temperatura alta');
  });

  it('un reenvío duplicado del puente no vuelve a evaluar', async () => {
    const l = lectura({ temperatura: 36 });
    const enviar = () =>
      fetch(`${env.baseUrl}/api/lecturas`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.token}` },
        body: JSON.stringify(l),
      });
    assert.equal((await enviar()).status, 201);
    await esperarHasta(() => avisos.length === 1, { descripcion: 'primer aviso' });
    await env.pool.query('TRUNCATE alertas_estado');
    assert.equal((await enviar()).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(avisos.length, 1);
  });

  it('con el notificador apagado no evalúa ni escribe estados', async () => {
    const apagadas = crearAlertas({
      db: env.pool,
      notificador: { habilitado: false, enviar: async () => assert.fail('no debe enviar') },
      umbrales: UMBRALES,
    });
    const l = lectura({ temperatura: 50 });
    await insertarLectura(env.pool, l);
    await apagadas.procesarLectura(l);
    await insertarLectura(env.pool, lectura({}, { minutos: 30, dispositivo: 'esp8266-rancho-02' }));
    await apagadas.revisarSinDatos();
    const { rows } = await env.pool.query('SELECT count(*)::int AS n FROM alertas_estado');
    assert.equal(rows[0].n, 0);
  });
});
