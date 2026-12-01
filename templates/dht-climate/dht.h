// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// A small reader for DHT22 (AM2302) and DHT11 sensors, so the sketch needs no extra library.
// The sensor answers a start pulse with 40 bits; each bit is a ~50 µs low followed by a high of
// ~27 µs (0) or ~70 µs (1). The bits are timed with micros() while interrupts are paused (~4 ms).
#pragma once
#include <Arduino.h>

struct DhtReading {
  bool ok;
  float temp;  // °C
  float hum;   // %
};

// Wait while the pin stays at `level`; returns the time it took in µs, or 0 on timeout.
static uint32_t dhtPulse(uint8_t pin, int level, uint32_t timeoutUs) {
  uint32_t start = micros();
  while (digitalRead(pin) == level) {
    if (micros() - start > timeoutUs) return 0;
  }
  uint32_t t = micros() - start;
  return t ? t : 1;
}

DhtReading dhtRead(uint8_t pin, bool dht22) {
  static DhtReading last = {false, NAN, NAN};
  static uint32_t lastAt = 0;
  static bool once = false;
  // The sensor needs 2 s between reads (1 s for a DHT11): answer from the last read meanwhile.
  if (once && millis() - lastAt < 2000) return last;
  once = true;
  lastAt = millis();

  uint8_t data[5] = {0, 0, 0, 0, 0};
  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  delay(dht22 ? 2 : 20);  // start pulse
  pinMode(pin, INPUT_PULLUP);
  delayMicroseconds(30);
  bool ok = true;
  noInterrupts();
  if (!dhtPulse(pin, HIGH, 100) || !dhtPulse(pin, LOW, 100) || !dhtPulse(pin, HIGH, 100)) {
    ok = false;
  } else {
    for (int i = 0; i < 40 && ok; i++) {
      if (!dhtPulse(pin, LOW, 100)) ok = false;
      uint32_t high = dhtPulse(pin, HIGH, 120);
      if (!high) ok = false;
      data[i / 8] = (uint8_t)((data[i / 8] << 1) | (high > 40 ? 1 : 0));
    }
  }
  interrupts();
  if (ok && (uint8_t)(data[0] + data[1] + data[2] + data[3]) != data[4]) ok = false;  // checksum
  DhtReading r = {false, NAN, NAN};
  if (ok) {
    if (dht22) {
      r.hum = ((data[0] << 8) | data[1]) / 10.0f;
      r.temp = (((data[2] & 0x7f) << 8) | data[3]) / 10.0f;
      if (data[2] & 0x80) r.temp = -r.temp;
    } else {
      r.hum = data[0] + data[1] / 10.0f;
      r.temp = data[2] + (data[3] & 0x7f) / 10.0f;
      if (data[3] & 0x80) r.temp = -r.temp;
    }
    r.ok = r.hum >= 0 && r.hum <= 100 && r.temp > -50 && r.temp < 90;
  }
  last = r;
  return r;
}
