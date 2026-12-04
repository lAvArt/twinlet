# 02 · Device protocol (TLP v1)

Machine-readable: `contracts/protocol/tlp.schema.json`, example sessions and an authentication test vector under
`contracts/protocol/examples/`. Where prose and schema differ, the schema wins.

## Decision

**TLP, the Twinlet Line Protocol: one JSON object per line over any byte stream.** Three transports carry the same
lines: **USB serial (the primary path in v1: no network setup at all)**, TCP on the LAN, and the stdin/stdout of
an `ssh` session. A board that does not speak TLP can still become a device through the serial **bridge** (below).

| Considered | Verdict |
| --- | --- |
| **JSON lines over a stream** | **Chosen.** A beginner can speak it with `nc` and read it in a serial monitor. One connection is naturally bidirectional. An Arduino Uno with no network can take part over USB. No broker to install (none is installed on the target machine). The whole spec fits on a page, so an agent can write a client in any language without a library |
| MQTT | Rejected for v1. Needs a broker (embed one or install `mosquitto`), topic design, QoS and retained-message semantics, and a client library on every board. It is the right answer at fleet scale, which is a non-goal. An MQTT bridge can be added later without touching devices |
| WebSocket + JSON | Rejected. Adds a framing layer and a library on the device for no gain on a LAN |
| CoAP / CBOR / protobuf | Rejected. Smaller on the wire, opaque to a learner |
| HTTP polling | Rejected. Commands down would need polling or a second channel |

## Framing

- UTF-8, one JSON object per line, terminated by `\n` (a preceding `\r` is tolerated). No newlines inside a message.
- Every message has a string field `t` (type). **Receivers ignore unknown fields and unknown types.** That is the
  whole forward-compatibility rule.
- Line length: a device may send up to 65,536 bytes; the host never sends more than the device's `hello.max_line`
  (default 1024, minimum 128).
- A line that is not valid JSON or fails the schema is dropped and logged. Three bad lines within 60 s close the
  connection with `bye{reason:"protocol"}`.
- More than 20 lines per second from one device are dropped with a single warning per minute.

## Messages

