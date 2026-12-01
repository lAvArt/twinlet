// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// print-values: no Twinlet library, no protocol. The board prints one line of name=value pairs
// every two seconds, like you would for the Serial Monitor:
//
//   counter=12 wave=0.42 led=off
//
// In Twinlet, open the board in the serial monitor and choose "Make this a device": the serial
// bridge reads these lines and turns them into telemetry. It can also send a text command: this
// sketch understands "LED true" and "LED false" (set the bridge command template to "LED {on}").
// on/off and true/false are read as booleans by the bridge; plain numbers stay numbers.

#ifndef LED_BUILTIN
#define LED_BUILTIN 2  // the LED pin of most ESP32 boards; change it for yours
#endif

// ESP32-S3/C3/C6/H2 boards plugged in through the chip's own USB port: with the default build
// settings Serial is the other connector (UART0), so the lines are printed on the USB port too.
#if defined(ARDUINO_ARCH_ESP32) && defined(SOC_USB_SERIAL_JTAG_SUPPORTED) && SOC_USB_SERIAL_JTAG_SUPPORTED && \
    defined(ARDUINO_USB_MODE) && ARDUINO_USB_MODE && !ARDUINO_USB_CDC_ON_BOOT
#define ALSO_USB 1
HWCDC usb;
#endif

unsigned long counter = 0;
bool ledOn = false;
String input;

void printBoth(const String &line) {
  Serial.println(line);
#ifdef ALSO_USB
  usb.println(line);
#endif
}

void handle(String cmd) {
  cmd.trim();
  cmd.toUpperCase();
  if (cmd == "LED 1" || cmd == "LED ON" || cmd == "LED TRUE") ledOn = true;
  if (cmd == "LED 0" || cmd == "LED OFF" || cmd == "LED FALSE") ledOn = false;
  digitalWrite(LED_BUILTIN, ledOn ? HIGH : LOW);
}

void readCommands(Stream &s) {
  while (s.available() > 0) {
    char c = (char)s.read();
    if (c == '\n') {
      handle(input);
      input = "";
    } else if (input.length() < 40) {
      input += c;
    }
  }
}

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
#ifdef ALSO_USB
  usb.setTxTimeoutMs(0);
  usb.begin();
#endif
}

void loop() {
  readCommands(Serial);
#ifdef ALSO_USB
  readCommands(usb);
#endif
  static unsigned long last = 0;
  if (millis() - last >= 2000) {
    last = millis();
    counter++;
    float wave = sin(millis() / 10000.0);
    printBoth("counter=" + String(counter) + " wave=" + String(wave, 2) + " led=" + (ledOn ? "on" : "off"));
  }
}
