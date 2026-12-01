// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// analog-light: how bright it is, from a light-dependent resistor (LDR).
//
// Wiring (a voltage divider): LDR between 3.3 V and the analog pin, 10 kΩ resistor between the
// analog pin and GND. More light = higher reading.

#include <Twinlet.h>

#ifdef A0
const uint8_t LIGHT_PIN = A0;
#else
const uint8_t LIGHT_PIN = 1;  // this board has no A0: put an analog-capable pin here
#endif

#if defined(ARDUINO_ARCH_ESP32)
const float FULL_SCALE = 4095.0;  // 12-bit readings
#else
const float FULL_SCALE = 1023.0;  // 10-bit readings
#endif

void setup() {
  Twinlet.begin();
  Twinlet.metric("light", "%");
  Twinlet.metric("raw");
}

void loop() {
  Twinlet.loop();
  if (Twinlet.due()) {
    // Average a few readings: analog inputs are noisy.
    long sum = 0;
    for (int i = 0; i < 8; i++) sum += analogRead(LIGHT_PIN);
    int raw = (int)(sum / 8);
    Twinlet.set("raw", raw);
    Twinlet.set("light", 100.0 * raw / FULL_SCALE);
    Twinlet.send();
  }
}
