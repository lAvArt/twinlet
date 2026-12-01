// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// dht-climate: temperature and humidity from a DHT22 (or DHT11) sensor.
//
// Wiring: sensor VCC to 3.3 V (or 5 V on an Uno), GND to GND, DATA to the pin below. Bare sensors
// need a 10 kΩ resistor from DATA to VCC; most modules on a small board already have it.

#include <Twinlet.h>
#include "dht.h"  // a small DHT reader in this sketch folder: nothing to install

const uint8_t DHT_PIN = 4;     // the pin DATA is connected to
const bool IS_DHT22 = true;    // false for the blue DHT11

void setup() {
  Twinlet.begin();
  Twinlet.metric("temp", "C");
  Twinlet.metric("hum", "%");
  Twinlet.metric("sensor_ok", TW_BOOL);
}

void loop() {
  Twinlet.loop();
  if (Twinlet.due()) {
    DhtReading r = dhtRead(DHT_PIN, IS_DHT22);  // waits about 5 ms; at most one real read per 2 s
    Twinlet.set("sensor_ok", r.ok);
    if (r.ok) {
      Twinlet.set("temp", r.temp);
      Twinlet.set("hum", r.hum);
    } else {
      Twinlet.log(TW_WARN, "DHT sensor did not answer: check the wiring and the pin");
    }
    Twinlet.send();
  }
}
