# Telemetría del rancho (MVP)

Un solo Web Service de Node.js (Express) en Render, con PostgreSQL en Neon. Recibe lecturas de temperatura y humedad y muestra en `/` que llegan y se guardan.

```
ESP8266 --MQTT (rancho/sensores, cada 10 s)--> Raspberry Pi (puente) --HTTPS POST--> Render
                                                                                 |
                                               Express --link--> PostgreSQL (Neon)
                                                                |
                                                  Panel en / (consulta cada 10 s)
```

## Compilar el firmware ESP8266

1. Clona este repositorio y abre `sensor_rancho/sensor_rancho.ino` en Arduino IDE.
2. Agrega `https://arduino.esp8266.com/stable/package_esp8266com_index.json` a las URLs adicionales del gestor de placas en las preferencias de Arduino IDE. Instala el núcleo **ESP8266 by ESP8266 Community** y selecciona **NodeMCU 1.0 (ESP-12E Module)**. La compilación se verificó con el núcleo 3.1.2. [Guía oficial de instalación](https://arduino-esp8266.readthedocs.io/en/latest/installing.html)
3. Instala las bibliotecas **AsyncMqttClient** (0.9.0), **ESPAsyncTCP** (2.0.0), **DHT sensor library** de Adafruit (1.4.7) y su dependencia **Adafruit Unified Sensor**.
4. En `sensor_rancho/`, copia `configuracion.ejemplo.h` a `configuracion.h` y configura el SSID, la contraseña Wi‑Fi y el host del broker MQTT. El archivo local está excluido de Git. Usa la misma configuración de red para las tres placas si comparten broker.
5. Selecciona el puerto de la placa y pulsa **Verificar** para compilar o **Subir** para grabarla.

El mismo sketch asigna automáticamente los nombres `esp8266-rancho-01`, `esp8266-rancho-02` y `esp8266-rancho-03` a las tres placas registradas por su MAC. Otras placas usan `rancho-<MAC>`. El cableado de los sensores actuales es DHT11 en **D4 (GPIO2)** y MQ135 en **A0**.

## Estructura

```
migrations/001_crear_lecturas.sql   Esquema de la tabla lecturas
src/server.js                       Arranque: migra, escucha en 0.0.0.0:PORT
src/app.js                          Rutas Express
src/validacion.js                   Validación del contrato del puente
src/auth.js                         Comparación del token Bearer
src/lecturas.js                     Consultas SQL parametrizadas
src/db.js                           Conexión por link (DATABASE_URL), TLS automático
src/migrate.js                      Migraciones (npm run migrate)
src/push.js                         Suscripciones y envío de notificaciones Web Push
src/alertas.js                      Reglas de alerta: temperatura, humedad y dispositivo sin datos
public/                             Panel: index.html, styles.css, app.js
public/manifest.webmanifest, sw.js  PWA: instalación, uso sin conexión y recepción de notificaciones
public/iconos/                      Íconos de la app
tests/                              Pruebas con node:test (API y panel en jsdom)
render.yaml                         Blueprint opcional para Render
```

## Variables de entorno

| Variable | Obligatoria | Descripción |
|---|---|---|
| `DATABASE_URL` | Sí | Link de conexión de Neon (o de un PostgreSQL local). |
| `INGEST_TOKEN` | Sí | Token Bearer para `POST /api/lecturas`. Mínimo 32 caracteres. Genera uno con `openssl rand -hex 32`. |
| `DATABASE_SSL` | No | Normalmente no se define: TLS se activa solo con el link de Neon y se desactiva en `localhost`. `true`/`false` lo fuerzan. |
| `PORT` | No | Puerto HTTP. Render lo asigna solo. Por defecto `3000`. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | No | Claves de Web Push. Genéralas una vez con `npm run vapid`. Sin ellas, las alertas quedan apagadas. |
| `VAPID_SUBJECT` | Con las claves VAPID | Contacto para los servicios push: `mailto:tu@correo.com` o una URL `https://`. |
| `ALERTA_TEMP_MAX` | No | Temperatura que dispara la alerta, en °C. Por defecto `30`. |
| `ALERTA_HUM_MAX` | No | Humedad que dispara la alerta, en %. Por defecto `70`. |
| `ALERTA_SIN_DATOS_MIN` | No | Minutos sin lecturas para avisar que un dispositivo dejó de reportar. Por defecto `5`. |
| `TEST_DATABASE_URL` | Solo pruebas | Base o rama dedicada para `npm test`. Las pruebas vacían la tabla `lecturas`. |

## Contrato de ingesta

```http
POST /api/lecturas
Content-Type: application/json
Authorization: Bearer <valor de INGEST_TOKEN>
```

```json
{
  "id": "b7c592e0-a602-431d-b50e-3012f7f9ad87",
  "dispositivo": "esp8266-rancho-01",
  "capturado_en": "2026-11-17T21:30:00.000Z",
  "temperatura": 28.5,
  "humedad": 65
}
```

| Respuesta | Cuándo |
|---|---|
| `201 {"id", "estado":"guardada"}` | La lectura se insertó. |
| `200 {"id", "estado":"duplicada"}` | El `id` ya existía. No se modifica nada. |
| `400` | Cuerpo inválido: JSON mal formado, campos faltantes, tipos incorrectos, valores fuera de rango o campos no permitidos. |
| `401` | Falta el token o no coincide. |
| `413` | El cuerpo supera 1 KB. |

Reglas de validación: `id` es un UUID; `dispositivo` tiene de 1 a 64 caracteres (letras, números, `.`, `-`, `_`); `capturado_en` es una fecha ISO 8601 en UTC terminada en `Z`; `temperatura` es un número finito; `humedad` es un número entre 0 y 100; `mq135` es opcional y, si se envía, debe ser un entero entre 0 y 1023 (si no, se guarda como `null`).

Otros endpoints (públicos, para la demo):

- `GET /api/lecturas/ultima`: la lectura más reciente, o `null` si no hay datos.
- `GET /api/dispositivos/ultimas`: arreglo con la última lectura de cada dispositivo, ordenado por nombre, o `[]` si no hay datos. Por dispositivo se elige el mayor `capturado_en` y se desempata por `id` descendente. Cada lectura incluye `sin_datos_recientes`, que se activa cuando han pasado más de 60 segundos desde la captura según el reloj de PostgreSQL.
- `GET /api/lecturas`: las 20 más recientes, ordenadas por `capturado_en` descendente y luego por `id`. Devuelve `[]` si no hay datos.
- `GET /health`: `200` si la base responde; `503` si no.

## Base de datos en Neon

1. En [Neon](https://neon.tech), crea un proyecto. Elige una región cercana a la del Web Service de Render.
2. En el panel del proyecto pulsa **Connect** y copia el **connection string** con *Connection pooling* activado. Tiene esta forma:

   ```
   postgresql://USUARIO:CLAVE@ep-xxxx-pooler.REGION.aws.neon.tech/neondb?sslmode=require
   ```
3. Ese link completo es el valor de `DATABASE_URL`. No hace falta nada más: la aplicación activa TLS, verifica el certificado y crea la tabla al arrancar.

El link contiene la contraseña. Va solo en `.env` (local) y en las variables de entorno de Render, nunca en el repositorio.

**Plan gratuito:** el sensor envía una lectura cada 10 s, así que la base nunca llega a suspenderse. Con el cómputo mínimo (0.25 CU) encendido todo el mes se usan unas 180 CU-horas, y el plan gratuito incluye 100 por proyecto al mes; al agotarse, Neon suspende el cómputo hasta el siguiente ciclo. Para una demo de días alcanza; para operar todo el mes hace falta el plan de pago o enviar lecturas con menos frecuencia. Revisa los límites vigentes en la página de precios de Neon.

Neon suspende el cómputo cuando no hay actividad. La primera consulta después de una pausa tarda un poco más; la aplicación espera hasta 15 s y se reconecta sola.

## Ejecutar en local

Requisitos: Node.js 20 o superior.

```bash
npm ci
cp .env.example .env
# Edita .env: DATABASE_URL (link de Neon) e INGEST_TOKEN (openssl rand -hex 32)

npm run migrate    # opcional; el servidor también migra al arrancar
npm run dev        # http://localhost:3000
```

Ejecutar las pruebas. Necesitan una base aparte porque vacían la tabla `lecturas`: una rama de Neon (*Branches > Create branch*) o un PostgreSQL local.

```bash
export TEST_DATABASE_URL='postgresql://...link de la rama de pruebas...'
npm test
```

Verificación manual con `curl` (en otra terminal, con el token del `.env`):

```bash
TOKEN=valor_de_INGEST_TOKEN
URL=http://localhost:3000

# POST válido -> 201
curl -i -X POST "$URL/api/lecturas" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"id":"b7c592e0-a602-431d-b50e-3012f7f9ad87","dispositivo":"esp8266-rancho-01","capturado_en":"2026-11-17T21:30:00.000Z","temperatura":28.5,"humedad":65}'

# Reenvío del mismo UUID -> 200, sin fila nueva
curl -i -X POST "$URL/api/lecturas" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"id":"b7c592e0-a602-431d-b50e-3012f7f9ad87","dispositivo":"esp8266-rancho-01","capturado_en":"2026-11-17T21:30:00.000Z","temperatura":28.5,"humedad":65}'

# Token inválido -> 401
curl -i -X POST "$URL/api/lecturas" -H "Content-Type: application/json" \
  -H "Authorization: Bearer incorrecto" -d '{}'

# Cuerpo inválido -> 400
curl -i -X POST "$URL/api/lecturas" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" -d '{"id":"x","humedad":120}'

# Lecturas
curl -s "$URL/api/lecturas/ultima"
curl -s "$URL/api/lecturas"
```

Después abre `http://localhost:3000/` en el navegador: debe mostrar 28.5 °C, 65 % y la lectura en la tabla.

## Despliegue en Render

1. **Base de datos:** crea el proyecto en Neon y copia el link (sección anterior).
2. **Web Service:** en Render, *New > Web Service*, conectando el repositorio de GitHub, con esta configuración:
   - Runtime: `Node`
   - Build Command: `npm ci`
   - Start Command: `npm start`
   - Health Check Path: `/health`
   - Environment:
     - `DATABASE_URL`: el link de conexión de Neon.
     - `INGEST_TOKEN`: pulsa *Generate* o usa un valor de `openssl rand -hex 32`.

   Alternativa: *New > Blueprint* con el archivo `render.yaml`, que crea el servicio, genera el token y te pide el link de Neon.
3. **Comprobar:** cuando termine el despliegue, prueba `https://<servicio>.onrender.com/health` y `https://<servicio>.onrender.com/api/lecturas/ultima` (debe responder `null`). Las migraciones se aplican al arrancar.

## Entrega al operador del puente

Para configurar el puente de la Raspberry Pi, entrega:

- **URL completa del POST:** `https://<servicio>.onrender.com/api/lecturas` (sustituye `<servicio>` por el nombre real del Web Service).
- **Método y cabeceras:** `POST`, `Content-Type: application/json` y `Authorization: Bearer <token>`.
- **Nombre de la variable del token:** `INGEST_TOKEN`. El valor se copia desde Render (*Environment* del Web Service). Se entrega por un canal privado y nunca se publica en el repositorio ni en el panel.

Mientras la lectura siga guardada, reenviar su UUID devuelve `200`. Si ya caducó y se eliminó, el puente puede volver a ingresarla como una lectura nueva.

## App instalable (PWA) y alertas

El panel se puede instalar como app en el teléfono y recibir notificaciones aunque esté cerrado.

**Activar en el servidor:**

1. En tu computadora ejecuta `npm run vapid` una sola vez. Imprime una *Public Key* y una *Private Key*.
2. En Render, en *Environment* del Web Service, agrega `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` y `VAPID_SUBJECT` (por ejemplo `mailto:tu@correo.com`). Guarda las claves: si las cambias, cada teléfono tiene que volver a activar las alertas.
3. Al reiniciar, el log muestra `Alertas push activas: ...`.

**Instalar y activar en el teléfono:**

- **Android (Chrome):** abre la URL del servicio, menú ⋮ → *Instalar app* (o *Agregar a pantalla principal*). En el panel pulsa **Activar alertas** y acepta el permiso.
- **iPhone (iOS 16.4 o posterior):** abre la URL en **Safari**, toca Compartir → *Agregar a inicio*, abre la app **desde el ícono** y pulsa **Activar alertas**. En iPhone las notificaciones solo funcionan con la app instalada.

**Qué avisa:** una notificación cuando la temperatura llega a `ALERTA_TEMP_MAX` o la humedad a `ALERTA_HUM_MAX`, y otra cuando vuelven a la normalidad. Igual que el firmware, se usa histéresis: la alerta se apaga cuando el valor baja 1.5 °C (temperatura) o 5 % (humedad) del límite, así que no llega un aviso cada 10 s. También avisa si un dispositivo pasa `ALERTA_SIN_DATOS_MIN` minutos sin enviar lecturas, y cuando vuelve a enviarlas. El estado de cada alerta se guarda en la tabla `alertas_estado`, así que un reinicio no repite avisos. Las lecturas atrasadas que el puente reenvía después de un corte se guardan, pero no disparan alertas.

**Límites que conviene conocer:**

- Si se cae el internet del rancho, el servidor no recibe lecturas y no puede avisar de temperatura alta. Lo que sí llega es el aviso de *dispositivo sin datos*.
- En el plan gratuito, Render suspende el servicio tras 15 minutos sin tráfico. Si el puente deja de enviar, el servicio puede dormirse antes de mandar el aviso de *sin datos*. Para que ese aviso sea confiable, usa un plan de pago o un monitor externo que consulte `/health` cada pocos minutos.

Endpoints que usa el panel: `GET /api/push/clave` (clave pública; `503` si las alertas están apagadas), `POST /api/push/suscripciones` (guarda la suscripción del navegador; solo acepta servicios push de Google, Apple, Mozilla y Microsoft, con un máximo de 200) y `DELETE /api/push/suscripciones` (la elimina).

## Retención de lecturas

El servicio de Node elimina las lecturas que llevan más de 168 horas en la base, según `recibido_en`. Ejecuta la limpieza al arrancar y cada hora mientras está activo. Si Render suspende el servicio, los registros vencidos se eliminan en la siguiente limpieza. El log de Render indica cuántas filas se eliminaron en cada ejecución.

## Decisiones de diseño

- **Campos extra:** el cuerpo que envía el puente debe tener los cinco campos del contrato y, opcionalmente, `mq135`. Cualquier otro campo devuelve `400`, para detectar pronto una configuración equivocada del puente.
- **Duplicados con contenido distinto:** si llega un UUID que ya existe con otros valores, se responde `200` y se conserva la primera versión, tal como pide el contrato.
- **Tamaño del cuerpo:** un cuerpo demasiado grande devuelve `413` y no `400`, que es el código HTTP estándar para ese caso.
- **Migraciones:** se ejecutan al arrancar el servidor, en una transacción y con un bloqueo de transacción, compatible con el link *pooled* de Neon.
- **TLS:** con el link de Neon la conexión va cifrada y se verifica el certificado del servidor.
