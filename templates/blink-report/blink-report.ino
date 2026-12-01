// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// blink-report: the first sketch to try. No parts needed, just the board on a USB cable.
//
// It reports the LED state, how long the board has been running and (on ESP32 chips that have
// one) the chip temperature, and it accepts two commands: "led" to switch the LED on or off and
// "identify" to blink it so you can see which board is which.

#include <Twinlet.h>

// Most boards define LED_BUILTIN. If yours does not, put the pin of its LED here.
#ifndef LED_BUILTIN
#define LED_BUILTIN 2
#endif

bool ledOn = false;

void setLed(bool on) {
  ledOn = on;
  digitalWrite(LED_BUILTIN, on ? HIGH : LOW);
}

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  setLed(false);

  Twinlet.begin();  // USB serial, or Wi-Fi when Twinlet set one up for this board

  Twinlet.metric("led", TW_BOOL);
  Twinlet.metric("uptime_s", "s");
#if defined(ARDUINO_ARCH_ESP32) && SOC_TEMP_SENSOR_SUPPORTED
  Twinlet.metric("temp", "C");
#endif

  Twinlet.command("led", "on:bool", [](TwinletArgs &args, TwinletReply &reply) {
    setLed(args.getBool("on"));
    reply.set("led", ledOn);
  });

  Twinlet.command("identify", [](TwinletArgs &args, TwinletReply &reply) {
    bool was = ledOn;
    for (int i = 0; i < 6; i++) {  // three quick blinks (about half a second)
      setLed(i % 2 == 0);
      delay(80);
    }
    setLed(was);
  });
}

void loop() {
  Twinlet.loop();  // keep this at the top of loop(): it never blocks

  if (Twinlet.due()) {  // true once per interval the host asks for
    Twinlet.set("led", ledOn);
    Twinlet.set("uptime_s", millis() / 1000);
#if defined(ARDUINO_ARCH_ESP32) && SOC_TEMP_SENSOR_SUPPORTED
    Twinlet.set("temp", temperatureRead());
#endif
    Twinlet.send();
  }
}
