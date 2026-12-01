// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Host-side tests of the Twinlet library core: the protocol engine compiled with g++ against a
// fake Stream and a fake clock. run.sh builds it twice: with the ESP32 limits and with the AVR
// limits (192-byte line buffer, 6 metrics, 4 commands, no proofs).

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "twinlet_core.h"

static int g_checks = 0, g_fail = 0;
#define CHECK(cond, ...)                                    \
  do {                                                      \
    g_checks++;                                             \
    if (!(cond)) {                                          \
      g_fail++;                                             \
      printf("FAIL %s:%d: %s: ", __FILE__, __LINE__, #cond); \
      printf(__VA_ARGS__);                                  \
      printf("\n");                                         \
    }                                                       \
  } while (0)

// --- fakes ---------------------------------------------------------------------------------------

static uint32_t g_now = 1000;
static uint32_t fake_millis() { return g_now; }
static uint32_t fake_rand() { return 0x13579bdfu; }

static FILE* g_transcript = 0;

class FakeStream : public TwIo {
 public:
  char in[8192];
  size_t inLen = 0, inPos = 0;
  char out[16384];
  size_t outLen = 0;
  size_t taken = 0;  // lines already consumed by next()

  void feed(const char* s) {
    size_t n = strlen(s);
    memcpy(in + inLen, s, n);
    inLen += n;
  }
  void feedLine(const char* s) {
    feed(s);
    feed("\n");
  }
  int read() override { return inPos < inLen ? (unsigned char)in[inPos++] : -1; }
  size_t write(const uint8_t* d, size_t n) override {
    memcpy(out + outLen, d, n);
    outLen += n;
    out[outLen] = 0;
    return n;
  }
  // Next complete line the device wrote, or 0.
  const char* next() {
    static char line[4096];
    if (taken >= outLen) return 0;
    const char* nl = (const char*)memchr(out + taken, '\n', outLen - taken);
    if (!nl) return 0;
    size_t n = (size_t)(nl - (out + taken));
    memcpy(line, out + taken, n);
    line[n] = 0;
    taken += n + 1;
    if (g_transcript) fprintf(g_transcript, "%s\n", line);
    return line;
  }
  int pending() {
    int n = 0;
    for (size_t i = taken; i < outLen; i++) n += out[i] == '\n';
    return n;
  }
};

static bool has(const char* line, const char* part) { return line && strstr(line, part); }

// --- handlers --------------------------------------------------------------------------------------

static bool g_led = false;
static int g_handlerCalls = 0;
static TwinletCore* g_core = 0;

static void onLed(TwinletArgs& a, TwinletReply& r) {
  g_handlerCalls++;
  g_led = a.getBool("on");
  r.set("led", g_led);
}

static void onSay(TwinletArgs& a, TwinletReply& r) {
  char buf[32];
  a.getString("text", buf, sizeof(buf));
  if (strcmp(buf, "no") == 0) {
    r.fail("will not say no");
    return;
  }
  r.set("said", buf);
  r.set("times", a.getInt("times", 1));
  g_core->loop();  // Re-entrance is ignored instead of corrupting the line buffer.
}

static uint8_t g_storedKey[32];
static bool g_gotKey = false;
static void onKey(const uint8_t k[32]) {
  memcpy(g_storedKey, k, 32);
  g_gotKey = true;
}

static int g_states[16];
static int g_nStates = 0;
static void onState(TwState s) {
  if (g_nStates < 16) g_states[g_nStates++] = s;
}

static const uint8_t VEC_KEY[32] = {0,  1,  2,  3,  4,  5,  6,  7,  8,  9,  10, 11, 12, 13, 14, 15,
                                    16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31};
#if TW_WITH_AUTH
static const char* VEC_NONCE = "000102030405060708090a0b0c0d0e0f";
static const char* VEC_MAC = "eeb9543696e3ec98b8cf127c6c08bf461047100602c5c42feaf291d590236386";
static const char* VEC_HOST_MAC = "59c078b45d722fb04f8f7c0563d74887c654e5fc86e046f60bf1ff481f4be554";
#endif

static void setupCore(TwinletCore& c) {
  c.identity("esp32-a1b2c3", "desk-sensor", "esp32:esp32:esp32");
  c.firmware("blink-report", "0.1.0", "9f2c1a7e");
  c.metric("temp", "C", TW_NUMBER);
  c.metric("led", "", TW_BOOL);
  c.command("led", "on:bool", onLed);
  c.command("say", "text:string,times:int", onSay);
  c.onState(onState);
  c.onKey(onKey);
  c.entropy(fake_rand);
}

// --- tests ---------------------------------------------------------------------------------------

static void test_serial_session() {
  FakeStream io;
  TwinletCore c;
  g_core = &c;
  setupCore(c);
  c.attach(&io, fake_millis, true);
  CHECK(c.state() == TW_CONNECTING, "state %d", c.state());

  // Boot noise before the host's challenge: plain text, binary junk, an over-long line, a JSON
  // line that is not TLP, and a bare carriage return. None of it may produce a reply.
  io.feed("ets Jun  8 2016 00:22:57\r\nrst:0x1 (POWERON_RESET)\r\n");
  io.feed("\x01\xff\xfe binary\n");
  char longl[400];
  memset(longl, 'x', sizeof(longl) - 1);
  longl[sizeof(longl) - 1] = 0;
  longl[0] = '{';
  io.feedLine(longl);
  io.feedLine("{\"no_type\":1}");
  io.feedLine("[1,2,3]");
  c.loop();
  CHECK(io.pending() == 0, "noise produced output: %s", io.out);

  // The host repeats its challenge (the board was still booting); every one gets a hello.
  io.feedLine("{\"t\":\"challenge\",\"v\":1,\"nonce\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}");
  c.loop();
  const char* h = io.next();
  CHECK(has(h, "{\"t\":\"hello\",\"v\":1,\"uid\":\"esp32-a1b2c3\",\"id\":\"desk-sensor\""), "%s", h);
  CHECK(has(h, "\"fw\":{\"name\":\"blink-report\",\"ver\":\"0.1.0\",\"build\":\"9f2c1a7e\"}"), "%s", h);
  CHECK(has(h, "\"metrics\":[{\"k\":\"temp\",\"u\":\"C\",\"kind\":\"number\"},{\"k\":\"led\",\"kind\":\"boolean\"}]"), "%s", h);
  CHECK(has(h, "\"cmds\":[{\"n\":\"led\",\"args\":{\"on\":\"bool\"}},{\"n\":\"say\",\"args\":{\"text\":\"string\",\"times\":\"int\"}}]"), "%s", h);
  CHECK(!has(h, "\"mac\""), "serial hello carries no mac: %s", h);
  char ml[32];
  snprintf(ml, sizeof(ml), "\"max_line\":%d}", TW_LINE_MAX - 1);
  CHECK(has(h, ml), "%s", h);
  g_now += 2000;
  io.feedLine("{\"t\":\"challenge\",\"v\":1,\"nonce\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"host\":\"omarchy\"}");
  c.loop();
  CHECK(has(io.next(), "\"t\":\"hello\""), "second hello");
  CHECK(!c.due(), "nothing is due before welcome");

  io.feedLine("{\"t\":\"welcome\",\"v\":1,\"id\":\"desk-sensor\",\"time\":1796140800000,\"interval_ms\":5000,\"state\":\"approved\",\"extra\":{\"x\":[1,2]}}");
  c.loop();
  CHECK(c.state() == TW_ONLINE && c.connected(), "online: %d", c.state());
  CHECK(c.due(), "first tel right after welcome");
  CHECK(!c.due(), "only once");
  c.set("temp", 21.4);
  c.set("led", false);
  c.send();
  const char* t = io.next();
  CHECK(t && strcmp(t, "{\"t\":\"tel\",\"ts\":1796140800000,\"m\":{\"temp\":21.4,\"led\":false}}") == 0, "%s", t);
  c.send();
  CHECK(io.pending() == 0, "nothing staged, nothing sent");

  g_now += 4999;
  CHECK(!c.due(), "not yet");
  g_now += 1;
  CHECK(c.due(), "after 5000 ms");

  // Commands.
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0001\",\"name\":\"led\",\"args\":{\"on\":true},\"ttl_ms\":10000}");
  c.loop();
  const char* a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0001\",\"ok\":true,\"result\":{\"led\":true}}") == 0, "%s", a);
  CHECK(g_led, "handler ran");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0002\",\"name\":\"fly\"}");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0003\",\"name\":\"led\"}");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0004\",\"name\":\"led\",\"args\":{\"on\":1}}");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0005\",\"name\":\"say\",\"args\":{\"text\":\"no\",\"times\":2}}");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0006\",\"name\":\"say\",\"args\":{\"times\":3,\"text\":\"h\\\"i\\u00e9\"}}");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0007\",\"name\":\"say\",\"args\":{\"text\":\"x\",\"times\":2.5}}");
  int before = g_handlerCalls;
  c.loop();
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0002\",\"ok\":false,\"err\":\"unknown command\"}") == 0, "%s", a);
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0003\",\"ok\":false,\"err\":\"missing argument on\"}") == 0, "%s", a);
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0004\",\"ok\":false,\"err\":\"argument on must be bool\"}") == 0, "%s", a);
  CHECK(g_handlerCalls == before, "handlers do not run for bad arguments");
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0005\",\"ok\":false,\"err\":\"will not say no\"}") == 0, "%s", a);
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0006\",\"ok\":true,\"result\":{\"said\":\"h\\\"i\xc3\xa9\",\"times\":3}}") == 0, "%s", a);
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0007\",\"ok\":false,\"err\":\"argument times must be int\"}") == 0, "%s", a);

  // cfg changes the interval and is acknowledged.
  io.feedLine("{\"t\":\"cfg\",\"id\":\"c_0008\",\"interval_ms\":1000}");
  c.loop();
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ack\",\"id\":\"c_0008\",\"ok\":true}") == 0, "%s", a);
  CHECK(c.intervalMs() == 1000, "%u", (unsigned)c.intervalMs());
  g_now += 999;
  CHECK(!c.due(), "999 ms");
  g_now += 1;
  CHECK(c.due(), "1000 ms");

  // ping/pong, unknown types and fields.
  io.feedLine("{\"t\":\"from-the-future\",\"x\":1}");
  io.feedLine("{\"t\":\"ping\",\"extra\":true}");
  c.loop();
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"pong\"}") == 0, "%s", a);
  CHECK(io.pending() == 0, "unknown type ignored");

  // Heartbeat: after 15 s of silence the device pings; on serial it never gives up.
  g_now += 15000;
  c.loop();
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"ping\"}") == 0, "%s", a);
  g_now += 60000;
  c.loop();
  CHECK(!c.wantsReconnect(), "serial link does not time out");
  CHECK(io.pending() == 0, "only one ping");

  // Values: strings are escaped, NaN is skipped, numbers are compact.
  c.set("temp", 0.0 / 0.0);
  c.set("led", true);
  c.set("mode", "say \"hi\"");
  c.send();
  a = io.next();
  CHECK(has(a, "\"m\":{\"led\":true,\"mode\":\"say \\\"hi\\\"\"}"), "%s", a);
  c.set("temp", -0.5);
  c.send();
  CHECK(has(io.next(), "\"m\":{\"temp\":-0.5}"), "negative");
  c.set("temp", 1234567.0);
  c.send();
  CHECK(has(io.next(), "\"m\":{\"temp\":1234567}"), "integer");
  c.set("temp", 0.001);
  c.send();
  CHECK(has(io.next(), "\"m\":{\"temp\":0.001}"), "small");

  // Logs.
  c.log(TW_WARN, "low battery\n\"now\"");
  a = io.next();
  CHECK(a && strcmp(a, "{\"t\":\"log\",\"lvl\":\"warn\",\"msg\":\"low battery \\\"now\\\"\"}") == 0, "%s", a);

  // The host says bye: back to waiting for a challenge; commands are ignored meanwhile.
  io.feedLine("{\"t\":\"bye\",\"reason\":\"update\"}");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_0009\",\"name\":\"led\",\"args\":{\"on\":false}}");
  c.loop();
  CHECK(c.state() == TW_CONNECTING, "after bye: %d", c.state());
  CHECK(io.pending() == 0, "no ack while not online");
  c.set("temp", 1.0);
  c.send();
  CHECK(io.pending() == 0, "no tel while not online");
  CHECK(g_nStates >= 2 && g_states[0] == TW_CONNECTING && g_states[1] == TW_ONLINE, "state callbacks");
}

