/*
 * Sensor del rancho: publica valores fijos de temperatura y humedad por MQTT
 * en "rancho/sensores" cada 10 segundos.
 *
 * Compila para ESP32 y para ESP8266 (Arduino IDE o PlatformIO).
 *
 * Librerías (Arduino IDE > Library Manager):
 *   - PubSubClient            (Nick O'Leary)
 *
 * Mensaje que publica (JSON):
 *   {"dispositivo":"esp8266-rancho-01","temperatura":28.5,"humedad":65.0}
 *
 * El id (UUID) y la fecha UTC los añade el puente de la Raspberry Pi.
 */

#if defined(ESP8266)
  #include <ESP8266WiFi.h>
#else
  #include <WiFi.h>
#endif
#include <PubSubClient.h>

// ---------- Configuración: cambia estos valores ----------
const char* WIFI_SSID     = "TU_RED_WIFI";
const char* WIFI_PASSWORD = "TU_CONTRASEÑA_WIFI";

const char* MQTT_HOST     = "192.0.2.1";   // IP de la Raspberry Pi (broker Mosquitto)
const uint16_t MQTT_PORT  = 1883;
const char* MQTT_USER     = "";               // déjalo vacío si el broker no pide usuario
const char* MQTT_PASSWORD = "";
const char* MQTT_TOPIC    = "rancho/sensores";

const char* DISPOSITIVO   = "esp8266-rancho-01";   // letras, números, punto, guion o guion bajo


const unsigned long INTERVALO_MS = 10000;     // una lectura cada 10 s
// ----------------------------------------------------------

WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

unsigned long ultimaLectura = 0;
unsigned long ultimoIntentoMqtt = 0;

void conectarWifi() {
  if (WiFi.status() == WL_CONNECTED) return;

  Serial.printf("Conectando a WiFi %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long inicio = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - inicio < 20000) {
    delay(500);
    Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\nWiFi conectado. IP: %s\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println("\nSin WiFi; se reintenta en el siguiente ciclo.");
  }
}

// Intenta conectar al broker como máximo una vez cada 5 s, sin bloquear el loop.
void conectarMqtt() {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
  if (millis() - ultimoIntentoMqtt < 5000 && ultimoIntentoMqtt != 0) return;
  ultimoIntentoMqtt = millis();

  Serial.print("Conectando al broker MQTT... ");
  bool ok = (strlen(MQTT_USER) > 0)
              ? mqtt.connect(DISPOSITIVO, MQTT_USER, MQTT_PASSWORD)
              : mqtt.connect(DISPOSITIVO);

  if (ok) {
    Serial.println("conectado.");
  } else {
    Serial.printf("falló (estado %d).\n", mqtt.state());
  }
}

void publicarLectura() {
  const float temperatura = 28.5f;
  const float humedad = 65.0f;

  char mensaje[128];
  snprintf(mensaje, sizeof(mensaje),
           "{\"dispositivo\":\"%s\",\"temperatura\":%.1f,\"humedad\":%.1f}",
           DISPOSITIVO, temperatura, humedad);

  if (mqtt.publish(MQTT_TOPIC, mensaje)) {
    Serial.printf("Publicado en %s: %s\n", MQTT_TOPIC, mensaje);
  } else {
    Serial.println("No se pudo publicar (sin conexión al broker).");
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  conectarWifi();
}

void loop() {
  conectarWifi();
  conectarMqtt();
  mqtt.loop();

  if (millis() - ultimaLectura >= INTERVALO_MS) {
    ultimaLectura = millis();
    if (mqtt.connected()) {
      publicarLectura();
    }
  }
}
