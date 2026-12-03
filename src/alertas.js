'use strict';

const { dispositivosSinDatos } = require('./lecturas');

// Mismos márgenes de histéresis que el firmware (TEMP_HISTERESIS y HUM_HISTERESIS):
// la alerta se apaga solo cuando el valor baja del límite menos el margen.
const MARGEN_TEMPERATURA = 1.5;
const MARGEN_HUMEDAD = 5;
const INTERVALO_MONITOR_MS = 60 * 1000;

const formato = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1 });

function aplicarHisteresis(valor, maximo, margen, activa) {
  return activa ? valor > maximo - margen : valor >= maximo;
}

async function leerEstados(db, dispositivo) {
  const { rows } = await db.query('SELECT tipo, activa FROM alertas_estado WHERE dispositivo = $1', [dispositivo]);
  return new Map(rows.map((r) => [r.tipo, r.activa]));
}

/**
 * Guarda el nuevo estado de una alerta. Devuelve true solo si este llamado
 * hizo el cambio: si dos lecturas llegan juntas, solo una notifica.
 */
async function cambiarEstado(db, dispositivo, tipo, activa) {
  const { rowCount } = await db.query(
    `INSERT INTO alertas_estado (dispositivo, tipo, activa)
     VALUES ($1, $2, $3)
     ON CONFLICT (dispositivo, tipo) DO UPDATE
        SET activa = EXCLUDED.activa, cambiada_en = now()
      WHERE alertas_estado.activa <> EXCLUDED.activa`,
    [dispositivo, tipo, activa]
  );
  return rowCount === 1;
}

/**
 * @param {object} opciones
 * @param {import('pg').Pool} opciones.db
 * @param {{habilitado: boolean, enviar: Function}} opciones.notificador
 * @param {{temperaturaMax: number, humedadMax: number, sinDatosMinutos: number}} opciones.umbrales
 */
function crearAlertas({ db, notificador, umbrales }) {
  const limiteAtrasoMs = umbrales.sinDatosMinutos * 60 * 1000;

  const medidas = [
    { tipo: 'temperatura', nombre: 'Temperatura', unidad: ' °C', maximo: umbrales.temperaturaMax, margen: MARGEN_TEMPERATURA },
    { tipo: 'humedad', nombre: 'Humedad', unidad: ' %', maximo: umbrales.humedadMax, margen: MARGEN_HUMEDAD },
  ];

  /** Evalúa una lectura recién guardada y notifica los cambios de estado. */
  async function procesarLectura(lectura) {
    if (!notificador.habilitado) return;
    // Las lecturas atrasadas (la cola del puente después de un corte) ya no
    // describen el estado actual: se guardan pero no disparan avisos.
    if (Date.now() - Date.parse(lectura.capturado_en) > limiteAtrasoMs) return;

    const { dispositivo } = lectura;
    const estados = await leerEstados(db, dispositivo);
    const avisos = [];

    for (const m of medidas) {
      const valor = lectura[m.tipo];
      const previa = estados.get(m.tipo) === true;
      const nueva = aplicarHisteresis(valor, m.maximo, m.margen, previa);
      if (nueva === previa || !(await cambiarEstado(db, dispositivo, m.tipo, nueva))) continue;
      avisos.push(
        nueva
          ? {
              titulo: `${m.nombre} alta`,
              cuerpo: `${dispositivo}: ${formato.format(valor)}${m.unidad} (límite ${formato.format(m.maximo)}${m.unidad})`,
              etiqueta: `${dispositivo}:${m.tipo}`,
            }
          : {
              titulo: `${m.nombre} normal`,
              cuerpo: `${dispositivo}: ${formato.format(valor)}${m.unidad}`,
              etiqueta: `${dispositivo}:${m.tipo}`,
            }
      );
    }

    if (estados.get('sin_datos') === true && (await cambiarEstado(db, dispositivo, 'sin_datos', false))) {
      avisos.push({
        titulo: 'Datos restablecidos',
        cuerpo: `${dispositivo} volvió a enviar lecturas.`,
        etiqueta: `${dispositivo}:sin_datos`,
      });
    }

    for (const aviso of avisos) {
      await notificador.enviar(aviso);
    }
  }

  /** Avisa una vez por cada dispositivo que dejó de enviar lecturas. */
  async function revisarSinDatos() {
    if (!notificador.habilitado) return;
    const filas = await dispositivosSinDatos(db, umbrales.sinDatosMinutos);
    for (const { dispositivo, capturado_en: capturadoEn } of filas) {
      if (!(await cambiarEstado(db, dispositivo, 'sin_datos', true))) continue;
      const minutos = Math.max(1, Math.round((Date.now() - new Date(capturadoEn).getTime()) / 60000));
      await notificador.enviar({
        titulo: 'Dispositivo sin datos',
        cuerpo: `${dispositivo} no envía lecturas desde hace ${minutos} min.`,
        etiqueta: `${dispositivo}:sin_datos`,
      });
    }
  }

  /** Revisa cada minuto si algún dispositivo dejó de reportar. Devuelve la función para detenerlo. */
  function iniciarMonitor(intervaloMs = INTERVALO_MONITOR_MS) {
    let detenido = false;
    let temporizador;

    async function ciclo() {
      try {
        await revisarSinDatos();
      } catch (err) {
        console.error('Falló la revisión de dispositivos sin datos:', err.message);
      }
      if (!detenido) temporizador = setTimeout(ciclo, intervaloMs);
    }

    if (notificador.habilitado) temporizador = setTimeout(ciclo, intervaloMs);
    return () => {
      detenido = true;
      clearTimeout(temporizador);
    };
  }

  return { procesarLectura, revisarSinDatos, iniciarMonitor };
}

module.exports = { crearAlertas, aplicarHisteresis, MARGEN_TEMPERATURA, MARGEN_HUMEDAD };