static void test_pending_then_key() {
  FakeStream io;
  TwinletCore c;
  g_core = &c;
  setupCore(c);
  g_gotKey = false;
  c.attach(&io, fake_millis, false);
  io.feedLine("{\"t\":\"challenge\",\"v\":1,\"nonce\":\"ffeeddccbbaa99887766554433221100\"}");
  c.loop();
  const char* h = io.next();
  CHECK(has(h, "\"t\":\"hello\"") && !has(h, "\"mac\""), "unpaired hello has no mac: %s", h);
  io.feedLine("{\"t\":\"welcome\",\"v\":1,\"id\":\"esp32-a1b2c3\",\"time\":1796140800000,\"interval_ms\":5000,\"state\":\"pending\"}");
  c.loop();
  CHECK(c.state() == TW_PENDING, "pending: %d", c.state());
  CHECK(c.due(), "pending devices still report");
  c.set("temp", 20.0);
  c.send();
  CHECK(has(io.next(), "\"t\":\"tel\""), "tel while pending");
  io.feedLine("{\"t\":\"cmd\",\"id\":\"c_1\",\"name\":\"led\",\"args\":{\"on\":true}}");
  c.loop();
  CHECK(io.pending() == 0, "no commands while pending");
  io.feedLine("{\"t\":\"welcome\",\"v\":1,\"id\":\"window-light\",\"time\":1796140842000,\"interval_ms\":5000,\"state\":\"approved\",\"key\":\"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8\"}");
  c.loop();
  CHECK(c.state() == TW_ONLINE, "approved: %d", c.state());
  CHECK(g_gotKey && memcmp(g_storedKey, VEC_KEY, 32) == 0, "key decoded and handed over");
  // Network silence: ping after 15 s, reconnect after 45 s.
  g_now += 15000;
  c.loop();
  CHECK(has(io.next(), "\"t\":\"ping\""), "ping");
  g_now += 30000;
  c.loop();
  CHECK(c.wantsReconnect(), "network link gives up after 45 s");
}