| `t` | Direction | Purpose | Key fields |
| --- | --- | --- | --- |
| `challenge` | host → device | First line on every connection | `v`, `nonce`, `host?` (the daemon sends the machine's host name; optional for devices to read, and absent in `session-pairing.jsonl`) |
| `hello` | device → host | Identity, firmware, capabilities, proof | `v`, `uid`, `id?`, `fw{name,ver,build?}`, `board?`, `metrics[]`, `cmds[]`, `mac?`, `cn?`, `max_line?` |
| `welcome` | host → device | Accepted (or pending); time and interval | `id`, `time`, `interval_ms`, `state`, `mac?`, `key?` |
| `tel` | device → host | Telemetry | `m{key: number\|bool\|short string}`, `ts?` |
| `cmd` | host → device | Do something | `id`, `name`, `args?`, `ttl_ms?` |
| `ack` | device → host | Exactly one answer per `cmd`/`cfg` | `id`, `ok`, `result?`, `err?` |
| `cfg` | host → device | Change runtime settings | `id`, `interval_ms?` |
| `log` | device → host | A log line | `lvl`, `msg` |
| `ping` / `pong` | either | Liveness | |
| `bye` | either | Last line before closing | `reason`, `back_in_s?` |

A complete session (`contracts/protocol/examples/session-basic.jsonl`, shortened):

```
H {"t":"challenge","v":1,"nonce":"000102…0e0f"}
D {"t":"hello","v":1,"uid":"esp32-a1b2c3","id":"desk-sensor","fw":{"name":"blink-report","ver":"0.1.0"},
   "mac":"eeb954…6386","cn":"101112…1e1f","metrics":[{"k":"temp","u":"C","kind":"number"},{"k":"led","kind":"boolean"}],
   "cmds":[{"n":"led","args":{"on":"bool"}}]}
H {"t":"welcome","v":1,"id":"desk-sensor","time":1796140800000,"interval_ms":5000,"state":"approved","mac":"59c078…e554"}
D {"t":"tel","ts":1796140805000,"m":{"temp":21.4,"led":false}}
H {"t":"cmd","id":"c_0001","name":"led","args":{"on":true}}
D {"t":"ack","id":"c_0001","ok":true,"result":{"led":true}}
```

### Rules that make it behave

- **Order.** Host sends `challenge` immediately. Device must answer with `hello` within 5 s. Nothing else is
  accepted before `welcome`.
- **Time.** Devices rarely know the time. `welcome.time` gives it; a device that sends `ts` computes it as
  `welcome.time + elapsed`. Without `ts` the host stamps arrival. Buffered samples sent after a reconnect therefore
  keep their real times.
- **Interval.** The host owns the telemetry interval (`welcome.interval_ms`, later `cfg`). Minimum 100 ms.
- **Capabilities.** `hello.metrics` and `hello.cmds` are what the registry shows and what `command_send` validates
  against. A `tel` key that was not declared is still stored and added to the device's metric list.
- **Commands.** `cmd.id` is unique per host run. The device answers with one `ack` when the command has *finished*,
  not when it was received. A device that cannot start a command within `ttl_ms` answers `ok:false`. The host gives up
  after the caller's timeout and reports `COMMAND_TIMEOUT`, stating that the command may or may not have run.
  Commands are never queued for offline devices: `DEVICE_OFFLINE` at once.
- **Liveness.** If the host has heard nothing for `heartbeat_s` (15) it sends `ping`; no line within 5 s closes the
  link. A device that hears nothing for 45 s reconnects. Status is `online` exactly while an approved session is open
  and a line arrived within `offline_after_s` (45).
- **One session per device.** A new session for the same id replaces the old one (`bye{reason:"replaced"}`).
- **Reconnect.** Devices back off 1, 2, 4, … 30 s with jitter.
- **Firmware version.** Whatever `hello.fw` says is the registry's firmware version; a change raises a
  `firmware_changed` event. `fw.build` is the source hash Twinlet baked in at flash time, which is how
  `sketch_flash` knows the new firmware is the one now running.

## Transports

| Transport | Opened by | Trust | Notes |
| --- | --- | --- | --- |
| **Serial** | The host's port broker, when a port is opened in the serial monitor or a registered serial device's adapter is plugged in | Trusted: the cable is the proof | See "Serial transport" below |
| **TCP** | Device connects to host port 4810 | Loopback: trusted when `link.allow_loopback_unauthenticated` (default on). LAN: pairing key required | LAN listening is **off by default** (`link.lan = false`, bound to 127.0.0.1); turning it on is an approved action. |
| **SSH** | Host runs `ssh -T -o BatchMode=yes -o ServerAliveInterval=15 <target> <command>` | Trusted: SSH authenticated both ends | Remote stdout/stdin carry TLP; stderr becomes link log lines. Uses the user's SSH config, keys and agent (`ProxyJump` works). Twinlet never asks for or stores a password. A Linux device may equally connect over TCP like any other; SSH mode is for devices that should not open or reach a port. |

## Serial transport

One broker inside the daemon owns every serial port (`01-architecture.md` § Serial). On a port it has open:

- **Settings.** 8N1, baud from `serial.open` or the device record (default 115200). Opening never resets the board
  unless `reset` is asked for (HUPCL is cleared, the speed is never `B0`).
- **DTR/RTS after opening** (`crates/twinlet-serial/src/modem.rs`, data and tests). Espressif's own USB (vendor
  `303a`: USB-Serial/JTAG and TinyUSB CDC) rests at DTR and RTS both asserted: that is what the kernel's open sets
  in one request, and in Espressif's reset logic `(0,1)` holds the chip in reset and `(1,0)` arms the boot-loader
  strap. Twinlet sets `(1,1)` itself, in one `TIOCMSET`, only when the lines are anywhere else. Every other adapter
  (CH340, CP210x, FTDI, the AVR boards) is left exactly as the kernel opened it. Per device:
  `[serial.devices.<id>] lines = "keep" | "assert" | "release"` in `config.toml` (`auto` = this default). A reset
  that is asked for uses the adapter's own sequence (Espressif USB: esptool's hard reset, RTS pulse with DTR down).
