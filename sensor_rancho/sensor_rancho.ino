/*
 * Temperatura y humedad por DHT11. MQ135 por A0. Relé y buzzer simulados.
 * MQTT incluye una secuencia y millis() del ESP para rastrear cada muestra.
 * El puente asigna su propio UUID y la fecha UTC para la API.
 */

#if defined(ESP8266)
  #include <ESP8266WiFi.h>
#else
  #include <WiFi.h>
#endif
#include <AsyncMqttClient.h>
#include <DHT.h>
#include <stdarg.h>
#include <string.h>

// ---------- Configuración: cambia estos valores ----------
const char* WIFI_SSID     = "TU_RED_WIFI";
const char* WIFI_PASSWORD = "TU_CONTRASEÑA_WIFI";

const char* MQTT_HOST     = "192.0.2.1";   // IP de la Raspberry Pi (broker Mosquitto)
const uint16_t MQTT_PORT  = 1883;
const char* MQTT_USER     = "";               // déjalo vacío si el broker no pide usuario
const char* MQTT_PASSWORD = "";
const char* MQTT_TOPIC    = "rancho/sensores";

char DISPOSITIVO[sizeof("rancho-000000000000")];


constexpr uint32_t INTERVALO_SENSORES = 2000;
constexpr uint32_t INTERVALO_LOCAL = 200;
constexpr uint32_t INTERVALO_MQTT = 10000;
constexpr uint32_t INTERVALO_RECONEXION = 5000;
constexpr uint32_t LIMITE_REACCION_MS = 1000;
constexpr float TEMP_MAX = 30.0f;
constexpr float HUM_MAX = 70.0f;
constexpr float TEMP_HISTERESIS = 1.5f;
constexpr float HUM_HISTERESIS = 5.0f;
// ----------------------------------------------------------

#if defined(ESP8266)
constexpr uint8_t PIN_DHT = D4;  // D4 de NodeMCU corresponde a GPIO2.
#else
constexpr uint8_t PIN_DHT = 4;
#endif
DHT dht(PIN_DHT, DHT11);
bool lecturaDhtValida = false;

constexpr int MQ135_MAXIMO = 965;

struct Telemetria {
  uint32_t id;
  uint32_t capturado_en;
  float temperatura;
  float humedad;
  unsigned int mq135;
};

void escribirBuffer(const Telemetria& lectura);
Telemetria copiarBuffer();
void registrarAlarma(const char* actuador, const Telemetria& lectura);

Telemetria buffer_telemetria;
AsyncMqttClient mqtt;
uint32_t secuencia = 0;
uint32_t ultimoSensor = 0;
uint32_t ultimaEvaluacion = 0;
uint32_t ultimaPublicacion = 0;
constexpr uint32_t INTERVALO_REINTENTO_WIFI = 30000;
uint32_t ultimoIntentoWifi = 0;
#if defined(ESP8266)
WiFiEventHandler eventoDesconexionWifi;
volatile uint8_t motivoDesconexionWifi = 0;
#endif
uint32_t ultimoIntentoMqtt = 0;
bool wifiAnterior = false;
bool mqttAnterior = false;
bool intentoMqttEnCurso = false;
bool temperaturaAlta = false;
bool humedadAlta = false;
bool ventilador = false;
bool buzzer = false;
uint32_t ultimaMuestraLocal = 0;

char salidaSerial[768];
size_t bytesSerial = 0;

void registrar(const char* etiqueta, const char* formato, ...) {
  const size_t libre = sizeof(salidaSerial) - bytesSerial;
  char* destino = salidaSerial + bytesSerial;
  const int prefijo = snprintf(destino, libre, "[%lu ms] [%s] ", millis(), etiqueta);
  if (prefijo < 0 || static_cast<size_t>(prefijo) >= libre) return;
  va_list args;
  va_start(args, formato);
  const int cuerpo = vsnprintf(destino + prefijo, libre - prefijo, formato, args);
  va_end(args);
  if (cuerpo >= 0 && static_cast<size_t>(cuerpo) < libre - prefijo - 1) {
    bytesSerial += prefijo + cuerpo;
    salidaSerial[bytesSerial++] = '\n';
  }
}

void enviarRegistrosSerial() {
  const int disponible = Serial.availableForWrite();
  if (disponible <= 0 || bytesSerial == 0) return;
  const size_t capacidad = static_cast<size_t>(disponible);
  const size_t cantidad = bytesSerial < capacidad ? bytesSerial : capacidad;
  const size_t escritos = Serial.write(reinterpret_cast<const uint8_t*>(salidaSerial), cantidad);
  bytesSerial -= escritos;
  memmove(salidaSerial, salidaSerial + escritos, bytesSerial);
}