#if TW_WITH_AUTH
static void test_auth() {
  char mac[65];
  const char* p1[3] = {VEC_NONCE, ":", "esp32-a1b2c3"};
  tw_hmac_hex(VEC_KEY, 32, p1, 3, mac);
  CHECK(strcmp(mac, VEC_MAC) == 0, "hello.mac vector: %s", mac);
  const char* p2[4] = {"101112131415161718191a1b1c1d1e1f", ":", VEC_NONCE, ":host"};
  tw_hmac_hex(VEC_KEY, 32, p2, 4, mac);
  CHECK(strcmp(mac, VEC_HOST_MAC) == 0, "welcome.mac vector: %s", mac);
  // RFC 4231 test case 2 (key "Jefe").
  const char* p3[1] = {"what do ya want for nothing?"};
  tw_hmac_hex((const uint8_t*)"Jefe", 4, p3, 1, mac);
  CHECK(strcmp(mac, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843") == 0, "RFC 4231: %s", mac);

  // A paired device on a network link proves itself and checks the host.
  FakeStream io;
  TwinletCore c;
  g_core = &c;
  setupCore(c);
  c.key(VEC_KEY);
  c.attach(&io, fake_millis, false);
  char ch[128];
  snprintf(ch, sizeof(ch), "{\"t\":\"challenge\",\"v\":1,\"nonce\":\"%s\"}", VEC_NONCE);
  io.feedLine(ch);
  c.loop();
  const char* h = io.next();
  char want[100];
  snprintf(want, sizeof(want), "\"mac\":\"%s\"", VEC_MAC);
  CHECK(has(h, want), "hello carries the vector mac: %s", h);
  const char* cnp = strstr(h, "\"cn\":\"");
  char cn[33] = {0};
  if (cnp) memcpy(cn, cnp + 6, 32);
  CHECK(strlen(cn) == 32, "cn present");
  const char* p4[4] = {cn, ":", VEC_NONCE, ":host"};
  char hm[65];
  tw_hmac_hex(VEC_KEY, 32, p4, 4, hm);
  char w[300];
  snprintf(w, sizeof(w), "{\"t\":\"welcome\",\"v\":1,\"id\":\"desk-sensor\",\"time\":1,\"interval_ms\":5000,\"state\":\"approved\",\"mac\":\"%s\"}", hm);
  io.feedLine(w);
  c.loop();
  CHECK(c.state() == TW_ONLINE, "right host accepted");

  // An impostor's welcome.mac is refused.
  io.feedLine(ch);
  c.loop();
  io.next();
  snprintf(w, sizeof(w), "{\"t\":\"welcome\",\"v\":1,\"id\":\"x\",\"time\":1,\"interval_ms\":5000,\"state\":\"approved\",\"mac\":\"%s\"}", VEC_MAC);
  io.feedLine(w);
  c.loop();
  const char* b = io.next();
  CHECK(b && strcmp(b, "{\"t\":\"bye\",\"reason\":\"auth\"}") == 0, "%s", b);
  CHECK(c.state() == TW_CONNECTING && c.wantsReconnect(), "impostor refused");
}
#endif

static void test_json_and_base64() {
  const char* s = "{ \"a\" : \"x\\\"y\" , \"b\":{\"c\":[1,{\"d\":2}]},\"t\":\"tel\",\"n\":-1.5e2 }";
  uint16_t vs, ve;
  CHECK(tw_json_find(s, (uint16_t)strlen(s), "t", &vs, &ve) && ve - vs == 5, "find t");
  CHECK(tw_json_find(s, (uint16_t)strlen(s), "n", &vs, &ve) && strncmp(s + vs, "-1.5e2", 6) == 0, "find n");
  CHECK(!tw_json_find(s, (uint16_t)strlen(s), "d", &vs, &ve), "nested keys are not top-level");
  const char* aj = "{\"n\":-1.5e2,\"i\":7,\"b\":false,\"s\":\"a\\nb\"}";
  TwinletArgs args(aj, (uint16_t)strlen(aj));
  CHECK(args.getNumber("n") == -150.0, "number");
  CHECK(args.getInt("i") == 7 && !args.getBool("b", true) && args.has("s") && !args.has("zz"), "args");
  uint8_t k[40];
  CHECK(tw_b64url_decode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", 43, k, sizeof(k)) == 32 && memcmp(k, VEC_KEY, 32) == 0,
        "base64url");
  CHECK(tw_b64url_decode("AAEC!", 5, k, sizeof(k)) == -1, "bad base64");
}

static void test_limits() {
  TwinletCore c;
  int ok = 0;
  static const char* keys[] = {"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q"};
  for (int i = 0; i < 17; i++) ok += c.metric(keys[i], "", TW_NUMBER);
  CHECK(ok == TW_MAX_METRICS, "metric limit %d", ok);
  ok = 0;
  for (int i = 0; i < 9; i++) ok += c.command(keys[i], "", onLed);
  CHECK(ok == TW_MAX_COMMANDS, "command limit %d", ok);
}

int main(int argc, char** argv) {
  if (argc > 1) g_transcript = fopen(argv[1], "w");
  test_json_and_base64();
  test_serial_session();
  test_pending_then_key();
#if TW_WITH_AUTH
  test_auth();
#endif
  test_limits();
  if (g_transcript) fclose(g_transcript);
  printf("%s: %d checks, %d failed (TW_LINE_MAX=%d, metrics=%d, commands=%d, auth=%d, sizeof(TwinletCore)=%u)\n",
         g_fail ? "FAIL" : "ok", g_checks, g_fail, TW_LINE_MAX, TW_MAX_METRICS, TW_MAX_COMMANDS, TW_WITH_AUTH,
         (unsigned)sizeof(TwinletCore));
  return g_fail ? 1 : 0;
}