- **Automatic opening.** At daemon start and on every hot-plug scan the broker opens, without a reset, a port whose
  USB identity matches a registered serial device (same vid, pid and serial number; or the same `/dev/serial/by-id`
  name; or, when the record has only vid:pid, those ids on the same node), or an adapter with a remembered board
  choice (`serial.set_board`). Unknown ports are never opened (auto-adopt applies only to ports already open). A
  port a person closed (`serial.close`) stays closed, across re-plugs and restarts, until they open it again. A busy
  port or one Linux refuses is tried six times with doubling gaps (2 s to 32 s), then left until it is plugged in
  again, access is granted or a person opens it. Off for everything: `[serial] auto_open = false`; per device:
  `[serial.devices.<id>] auto_open = false` (requests `10-requests-SERIAL.md` S2, S3).
- **Handshake.** After opening (and after any reset or re-enumeration) the broker sends `challenge` three times
  within 3 s, then every 10 s for the first minute, then every 30 s, and stops asking after 5 minutes while still
  reading everything. Anything the board prints after a quiet spell starts a new run (a board whose reset button
  was pressed answers at once). A `hello` ends it. Boards print boot-loader noise first; anything that is not a JSON
  object line is simply monitor text.
- **Link state.** While a port carries (or waits for) a protocol session the broker writes an info line into the
  ring on every change: `link connecting: ...`, `link printing: ...` (bytes arrive, no hello), `link silent: no
  answer from the board (N challenges sent; last byte X s ago | nothing received since the port opened) ...` after
  10 s without a byte, and `link online: the board answered as <id>` on the hello, at once. Re-enumeration starts at
  connecting again, never a stale silent. Clients take the newest marker as the port's state (`studio/lib/
  connection.js`, `lib/model.js`); `system_status.attention` names silent boards and ports that could not be opened
  automatically. A contract field for this is request S1.
- **Line routing.** A line that starts with `{` and validates as TLP goes to the protocol session. Every line, TLP
  or not, also goes to the serial monitor ring, so the monitor is a faithful view of the wire. Non-TLP lines from a
  port that carries a device are additionally stored as that device's log (`source: device`), so plain
  `Serial.println` debugging shows up everywhere.
- **Auto-adopt.** With `serial.auto_adopt` (default on) a `hello` from an unknown `uid` on a serial port registers
  the device at once: id from `hello.id` or a slug of the uid, `transport {type: serial, port, baud, usb}`,
  approved, no pairing key needed. `hello.mac` is ignored on serial.
- **Identity.** The device record stores the adapter's USB identity. When the same adapter appears under another
  `/dev` name, the broker reopens it and the session resumes.
- **Native-USB boards.** On boards whose USB port is the chip itself the port disappears on reset and upload. The
  session is suspended (not ended) for up to 10 s while the broker waits for the same USB serial number, then the
  handshake starts again; the device shows offline only if it does not return.
- **Flashing.** The broker releases the port to the uploader and reopens it afterwards; the session ends with a
  local `bye{reason:"update"}` and resumes on the next `hello`.
- **Limits.** Lines longer than 4,096 bytes on serial are split for the monitor and ignored by the protocol.

### Bridge: a board that only prints becomes a device

`serial.adopt` with a `Bridge` (`contracts/data-model/defs.schema.json#/$defs/Bridge`) makes the broker a
translator: it parses each received text line and **emits TLP on the board's behalf** to the daemon's link layer,
so registry, telemetry, contexts and rules need no special case.

| `format` | A line like | Becomes |
| --- | --- | --- |
| `json` | `{"temp":21.4,"hum":40}` | `tel{m:{temp:21.4,hum:40}}` |
| `kv` | `temp=21.4 hum=40` · `Temp: 21.4, Hum: 40 %` | keys lower-cased and slugged; trailing units dropped |
| `csv` | `21.4,40,1` with `columns: ["temp","hum","door"]` | one metric per column; `_` skips |
| `auto` | any of the above | first format that parses three consecutive lines is kept |

Synthesised `hello`: `uid` = `usb-<vid>-<pid>[-<serial>]`, `fw` = `{name:"serial-bridge", ver:"0"}`, metrics as
first seen (more are added as they appear). Lines that do not parse, or match `ignore`, are log lines. Numbers
parse as numbers, `true/false/on/off` as booleans, anything else as a short string.

Commands: each bridge command has a text template (`"LED {on}"`); the broker writes it with a newline and answers
`ack{ok:true, result:{unconfirmed:true}}`, because a printing board cannot acknowledge. The guide tells agents to
verify with `serial_read` or `telemetry_wait`.

## Discovery (mDNS)

- When `link.lan` is on, the host advertises `_twinlet._tcp` on port 4810 with TXT `v=1` and `host=<hostname>`
  (pure-Rust `mdns-sd`, coexisting with the running Avahi daemon; fallback: `avahi-publish-service` as a child
  process if the socket cannot be shared).
- A device looks up `_twinlet._tcp`. If its config names a host it only accepts that `host=` value; otherwise it
  takes the first answer. A fixed IP in the config skips discovery.
- The host browses `_arduino._tcp` to list boards that accept over-the-air upload (`device_discover`).
- No discovery data leaves the local link.

## Authentication on the LAN: pairing key, no cloud

Each device has a 32-byte random **pairing key**, created by the host and stored in
`~/.local/share/twinlet/secrets.json` (mode 0600).

**Path 1, provisioned (normal).** `device_add` creates the key. `sketch_flash` bakes it into the generated
`twinlet_config.h` in the build cache. The key never travels over the network.

**Path 2, approve on first contact.** A device with no key sends `hello` without `mac`. On the LAN it becomes
`pending`: it gets `welcome{state:"pending"}`, its latest values are held in memory only, nothing is stored, no
command is ever sent to it, and at most 8 pending devices exist at once. When a person approves it
(`device_approve`, a guarded action), the host sends a second `welcome{state:"approved", key}` and the device
stores the key (ESP32 `Preferences`, ESP8266/AVR EEPROM, a file on Linux). This one message carries the key in
clear on the LAN; path 1 does not.

**Proof on every connection** (test vector: `contracts/protocol/examples/auth-vector.json`):

```
device → host   hello.mac   = hex(HMAC-SHA256(key, challenge.nonce + ":" + hello.uid))
host   → device welcome.mac = hex(HMAC-SHA256(key, hello.cn + ":" + challenge.nonce + ":host"))   (when hello.cn was sent)
```

A paired device verifies `welcome.mac` and disconnects if it is wrong, so a stranger answering mDNS cannot command it.

| Situation on LAN TCP | Host does |
| --- | --- |
| Known device, correct `mac` | `welcome{approved}` |
| Known device, wrong or missing `mac` | `bye{reason:"auth"}`, `AUTH_FAILED` event, 5 s penalty for that peer address |
| Unknown `uid`, no `mac` | `welcome{pending}` |
| More than 8 pending, or 10 failed attempts per minute per address | Close without answer |

### Threat model, stated plainly

In scope: a home, classroom or lab LAN with curious but not hostile neighbours. v1 guarantees that an unapproved
device cannot inject stored data or receive commands, that a device cannot be impersonated without its key, and
that a paired device will not obey an impostor host.

Not guaranteed: confidentiality (traffic is clear text), protection against an attacker who can modify packets in an
established session, or anything on an untrusted network. The README says so. TLS (`tlps`, a v2 transport) is the
planned fix; SSH transport is the answer today for a link that crosses a network you do not trust.

## Firmware-side library for Arduino (`firmware/arduino/Twinlet/`)

Goals: one include, no other library to install, non-blocking, works on an Uno over USB and on an ESP32 over Wi-Fi
with the same sketch body.

```cpp
#include <Twinlet.h>
#include "twinlet_config.h"      // generated at build time: host, port, device id, pairing key, Wi-Fi. Never commit.

float readTemp();

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Twinlet.begin();                         // network boards: Wi-Fi, discovery, pairing. USB-only boards: Serial.

  Twinlet.metric("temp", "C");             // declare what you report (number by default)
  Twinlet.metric("led", TW_BOOL);

  Twinlet.command("led", "on:bool", [](TwinletArgs &args, TwinletReply &reply) {
    digitalWrite(LED_BUILTIN, args.getBool("on"));
    reply.set("led", args.getBool("on"));  // becomes ack.result; reply.fail("why") sends ok:false
  });
}

void loop() {
  Twinlet.loop();                          // never blocks: reconnect, heartbeat, incoming commands, OTA
  if (Twinlet.due()) {                     // true once per interval the host asked for
    Twinlet.set("temp", readTemp());
    Twinlet.set("led", (bool)digitalRead(LED_BUILTIN));
    Twinlet.send();
  }
}
```

| API | Meaning |
| --- | --- |
| `Twinlet.begin()` / `begin(Stream&)` / `begin(Client&)` | Start with generated config; or over any `Stream` (serial); or over a caller-supplied network `Client` (Ethernet shields) |
| `metric(key, unit = "", kind = TW_NUMBER)` | Declare a metric (max 16; 6 on AVR) |
| `command(name, "arg:type,…", handler)` | Declare a command (max 8; 4 on AVR); types `bool`, `int`, `number`, `string` |
| `set(key, value)`, `send()` | Stage values, send one `tel` |
| `due()` | Interval timer owned by the host (`welcome`/`cfg`) |
| `log(level, msg)`, `logf(level, fmt, …)` | Send a `log` line |
| `connected()`, `state()` | `TW_OFFLINE`, `TW_CONNECTING`, `TW_PENDING`, `TW_ONLINE` |
| `onState(fn)` | Callback, e.g. to blink while pending |
| `firmware(name, version)` | Override what `hello.fw` reports (default: sketch name and `0.1.0`) |

Implementation constraints for the implementer:

- **No dependency on ArduinoJson or any other library.** A small writer and a flat-object reader are enough for TLP.
- Static buffers only; no `String` in the library. RAM budget on ATmega328P: under 600 bytes including a 192-byte
  line buffer (`max_line` 192 is announced in `hello`).
- HMAC-SHA256 from the core where it exists (mbedTLS on ESP32, BearSSL on ESP8266); a compact built-in SHA-256
  elsewhere, compiled only when a network transport is used.
- ESP32/ESP8266: `ArduinoOTA` is enabled inside `Twinlet.loop()` with a password derived from the pairing key
  (`hex(HMAC(key, "ota"))`, first 16 characters), which is what makes `sketch_flash` over the air work without a
  cable. The device sends `bye{reason:"update"}` first.
- Board support tiers: **A** ESP32 family (tested with real builds: core is installed); **B** ESP8266, AVR (Uno,
  Nano, Mega: serial transport), compile-tested in CI once the cores are installed; **C** everything else via
  `begin(Stream&)` / `begin(Client&)`, best effort.

## Device library for Linux boards (`firmware/python/twinlet_device.py`)

One file, standard library only, Python ≥ 3.9 (Raspberry Pi OS). Same protocol, same vector.

```python
from twinlet_device import Device

dev = Device()                       # reads ~/.twinlet/config.json written at deploy; `--stdio` switches to SSH mode
dev.metric("cpu_temp", unit="C")

@dev.command("led", on=bool)
def led(on):
    set_gpio(17, on)
    return {"led": on}               # raise dev.Reject("why") to answer ok:false

@dev.every()                         # at the host's interval
def report():
    return {"cpu_temp": read_cpu_temp()}

dev.run()
```

Deploying to a Linux device (`sketch_flash` with an SSH target) copies the script, the library and `config.json`
to `~/.twinlet/` and installs a `systemd --user` unit `twinlet-device.service`; in SSH transport mode no unit is
installed, the host starts the script itself.

## Simulator

`twinlet sim` is a TLP client like any other: it opens a TCP socket to `127.0.0.1:4810`, answers the challenge,
sends `hello`, `tel`, `ack`. The daemon cannot tell it from hardware except by the registry flag `simulated`, which
exists so that simulated devices can skip approvals. It has three modes:

| Mode | Use |
| --- | --- |
| `twinlet sim run SPEC.json [--host H:P | --serial PTY] [--key K]` | A virtual device from a `SimSpec` (`contracts/data-model/defs.schema.json#/$defs/SimSpec`): scriptable signal generators, state changed by commands, fault injection |
| `twinlet sim conformance --host H:P` | Runs the protocol test-suite against a host (the daemon's acceptance test) |
| `twinlet sim host --listen H:P | --serial PTY [--key K] [--script FILE]` | A mock host that speaks the host side and checks a device's lines (acceptance test for the firmware libraries, and usable with a real board on the bench) |

The simulator does not execute firmware. To try a sketch's *logic* without a board, write the behaviour as a
`SimSpec`; to try the real code, flash it.
