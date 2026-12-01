// Fallback copy used only when the repository's templates/ folder is not available at build time.
// It speaks a minimal subset of the Twinlet protocol by hand, so it needs no library.
#include "twinlet_config.h"

#ifndef LED_BUILTIN
#define LED_BUILTIN 2
#endif

unsigned long last = 0;
bool led = false;

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
}

void loop() {
  if (millis() - last >= 5000) {
    last = millis();
    led = !led;
    digitalWrite(LED_BUILTIN, led ? HIGH : LOW);
    Serial.print("uptime_s=");
    Serial.print(millis() / 1000);
    Serial.print(" led=");
    Serial.println(led ? "on" : "off");
  }
}
