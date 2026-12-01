// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// button-door: a reed switch on a door (or any push button).
//
// Wiring: one leg of the switch to the pin below, the other leg to GND. No resistor needed: the
// board's internal pull-up keeps the pin HIGH while the switch is open. With the magnet next to a
// reed switch (door closed) the pin reads LOW.

#include <Twinlet.h>

const uint8_t SWITCH_PIN = 4;
const bool OPEN_WHEN_HIGH = true;  // false if your switch is closed when the door is open

bool doorOpen = false;
unsigned long opens = 0;

bool readDoor() { return (digitalRead(SWITCH_PIN) == HIGH) == OPEN_WHEN_HIGH; }

void report() {
  Twinlet.set("door_open", doorOpen);
  Twinlet.set("opens", opens);
  Twinlet.send();
}

void setup() {
  pinMode(SWITCH_PIN, INPUT_PULLUP);
  doorOpen = readDoor();

  Twinlet.begin();
  Twinlet.metric("door_open", TW_BOOL);
  Twinlet.metric("opens");
  Twinlet.command("reset_count", [](TwinletArgs &args, TwinletReply &reply) {
    opens = 0;
    reply.set("opens", opens);
  });
}

void loop() {
  Twinlet.loop();

  // A change is reported at once (after 30 ms without bouncing), not just at the next interval.
  static bool candidate = doorOpen;
  static unsigned long since = 0;
  bool now = readDoor();
  if (now != candidate) {
    candidate = now;
    since = millis();
  } else if (now != doorOpen && millis() - since > 30) {
    doorOpen = now;
    if (doorOpen) opens++;
    report();
  }

  if (Twinlet.due()) report();
}