// Sección crítica cooperativa: solo loop() accede al buffer. Las ISR y las
// funciones de red no lo tocan. La asignación y la copia no ceden el control.
void escribirBuffer(const Telemetria& lectura) {
  buffer_telemetria = lectura;
}

Telemetria copiarBuffer() {
  return buffer_telemetria;
}

void leerSensores(uint32_t ahora) {
  const float humedad = dht.readHumidity();
  const float temperatura = dht.readTemperature();
  lecturaDhtValida = !isnan(humedad) && !isnan(temperatura);
  if (!lecturaDhtValida) {
    registrar("SENSOR", "DHT11: error de lectura");
    return;
  }

  const unsigned int mq135 = static_cast<unsigned int>(constrain(analogRead(A0), 0, MQ135_MAXIMO));
  const Telemetria lectura = {++secuencia, ahora, temperatura, humedad, mq135};
  escribirBuffer(lectura);
  registrar("SENSOR", "id=%lu t=%.1f h=%.1f mq135=%u",
            static_cast<unsigned long>(lectura.id), lectura.temperatura,
            lectura.humedad, lectura.mq135);
}

bool aplicarHisteresis(float valor, float maximo, float margen, bool alta) {
  return alta ? valor > maximo - margen : valor >= maximo;
}

void registrarAlarma(const char* actuador, const Telemetria& lectura) {
  const uint32_t latencia = millis() - lectura.capturado_en;
  registrar("ALARMA", "%s ON id=%lu latencia=%lu ms <1000=%s",
            actuador, static_cast<unsigned long>(lectura.id), static_cast<unsigned long>(latencia),
            latencia < LIMITE_REACCION_MS ? "SI" : "NO");
}

// Consumidor local: actualiza los estados simulados sin consultar la red.
void evaluarActuadores() {
  const Telemetria lectura = copiarBuffer();
  temperaturaAlta = aplicarHisteresis(lectura.temperatura, TEMP_MAX, TEMP_HISTERESIS, temperaturaAlta);
  humedadAlta = aplicarHisteresis(lectura.humedad, HUM_MAX, HUM_HISTERESIS, humedadAlta);
  const bool ventiladorAnterior = ventilador;
  const bool buzzerAnterior = buzzer;
  ventilador = temperaturaAlta;
  buzzer = temperaturaAlta || humedadAlta;
  if (ventilador && !ventiladorAnterior) registrarAlarma("ventilador", lectura);
  if (buzzer && !buzzerAnterior) registrarAlarma("buzzer", lectura);
  if (lectura.id != ultimaMuestraLocal) {
    ultimaMuestraLocal = lectura.id;
    registrar("LOCAL", "id=%lu ventilador=%s buzzer=%s", static_cast<unsigned long>(lectura.id),
              ventilador ? "ON" : "OFF", buzzer ? "ON" : "OFF");
  }
}

