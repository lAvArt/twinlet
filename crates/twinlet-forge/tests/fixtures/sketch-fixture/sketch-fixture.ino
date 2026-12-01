// WP3 real-compile fixture: proves that the generated twinlet_config.h is found and has every define.
#include "twinlet_config.h"

static const char *cfg[] = {TWINLET_DEVICE_ID, TWINLET_HOST, TWINLET_KEY_B64, TWINLET_WIFI_SSID,
                            TWINLET_WIFI_PASS, TWINLET_FW_NAME, TWINLET_FW_VERSION, TWINLET_FW_BUILD};

void setup() {
  Serial.begin(115200);
  Serial.print("{\"t\":\"hello\",\"v\":1,\"uid\":\"fixture\",\"fw\":{\"name\":\"");
  Serial.print(TWINLET_FW_NAME);
  Serial.print("\",\"ver\":\"");
  Serial.print(TWINLET_FW_VERSION);
  Serial.print("\",\"build\":\"");
  Serial.print(TWINLET_FW_BUILD);
  Serial.println("\"}}");
  Serial.println(TWINLET_PORT);
  (void)cfg;
}

void loop() { delay(1000); }
