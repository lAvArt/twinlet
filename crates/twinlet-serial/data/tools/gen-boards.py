#!/usr/bin/env python3
# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Regenerate crates/twinlet-serial/data/boards.json (the board catalogue) and its .sha256.

The catalogue is data, not code: the runtime embeds the committed file and can later replace it with a newer,
checksum-verified copy fetched from the project repository (`twinlet forge catalog update`). This script is
only a maintainer's convenience for producing that file.

Sources:
  * every board of the Espressif Arduino core, read from its `boards.txt` (pass the path, or let the script find
    the newest one under ~/.arduino15/packages/esp32/hardware/esp32/*/boards.txt);
  * the hand-written tables below for adapters, chips, ROM banners, platforms, and the boards of cores that are
    not installed on the machine that generated the file (AVR, megaAVR, SAMD, Renesas, mbed, ESP8266, RP2040).
    USB ids in those tables come from the cores' published boards.txt files; only ids that identify one board are
    listed per board, everything else is left to the adapter rows (several candidates, the user picks).

Usage: python3 gen-boards.py [path/to/esp32/boards.txt] [--revision N]
"""

import glob
import hashlib
import json
import os
import re
import sys
from collections import OrderedDict

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "boards.json")

REVISION = 2026120101
UPDATED = "2026-12-01"

PLATFORMS = [
    # id, name, index_url (None = in arduino-cli's default index), approximate first download in MB
    ("esp32:esp32", "ESP32 boards (Espressif)", None, 350),
    ("esp8266:esp8266", "ESP8266 boards", "https://arduino.esp8266.com/stable/package_esp8266com_index.json", 300),
    ("arduino:avr", "Arduino AVR boards (Uno, Nano, Mega, Leonardo)", None, 150),
    ("arduino:megaavr", "Arduino megaAVR boards (Nano Every, Uno WiFi Rev2)", None, 150),
    ("arduino:samd", "Arduino SAMD boards (MKR, Zero, Nano 33 IoT)", None, 250),
    ("arduino:renesas_uno", "Arduino UNO R4 boards", None, 200),
    ("arduino:mbed_rp2040", "Arduino Nano RP2040 Connect (mbed)", None, 250),
    ("arduino:mbed_nano", "Arduino Nano 33 BLE / RP2040 Connect (mbed)", None, 250),
    ("arduino:esp32", "Arduino Nano ESP32", None, 350),
    ("rp2040:rp2040", "Raspberry Pi Pico / RP2040 / RP2350 boards",
     "https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json", 300),
]

CHIPS = [
    # id, plain name, default FQBN used when only the chip is known
    ("esp32", "ESP32", "esp32:esp32:esp32"),
    ("esp32s2", "ESP32-S2", "esp32:esp32:esp32s2"),
    ("esp32s3", "ESP32-S3", "esp32:esp32:esp32s3"),
    ("esp32c2", "ESP32-C2 (ESP8684)", "esp32:esp32:esp32c2"),
    ("esp32c3", "ESP32-C3", "esp32:esp32:esp32c3"),
    ("esp32c5", "ESP32-C5", "esp32:esp32:esp32c5"),
    ("esp32c6", "ESP32-C6", "esp32:esp32:esp32c6"),
    ("esp32c61", "ESP32-C61", "esp32:esp32:esp32c61"),
    ("esp32h2", "ESP32-H2", "esp32:esp32:esp32h2"),
    ("esp32p4", "ESP32-P4", "esp32:esp32:esp32p4"),
    ("esp8266", "ESP8266", "esp8266:esp8266:generic"),
    ("esp8285", "ESP8285", "esp8266:esp8266:esp8285"),
    ("atmega328p", "ATmega328P", "arduino:avr:uno"),
    ("atmega2560", "ATmega2560", "arduino:avr:mega"),
    ("atmega32u4", "ATmega32U4", "arduino:avr:leonardo"),
    ("atmega4809", "ATmega4809", "arduino:megaavr:nona4809"),
    ("samd21", "SAMD21", "arduino:samd:arduino_zero_native"),
    ("ra4m1", "Renesas RA4M1", "arduino:renesas_uno:minima"),
    ("rp2040", "RP2040", "rp2040:rp2040:rpipico"),
    ("rp2350", "RP2350", "rp2040:rp2040:rpipico2"),
    ("nrf52840", "nRF52840", "arduino:mbed_nano:nano33ble"),
]

# Start-up lines printed by a chip's ROM. Matching is "the line contains this text"; the longest match wins
# (so "ESP-ROM:esp32c61" beats "ESP-ROM:esp32c6").
ROM_BANNERS = [
    ("ESP-ROM:esp32s3", "esp32s3"),
    ("ESP-ROM:esp32s2", "esp32s2"),
    ("ESP-ROM:esp32c3", "esp32c3"),
    ("ESP-ROM:esp32c2", "esp32c2"),
    ("ESP-ROM:esp8684", "esp32c2"),
    ("ESP-ROM:esp32c5", "esp32c5"),
    ("ESP-ROM:esp32c6", "esp32c6"),
    ("ESP-ROM:esp32c61", "esp32c61"),
    ("ESP-ROM:esp32h2", "esp32h2"),
    ("ESP-ROM:esp32p4", "esp32p4"),
    ("ets Jul 29 2019", "esp32"),
    ("ets Jun  8 2016", "esp32"),
    ("ets Jan  8 2013", "esp8266"),
]

USB_SERIAL_JTAG = [
    "esp32:esp32:esp32s3", "esp32:esp32:esp32c3", "esp32:esp32:esp32c6", "esp32:esp32:esp32h2",
    "esp32:esp32:esp32c5", "esp32:esp32:esp32p4", "esp32:esp32:esp32c61",
]

ADAPTERS = [
    # The first rows mirror contracts/project.json serial.chips (names, drivers, nodes, ids, native_usb,
    # candidates); later rows extend it. `generic` = these ids are shared by many boards, so per-board matches
    # on them are ignored and the adapter's candidates are used instead.
    dict(id="ch340", name="CH340/CH341", driver="ch341", node="ttyUSB",
         ids=["1a86:7523", "1a86:5523", "1a86:7522"], native_usb=False, generic=True,
         board_guess="ESP32, ESP8266 or Arduino Nano-style board", candidates=[]),
    dict(id="ch9102", name="CH9102/CH343", driver="cdc_acm", node="ttyACM",
         ids=["1a86:55d4", "1a86:55d3"], native_usb=False, generic=True,
         board_guess="ESP32 dev board", candidates=[]),
    dict(id="cp210x", name="CP210x", driver="cp210x", node="ttyUSB",
         ids=["10c4:ea60", "10c4:ea70"], native_usb=False, generic=True,
         board_guess="ESP32 or ESP8266 dev board", candidates=[]),
    dict(id="ftdi", name="FTDI", driver="ftdi_sio", node="ttyUSB",
         ids=["0403:6001", "0403:6010", "0403:6014", "0403:6015"], native_usb=False, generic=True,
         board_guess="Board on an FTDI USB adapter (Arduino Pro Mini, older boards)", candidates=[]),
    dict(id="pl2303", name="PL2303", driver="pl2303", node="ttyUSB",
         ids=["067b:2303", "067b:23a3"], native_usb=False, generic=True,
         board_guess="Board on a PL2303 USB adapter", candidates=[]),
    dict(id="espressif-usb-serial-jtag", name="Espressif built-in USB (USB-Serial/JTAG: ESP32-S3/C3/C6/H2)",
         driver="cdc_acm", node="ttyACM", ids=["303a:1001"], native_usb=True, generic=True,
         board_guess="ESP32-S3/C3/C6 (built-in USB)", candidates=USB_SERIAL_JTAG),
    dict(id="espressif-native-usb", name="Espressif native USB (ESP32-S2/S3 TinyUSB or ROM download mode)",
         driver="cdc_acm", node="ttyACM", ids=["303a:0002", "303a:1002", "303a:4001"], native_usb=True,
         generic=True, board_guess="ESP32-S2/S3 (native USB)",
         candidates=["esp32:esp32:esp32s3", "esp32:esp32:esp32s2"]),
    dict(id="arduino-native-usb", name="Arduino native USB", driver="cdc_acm", node="ttyACM",
         ids=["2341:*", "2a03:*", "1b4f:*"], native_usb=False, generic=False,
         board_guess="Arduino board", candidates=[]),
    dict(id="raspberry-pi-pico", name="Raspberry Pi Pico", driver="cdc_acm", node="ttyACM",
         ids=["2e8a:*"], native_usb=False, generic=False, board_guess="Raspberry Pi Pico / RP2040 / RP2350 board",
         candidates=["rp2040:rp2040:rpipico", "rp2040:rp2040:rpipicow", "rp2040:rp2040:rpipico2",
                     "rp2040:rp2040:rpipico2w"]),
    # Extensions beyond the contract table.
    dict(id="ch340-extra", name="CH340/CH341", driver="ch341", node="ttyUSB",
         ids=["1a86:e523"], native_usb=False, generic=True,
         board_guess="ESP32, ESP8266 or Arduino Nano-style board", candidates=[]),
    dict(id="ch9102-extra", name="CH9102/CH343", driver="cdc_acm", node="ttyACM",
         ids=["1a86:55d5", "1a86:55d8"], native_usb=False, generic=True,
         board_guess="ESP32 dev board", candidates=[]),
    dict(id="cp210x-extra", name="CP210x", driver="cp210x", node="ttyUSB",
         ids=["10c4:ea71", "10c4:ea63", "10c4:ea7a", "10c4:ea7b"], native_usb=False, generic=True,
         board_guess="ESP32 or ESP8266 dev board", candidates=[]),
    dict(id="ftdi-extra", name="FTDI", driver="ftdi_sio", node="ttyUSB",
         ids=["0403:6011", "0403:6017", "0403:6048"], native_usb=False, generic=True,
         board_guess="Board on an FTDI USB adapter", candidates=[]),
    dict(id="espressif-other", name="Espressif native USB", driver="cdc_acm", node="ttyACM",
         ids=["303a:*"], native_usb=True, generic=False, board_guess="ESP32-S2/S3 board (native USB)",
         candidates=["esp32:esp32:esp32s3", "esp32:esp32:esp32s2"]),
    dict(id="adafruit", name="Adafruit native USB", driver="cdc_acm", node="ttyACM",
         ids=["239a:*"], native_usb=True, generic=False, board_guess="Adafruit board (native USB)", candidates=[]),
    dict(id="seeed", name="Seeed native USB", driver="cdc_acm", node="ttyACM",
         ids=["2886:*"], native_usb=True, generic=False, board_guess="Seeed Studio board (native USB)",
         candidates=[]),
    dict(id="atmel-edbg", name="Atmel/Microchip EDBG", driver="cdc_acm", node="ttyACM",
         ids=["03eb:2157", "03eb:2145"], native_usb=False, generic=False,
         board_guess="Arduino board with a debug chip", candidates=[]),
]

FAMILIES = [
    # Pseudo boards arduino-cli reports when it only knows the family.
    ("esp32:esp32:esp32_family", USB_SERIAL_JTAG),
]

# fqbn, name, chip, usb ids that identify exactly this board, native_usb
HAND_BOARDS = [
    ("arduino:avr:uno", "Arduino Uno", "atmega328p", ["2341:0043", "2341:0001", "2a03:0043", "2341:0243"], False),
    ("arduino:avr:nano", "Arduino Nano", "atmega328p", [], False),
    ("arduino:avr:mega", "Arduino Mega or Mega 2560", "atmega2560",
     ["2341:0010", "2341:0042", "2a03:0010", "2a03:0042", "2341:0210", "2341:0242"], False),
    ("arduino:avr:megaADK", "Arduino Mega ADK", "atmega2560", ["2341:003f", "2341:0044", "2a03:003f", "2a03:0044"], False),
    ("arduino:avr:leonardo", "Arduino Leonardo", "atmega32u4", ["2341:0036", "2341:8036", "2a03:0036", "2a03:8036"], True),
    ("arduino:avr:leonardoeth", "Arduino Leonardo ETH", "atmega32u4", ["2a03:0040", "2a03:8040"], True),
    ("arduino:avr:micro", "Arduino Micro", "atmega32u4", ["2341:0037", "2341:8037", "2a03:0037", "2a03:8037"], True),
    ("arduino:avr:esplora", "Arduino Esplora", "atmega32u4", ["2341:003c", "2341:803c"], True),
    ("arduino:avr:yun", "Arduino Yún", "atmega32u4", ["2341:0041", "2341:8041"], True),
    ("arduino:avr:yunmini", "Arduino Yún Mini", "atmega32u4", ["2a03:0050", "2a03:8050"], True),
    ("arduino:avr:LilyPadUSB", "LilyPad Arduino USB", "atmega32u4", ["1b4f:9207", "1b4f:9208"], True),
    ("arduino:avr:circuitplay32u4cat", "Adafruit Circuit Playground", "atmega32u4", ["239a:8011"], True),
    ("arduino:avr:unomini", "Arduino Uno Mini", "atmega328p", ["2341:0062"], False),
    ("arduino:avr:mini", "Arduino Mini", "atmega328p", [], False),
    ("arduino:avr:pro", "Arduino Pro or Pro Mini", "atmega328p", [], False),
    ("arduino:avr:ethernet", "Arduino Ethernet", "atmega328p", [], False),
    ("arduino:avr:fio", "Arduino Fio", "atmega328p", [], False),
    ("arduino:avr:bt", "Arduino BT", "atmega328p", [], False),
    ("arduino:avr:lilypad", "LilyPad Arduino", "atmega328p", [], False),
    ("arduino:avr:atmegang", "Arduino NG or older", "atmega328p", [], False),
    ("arduino:megaavr:nona4809", "Arduino Nano Every", "atmega4809", ["2341:0058"], False),
    ("arduino:megaavr:uno2018", "Arduino Uno WiFi Rev2", "atmega4809", ["03eb:2145"], False),
    ("arduino:samd:arduino_zero_native", "Arduino Zero (Native USB Port)", "samd21",
     ["2341:804d", "2341:004d", "2341:824d", "2341:024d"], True),
    ("arduino:samd:arduino_zero_edbg", "Arduino Zero (Programming Port)", "samd21", ["03eb:2157"], False),
    ("arduino:samd:mkr1000", "Arduino MKR1000", "samd21", ["2341:804e", "2341:004e", "2341:824e", "2341:024e"], True),
    ("arduino:samd:mkrzero", "Arduino MKRZERO", "samd21", ["2341:804f", "2341:004f"], True),
    ("arduino:samd:mkrwifi1010", "Arduino MKR WiFi 1010", "samd21", ["2341:8054", "2341:0054"], True),
    ("arduino:samd:nano_33_iot", "Arduino NANO 33 IoT", "samd21", ["2341:8057", "2341:0057"], True),
    ("arduino:samd:mkrfox1200", "Arduino MKR FOX 1200", "samd21", ["2341:8050", "2341:0050"], True),
    ("arduino:samd:mkrwan1300", "Arduino MKR WAN 1300", "samd21", ["2341:8053", "2341:0053"], True),
    ("arduino:samd:mkrwan1310", "Arduino MKR WAN 1310", "samd21", ["2341:8059", "2341:0059"], True),
    ("arduino:samd:mkrgsm1400", "Arduino MKR GSM 1400", "samd21", ["2341:8052", "2341:0052"], True),
    ("arduino:samd:mkrnb1500", "Arduino MKR NB 1500", "samd21", ["2341:8055", "2341:0055"], True),
    ("arduino:samd:mkrvidor4000", "Arduino MKR Vidor 4000", "samd21", ["2341:8056", "2341:0056"], True),
    ("arduino:renesas_uno:minima", "Arduino UNO R4 Minima", "ra4m1", ["2341:0069", "2341:0369"], True),
    ("arduino:renesas_uno:unor4wifi", "Arduino UNO R4 WiFi", "ra4m1", ["2341:1002", "2341:006d"], False),
    ("arduino:mbed_rp2040:nanorp2040connect", "Arduino Nano RP2040 Connect", "rp2040", ["2341:005e", "2341:805e"], True),
    ("arduino:mbed_nano:nano33ble", "Arduino Nano 33 BLE", "nrf52840", ["2341:805a", "2341:005a", "2341:035a"], True),
    ("arduino:esp32:nano_nora", "Arduino Nano ESP32", "esp32s3", ["2341:0070", "2341:0071"], True),
    ("esp8266:esp8266:generic", "Generic ESP8266 Module", "esp8266", [], False),
    ("esp8266:esp8266:esp8285", "Generic ESP8285 Module", "esp8285", [], False),
    ("esp8266:esp8266:nodemcu", "NodeMCU 0.9 (ESP-12 Module)", "esp8266", [], False),
    ("esp8266:esp8266:nodemcuv2", "NodeMCU 1.0 (ESP-12E Module)", "esp8266", [], False),
    ("esp8266:esp8266:d1_mini", "LOLIN(WEMOS) D1 R2 & mini", "esp8266", [], False),
    ("esp8266:esp8266:d1_mini_pro", "LOLIN(WEMOS) D1 mini Pro", "esp8266", [], False),
    ("esp8266:esp8266:d1_mini_lite", "LOLIN(WEMOS) D1 mini Lite", "esp8285", [], False),
    ("esp8266:esp8266:d1", "WEMOS D1 R1", "esp8266", [], False),
    ("esp8266:esp8266:huzzah", "Adafruit Feather HUZZAH ESP8266", "esp8266", [], False),
    ("esp8266:esp8266:thing", "SparkFun ESP8266 Thing", "esp8266", [], False),
    ("esp8266:esp8266:thingdev", "SparkFun ESP8266 Thing Dev", "esp8266", [], False),
    ("esp8266:esp8266:wiolink", "Seeed Wio Link", "esp8266", [], False),
    ("esp8266:esp8266:espduino", "ESPDuino (ESP-13 Module)", "esp8266", [], False),
    ("esp8266:esp8266:esp210", "SweetPea ESP-210", "esp8266", [], False),
    ("esp8266:esp8266:wifi_kit_8", "WiFi Kit 8", "esp8266", [], False),
    ("rp2040:rp2040:rpipico", "Raspberry Pi Pico", "rp2040", [], False),
    ("rp2040:rp2040:rpipicow", "Raspberry Pi Pico W", "rp2040", [], False),
    ("rp2040:rp2040:rpipico2", "Raspberry Pi Pico 2", "rp2350", [], False),
    ("rp2040:rp2040:rpipico2w", "Raspberry Pi Pico 2W", "rp2350", [], False),
    ("rp2040:rp2040:adafruit_feather", "Adafruit Feather RP2040", "rp2040", [], False),
    ("rp2040:rp2040:adafruit_qtpy", "Adafruit QT Py RP2040", "rp2040", [], False),
    ("rp2040:rp2040:seeed_xiao_rp2040", "Seeed XIAO RP2040", "rp2040", [], False),
    ("rp2040:rp2040:waveshare_rp2040_zero", "Waveshare RP2040 Zero", "rp2040", [], False),
    ("rp2040:rp2040:sparkfun_promicrorp2040", "SparkFun ProMicro RP2040", "rp2040", [], False),
    ("rp2040:rp2040:generic", "Generic RP2040", "rp2040", [], False),
    ("rp2040:rp2040:generic_rp2350", "Generic RP2350", "rp2350", [], False),
]


def find_esp32_boards_txt():
    paths = glob.glob(os.path.expanduser("~/.arduino15/packages/esp32/hardware/esp32/*/boards.txt"))

    def key(p):
        v = p.split("/")[-2]
        return [int(x) if x.isdigit() else x for x in re.split(r"[.-]", v)]

    return sorted(paths, key=key)[-1] if paths else None


def parse_boards_txt(path):
    props = OrderedDict()
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            board, _, rest = k.partition(".")
            props.setdefault(board, {})[rest] = v
    out = []
    for board, p in props.items():
        if "name" not in p or board == "menu":
            continue
        ids = []
        for i in range(16):
            vid, pid = p.get(f"vid.{i}"), p.get(f"pid.{i}")
            if vid and pid:
                ident = f"{int(vid, 16):04x}:{int(pid, 16):04x}"
                if ident not in ids:
                    ids.append(ident)
        out.append(dict(board=board, name=p["name"], chip=p.get("build.mcu"), hidden=p.get("hide") == "true", usb=ids))
    return out


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    revision = REVISION
    if "--revision" in sys.argv:
        revision = int(sys.argv[sys.argv.index("--revision") + 1])
    esp = args[0] if args else find_esp32_boards_txt()
    if not esp:
        sys.exit("No esp32 boards.txt found; pass its path.")
    family_fqbns = {f for f, _ in FAMILIES}
    boards = []
    seen = set()
    generic_ids = {i for a in ADAPTERS if a["generic"] for i in a["ids"]}
    for b in parse_boards_txt(esp):
        fqbn = f"esp32:esp32:{b['board']}"
        # Hidden boards (e.g. ESP32-C2 in core 3.x) are still real targets; only family pseudo boards are skipped.
        if fqbn in family_fqbns:
            continue
        usb = [i for i in b["usb"] if i not in generic_ids]
        boards.append(OrderedDict(fqbn=fqbn, name=b["name"], chip=b["chip"], usb=usb,
                                  native_usb=b["chip"] in ("esp32s2", "esp32s3") and bool(usb)))
        seen.add(fqbn)
    for fqbn, name, chip, usb, native in HAND_BOARDS:
        if fqbn not in seen:
            boards.append(OrderedDict(fqbn=fqbn, name=name, chip=chip, usb=usb, native_usb=native))
            seen.add(fqbn)

    cat = OrderedDict()
    cat["format"] = 1
    cat["revision"] = revision
    cat["updated"] = UPDATED
    cat["about"] = ("Twinlet board catalogue: USB adapters, chips, ROM start-up banners and boards. Data only; "
                    "a newer copy can be fetched and checksum-verified with `twinlet forge catalog update`, and "
                    "entries can be added in boards.local.json in Twinlet's config folder.")
    cat["platforms"] = [OrderedDict(id=i, name=n, index_url=u, download_mb=mb) for i, n, u, mb in PLATFORMS]
    cat["chips"] = [OrderedDict(id=i, name=n, default_fqbn=f) for i, n, f in CHIPS]
    cat["rom_banners"] = [OrderedDict(match=m, chip=c) for m, c in ROM_BANNERS]
    cat["adapters"] = [OrderedDict((k, a[k]) for k in ("id", "name", "driver", "node", "ids", "native_usb", "generic",
                                                         "board_guess", "candidates")) for a in ADAPTERS]
    cat["families"] = [OrderedDict(fqbn=f, candidates=c) for f, c in FAMILIES]
    cat["boards"] = boards

    # One entry per line: readable diffs when the catalogue is updated.
    lines = ["{"]
    keys = list(cat.keys())
    for n, k in enumerate(keys):
        v = cat[k]
        comma = "," if n < len(keys) - 1 else ""
        if isinstance(v, list):
            lines.append(f'  "{k}": [')
            for m, item in enumerate(v):
                c = "," if m < len(v) - 1 else ""
                lines.append("    " + json.dumps(item, ensure_ascii=False) + c)
            lines.append("  ]" + comma)
        else:
            lines.append(f'  "{k}": {json.dumps(v, ensure_ascii=False)}{comma}')
    lines.append("}")
    text = "\n".join(lines) + "\n"
    json.loads(text)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text)
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    with open(OUT + ".sha256", "w", encoding="utf-8") as f:
        f.write(f"{digest}  boards.json\n")
    print(f"{len(boards)} boards, {len(ADAPTERS)} adapters, revision {revision}, sha256 {digest}")


if __name__ == "__main__":
    main()