void atenderRed(uint32_t ahora) {
#if defined(ESP8266)
  if (motivoDesconexionWifi != 0) {
    const unsigned motivo = motivoDesconexionWifi;
    motivoDesconexionWifi = 0;
    registrar("RED", "motivo de desconexión WiFi=%u", motivo);
  }
#endif
  const bool wifiActivo = WiFi.status() == WL_CONNECTED;
  const bool mqttActivo = wifiActivo && mqtt.connected();
  if (wifiActivo) ultimoIntentoWifi = ahora;
  if (wifiActivo != wifiAnterior) {
    wifiAnterior = wifiActivo;
    if (wifiActivo) {
      const IPAddress ip = WiFi.localIP();
      registrar("RED", "WiFi conectado; IP=%u.%u.%u.%u RSSI=%ld dBm", ip[0], ip[1], ip[2], ip[3], static_cast<long>(WiFi.RSSI()));
    } else {
      registrar("RED", "WiFi desconectado");
    }
  }
  if (mqttActivo != mqttAnterior) {
    mqttAnterior = mqttActivo;
    if (mqttActivo) ultimaPublicacion = ahora - INTERVALO_MQTT;
    registrar("RED", "MQTT %s", mqttActivo ? "conectado" : "desconectado");
  }
  if (!wifiActivo) {
    if (intentoMqttEnCurso || mqtt.connected()) mqtt.disconnect(true);
    intentoMqttEnCurso = false;
    if (ahora - ultimoIntentoWifi >= INTERVALO_REINTENTO_WIFI) {
      ultimoIntentoWifi = ahora;
      registrar("RED", "iniciando WiFi");
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
    return;
  }
  if (mqttActivo) {
    intentoMqttEnCurso = false;
    return;
  }
  if (ahora - ultimoIntentoMqtt < INTERVALO_RECONEXION) return;
  if (intentoMqttEnCurso) {
    mqtt.disconnect(true);
    intentoMqttEnCurso = false;
    registrar("RED", "intento MQTT sin conexión; se reintentará");
    return;
  }
  ultimoIntentoMqtt = ahora;
  intentoMqttEnCurso = true;
  registrar("RED", "iniciando MQTT");
  mqtt.connect();
}

// Transmisor: serializa una sola copia. MQTT despacha por eventos de AsyncTCP.
void publicarLectura() {
  if (!lecturaDhtValida) return;
  if (WiFi.status() != WL_CONNECTED || !mqtt.connected()) {
    registrar("RED", "publicación omitida; MQTT sin conexión");
    return;
  }
  const Telemetria lectura = copiarBuffer();
  char mensaje[224];
  const int longitud = snprintf(mensaje, sizeof(mensaje),
    "{\"dispositivo\":\"%s\",\"temperatura\":%.1f,\"humedad\":%.1f,\"mq135\":%u,\"id\":%lu,\"capturado_en\":%lu}",
    DISPOSITIVO, lectura.temperatura, lectura.humedad, lectura.mq135,
    static_cast<unsigned long>(lectura.id), static_cast<unsigned long>(lectura.capturado_en));

  if (longitud > 0 && static_cast<size_t>(longitud) < sizeof(mensaje) &&
      mqtt.publish(MQTT_TOPIC, 0, false, mensaje, longitud)) {
    registrar("RED", "MQTT encolado %s", mensaje);
  } else {
    registrar("RED", "MQTT rechazó id=%lu", static_cast<unsigned long>(lectura.id));
  }
}

void setup() {
  Serial.begin(115200);
  dht.begin();
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
#if defined(ESP8266)
  eventoDesconexionWifi = WiFi.onStationModeDisconnected([](const WiFiEventStationModeDisconnected& evento) {
    motivoDesconexionWifi = evento.reason;
  });
#endif
  IPAddress direccion;
  if (direccion.fromString(MQTT_HOST)) {
    mqtt.setServer(direccion, MQTT_PORT);
  } else {
    mqtt.setServer(MQTT_HOST, MQTT_PORT);
  }
  uint8_t mac[6];
  WiFi.macAddress(mac);
  snprintf(DISPOSITIVO, sizeof(DISPOSITIVO), "rancho-%02x%02x%02x%02x%02x%02x",
           static_cast<unsigned>(mac[0]), static_cast<unsigned>(mac[1]),
           static_cast<unsigned>(mac[2]), static_cast<unsigned>(mac[3]),
           static_cast<unsigned>(mac[4]), static_cast<unsigned>(mac[5]));
  if (strcmp(DISPOSITIVO, "rancho-68c63af62eb1") == 0) {
    strcpy(DISPOSITIVO, "esp8266-rancho-02");
  } else if (strcmp(DISPOSITIVO, "rancho-ecfabc58dd5e") == 0) {
    strcpy(DISPOSITIVO, "esp8266-rancho-03");
  }
  mqtt.setClientId(DISPOSITIVO);
  if (MQTT_USER[0] != '\0') mqtt.setCredentials(MQTT_USER, MQTT_PASSWORD);
  const uint32_t ahora = millis();
  ultimoSensor = ahora - INTERVALO_SENSORES;
  // Desfase de 100 ms para medir la reacción aunque los intervalos sean múltiplos.
  ultimaEvaluacion = ahora - INTERVALO_LOCAL / 2;
  ultimaPublicacion = ahora;
  ultimoIntentoWifi = ahora - INTERVALO_REINTENTO_WIFI;
  ultimoIntentoMqtt = ahora - INTERVALO_RECONEXION;
}

void loop() {
  const uint32_t ahora = millis();
  if (ahora - ultimoSensor >= INTERVALO_SENSORES) {
    ultimoSensor = ahora;
    leerSensores(ahora);
  }
  if (ahora - ultimaEvaluacion >= INTERVALO_LOCAL) {
    ultimaEvaluacion = ahora;
    evaluarActuadores();
  }
  atenderRed(ahora);
  if (ahora - ultimaPublicacion >= INTERVALO_MQTT) {
    ultimaPublicacion = ahora;
    publicarLectura();
  }
  enviarRegistrosSerial();
  const uint32_t duracion = millis() - ahora;
  if (duracion > 50) {
    registrar("LOCAL", "iteración lenta: %lu ms", static_cast<unsigned long>(duracion));
  }
}
