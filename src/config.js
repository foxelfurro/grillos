'use strict';

/**
 * Lee y valida la configuración desde variables de entorno.
 * Falla al arrancar si falta algo obligatorio, para no desplegar a medias.
 */
function leerConfig(env = process.env) {
  const faltantes = [];
  if (!env.DATABASE_URL) faltantes.push('DATABASE_URL');
  if (!env.INGEST_TOKEN) faltantes.push('INGEST_TOKEN');
  if (faltantes.length > 0) {
    throw new Error(`Faltan variables de entorno obligatorias: ${faltantes.join(', ')}`);
  }

  if (/\s/.test(env.INGEST_TOKEN)) {
    throw new Error('INGEST_TOKEN no puede contener espacios ni saltos de línea. Revisa que se haya pegado completo y limpio.');
  }

  if (env.INGEST_TOKEN.length < 32) {
    throw new Error(
      'INGEST_TOKEN debe tener al menos 32 caracteres. Genera uno con: openssl rand -hex 32'
    );
  }

  const port = env.PORT ? Number(env.PORT) : 3000;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT no es válido: ${env.PORT}`);
  }

  return {
    port,
    databaseUrl: env.DATABASE_URL,
    // 'true', 'false' o sin definir (automático según el link).
    databaseSsl: env.DATABASE_SSL,
    ingestToken: env.INGEST_TOKEN,
    vapid: leerVapid(env),
    alertas: {
      temperaturaMax: leerNumero(env, 'ALERTA_TEMP_MAX', 30),
      humedadMax: leerNumero(env, 'ALERTA_HUM_MAX', 70),
      sinDatosMinutos: leerNumero(env, 'ALERTA_SIN_DATOS_MIN', 5, { minimo: 1 }),
    },
  };
}

/**
 * Claves VAPID para Web Push. Son opcionales: sin ellas el panel funciona
 * igual y las alertas quedan desactivadas. Definir solo una parte es un error.
 */
function leerVapid(env) {
  const nombres = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'];
  const definidas = nombres.filter((n) => env[n]);
  if (definidas.length === 0) return null;
  if (definidas.length < nombres.length) {
    const faltan = nombres.filter((n) => !env[n]);
    throw new Error(`Para activar las alertas push faltan: ${faltan.join(', ')}. Genera las claves con: npm run vapid`);
  }
  if (!/^(mailto:|https:\/\/)/.test(env.VAPID_SUBJECT)) {
    throw new Error('VAPID_SUBJECT debe empezar con mailto: o https:// (por ejemplo mailto:tu@correo.com).');
  }
  return {
    clavePublica: env.VAPID_PUBLIC_KEY.trim(),
    clavePrivada: env.VAPID_PRIVATE_KEY.trim(),
    sujeto: env.VAPID_SUBJECT.trim(),
  };
}

function leerNumero(env, nombre, porDefecto, { minimo = -Infinity } = {}) {
  if (env[nombre] === undefined || env[nombre] === '') return porDefecto;
  const valor = Number(env[nombre]);
  if (!Number.isFinite(valor) || valor < minimo) {
    throw new Error(`${nombre} no es un número válido: ${env[nombre]}`);
  }
  return valor;
}

module.exports = { leerConfig };
