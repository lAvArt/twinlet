// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// blank: the smallest Twinlet sketch. Rename "value", read your sensor, add commands.
// The library reference is in firmware/arduino/Twinlet/README.md.

#include <Twinlet.h>

void setup() {
  Twinlet.begin();
  Twinlet.metric("value");  // declare each metric: Twinlet.metric("temp", "C"); Twinlet.metric("on", TW_BOOL);

  // A command looks like this:
  // Twinlet.command("led", "on:bool", [](TwinletArgs &args, TwinletReply &reply) {
  //   digitalWrite(LED_BUILTIN, args.getBool("on"));
  //   reply.set("led", args.getBool("on"));
  // });
}

void loop() {
  Twinlet.loop();  // first thing in loop(), and avoid long delay() calls
  if (Twinlet.due()) {
    Twinlet.set("value", analogRead(0));
    Twinlet.send();
  }
}
