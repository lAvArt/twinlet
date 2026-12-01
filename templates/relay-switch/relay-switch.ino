// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// relay-switch: turn a relay module on and off from Twinlet.
//
// Wiring: module VCC and GND as its label says, IN to the pin below. Many cheap modules switch on
// when IN is LOW ("active low"): if yours does the opposite of what you ask, flip ACTIVE_LOW.
// Never touch mains wiring while it is connected.

#include <Twinlet.h>

const uint8_t RELAY_PIN = 5;
const bool ACTIVE_LOW = true;

bool relayOn = false;

void setRelay(bool on) {
  relayOn = on;
  digitalWrite(RELAY_PIN, (on != ACTIVE_LOW) ? HIGH : LOW);
}

void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  setRelay(false);  // always start switched off

  Twinlet.begin();
  Twinlet.metric("relay", TW_BOOL);

  Twinlet.command("relay", "on:bool", [](TwinletArgs &args, TwinletReply &reply) {
    setRelay(args.getBool("on"));
    reply.set("relay", relayOn);
  });

  // The answer is sent when the pulse has finished, as the protocol asks.
  Twinlet.command("pulse", "ms:int", [](TwinletArgs &args, TwinletReply &reply) {
    long ms = args.getInt("ms");
    if (ms < 1 || ms > 5000) {
      reply.fail("ms must be between 1 and 5000");
      return;
    }
    setRelay(true);
    delay(ms);
    setRelay(false);
    reply.set("relay", relayOn);
  });
}

void loop() {
  Twinlet.loop();
  if (Twinlet.due()) {
    Twinlet.set("relay", relayOn);
    Twinlet.send();
  }
}
