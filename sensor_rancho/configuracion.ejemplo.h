#pragma once

#include <stdint.h>

constexpr char WIFI_SSID[] = "TU_RED_WIFI";
constexpr char WIFI_PASSWORD[] = "TU_CLAVE_WIFI";

constexpr char MQTT_HOST[] = "IP_DE_LA_RASPBERRY_PI";
constexpr uint16_t MQTT_PORT = 1883;
// Deja el usuario y la contraseña vacíos si el broker permite acceso anónimo.
constexpr char MQTT_USER[] = "";
constexpr char MQTT_PASSWORD[] = "";
constexpr char MQTT_TOPIC[] = "rancho/sensores";
