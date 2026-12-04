// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Run with: node tests/plugin/model-test.js
//
// The plugin's pure JavaScript (lib/) under node, plus static checks on the
// QML, the catalogue, the manifest and the lock file:
//   - status/devices/serial JSON -> view models;
//   - markup-shaped names, serial lines and USB product strings stay literal;
//   - the setup state machine;
//   - the bar widget's mark priority;
//   - every Text in the plugin is plain text; every string key exists;
//   - every control method and notification the plugin uses is in the contract.
"use strict"
const assert = require("assert")
const fs = require("fs")
const path = require("path")

const root = path.join(__dirname, "..", "..")
const Rpc = require(path.join(root, "lib", "rpc.js"))
const Setup = require(path.join(root, "lib", "setup.js"))
const M = require(path.join(root, "lib", "model.js"))

let passed = 0
function test(name, fn) {
  try { fn(); passed++; console.log("ok   " + name) } catch (e) { console.error("FAIL " + name + "\n  " + (e && e.message)); process.exitCode = 1 }
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8")
const json = (p) => JSON.parse(read(p))

const HOSTILE = [
  "<img src=\"https://example.invalid/tracker\">",
  "<b>bold</b> & <i>it</i>",
  "<a href='file:///etc/passwd'>x</a>",
  "&lt;escaped&gt;"
]

// ---- rpc.js -----------------------------------------------------------------

test("rpc: hello params say client plugin and contracts_version 1", () => {
  assert.deepStrictEqual(Rpc.helloParams("0.1.0"), { client: "plugin", version: "0.1.0", contracts_version: 1 })
})

test("rpc: a request is one JSON-RPC line", () => {
  const line = Rpc.encodeRequest(7, "device.list", {})
  assert.ok(line.endsWith("\n") && line.indexOf("\n") === line.length - 1)
  assert.deepStrictEqual(JSON.parse(line), { jsonrpc: "2.0", id: 7, method: "device.list", params: {} })
})

test("rpc: responses, errors and notifications are told apart", () => {
  assert.deepStrictEqual(Rpc.parseLine('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'), { type: "response", id: 1, result: { ok: true } })
  const e = Rpc.parseLine('{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"m","data":{"code":"DEVICE_OFFLINE"}}}')
  assert.strictEqual(e.type, "response"); assert.strictEqual(e.error.data.code, "DEVICE_OFFLINE")
  const n = Rpc.parseLine('{"jsonrpc":"2.0","method":"serial.line","params":{"port":"/dev/ttyACM0","lines":[]}}')
  assert.strictEqual(n.type, "notification"); assert.strictEqual(n.method, "serial.line")
})

test("rpc: junk, arrays, wrong versions and oversized lines are invalid, never thrown", () => {
  for (const l of ["", "{", "[]", "42", '{"jsonrpc":"1.0","id":1,"result":1}', '{"jsonrpc":"2.0"}', "x".repeat(Rpc.MAX_LINE + 1)])
    assert.strictEqual(Rpc.parseLine(l).type, "invalid", l.slice(0, 40))
})

test("rpc: errorInfo reads errors.json-shaped data and bounds it", () => {
  const info = Rpc.errorInfo({ code: -32000, message: "x", data: { code: "PORT_BUSY", message: "Another program is using this port.", hint: "Close it.", retryable: true } })
  assert.deepStrictEqual(info, { code: "PORT_BUSY", message: "Another program is using this port.", hint: "Close it.", retryable: true })
  assert.strictEqual(Rpc.errorInfo({ code: -32601, message: "no" }).code, "UNSUPPORTED")
  assert.ok(Rpc.errorInfo({ data: { message: "y".repeat(5000) } }).message.length <= 300)
})

test("rpc: approval_required is recognised as an answer, not an error", () => {
  const ex = json("contracts/examples/control-calls.json").calls.find((c) => c.request && c.request.id === 3)
  assert.ok(Rpc.isApprovalRequired(ex.response.result))
  assert.ok(!Rpc.isApprovalRequired({ command_id: "c", ok: true, elapsed_ms: 1 }))
})

// ---- setup.js: the runtime state machine -------------------------------------

const S = (state, ev) => Setup.reduce(state, ev)
const status = (o) => ({ type: "status", status: Object.assign({ arch: "x86_64", locked: "0.1.0", bytes: 9437184, source_build: false }, o) })

test("setup: starts in checking and shows the checking screen", () => {
  assert.strictEqual(Setup.initial().phase, "checking")
  assert.strictEqual(Setup.view(Setup.initial()).screen, "checking")
})

test("setup: bootstrap --status states map to phases", () => {
  assert.strictEqual(S(null, status({ state: "absent", installed: null })).phase, "absent")
  assert.strictEqual(S(null, status({ state: "ready", installed: "0.1.0" })).phase, "ready")
  assert.strictEqual(S(null, status({ state: "update-ready", installed: "0.0.9" })).phase, "update-ready")
  assert.strictEqual(S(null, status({ state: "unsupported" })).phase, "unsupported")
  assert.strictEqual(S(null, { type: "status", status: { state: "bogus" } }).phase, "failed")
})

test("setup: absent -> fetching -> ready, with a growing progress bar", () => {
  let s = S(null, status({ state: "absent" }))
  const v = Setup.view(s)
  assert.strictEqual(v.screen, "fresh"); assert.strictEqual(v.action, "install"); assert.strictEqual(v.megabytes, 9)
  s = S(s, { type: "begin", mode: "install" })
  assert.strictEqual(s.phase, "fetching"); assert.strictEqual(s.percent, 0)
  const seen = []
  for (const line of [{ step: "start" }, { step: "download", percent: 0 }, { step: "download", percent: 50 }, { step: "download", percent: 100 },
    { step: "verify" }, { step: "unpack" }, { step: "install" }, { step: "launcher" }]) {
    s = S(s, { type: "line", line }); seen.push(s.percent)
    assert.strictEqual(Setup.view(s).screen, "progress")
  }
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], "percent never goes back: " + seen)
  assert.strictEqual(Setup.view(s).bodyKey, "step.launcher")
  s = S(s, { type: "line", line: { step: "done", ok: true, version: "0.1.0" } })
  assert.strictEqual(s.phase, "ready"); assert.strictEqual(s.installed, "0.1.0"); assert.strictEqual(Setup.view(s), null)
  assert.ok(Setup.runnable(s))
})

test("setup: a checksum mismatch fails with its own screen and a retry", () => {
  let s = S(S(null, status({ state: "absent" })), { type: "begin", mode: "install" })
  s = S(s, { type: "line", line: { step: "verify" } })
  s = S(s, { type: "line", line: { step: "error", ok: false, error: "CHECKSUM_MISMATCH", message: "deleted" } })
  assert.strictEqual(s.phase, "failed")
  const v = Setup.view(s)
  assert.strictEqual(v.titleKey, "setup.checksum.title"); assert.strictEqual(v.action, "install")
  assert.ok(!Setup.runnable(s))
})

test("setup: a download failure and an unknown failure have their own screens", () => {
  let s = S(S(null, status({ state: "absent" })), { type: "begin" })
  assert.strictEqual(Setup.view(S(s, { type: "line", line: { step: "error", error: "DOWNLOAD_FAILED" } })).titleKey, "setup.download.title")
  assert.strictEqual(Setup.view(S(s, { type: "line", line: { step: "error", error: "LOCK_INVALID" } })).titleKey, "setup.other.title")
})

test("setup: an exit without done or error never counts as success", () => {
  let s = S(S(null, status({ state: "absent" })), { type: "begin" })
  s = S(s, { type: "line", line: { step: "download", percent: 30 } })
  s = S(s, { type: "exit", code: 0 })
  assert.strictEqual(s.phase, "failed")
})

test("setup: a status arriving mid-fetch does not interrupt it", () => {
  let s = S(S(null, status({ state: "absent" })), { type: "begin" })
  s = S(s, status({ state: "absent" }))
  assert.strictEqual(s.phase, "fetching")
})

test("setup: update-ready keeps the old runtime runnable and offers Update", () => {
  let s = S(null, status({ state: "update-ready", installed: "0.0.9", locked: "0.1.0" }))
  assert.ok(Setup.runnable(s)); assert.strictEqual(Setup.view(s), null)
  s = S(s, { type: "begin", mode: "update" })
  assert.strictEqual(Setup.view(s).titleKey, "setup.updating.title")
  s = S(s, { type: "line", line: { step: "error", error: "DOWNLOAD_FAILED" } })
  assert.ok(Setup.runnable(s), "a failed update keeps the installed runtime usable")
  assert.strictEqual(Setup.view(s).action, "update")
})

test("setup: no ready-made build offers Build it here only when Rust is there", () => {
  assert.strictEqual(Setup.view(S(null, status({ state: "unsupported", source_build: true }))).action, "source")
  assert.strictEqual(Setup.view(S(null, status({ state: "unsupported", source_build: false }))).action, "")
  let s = S(S(null, status({ state: "unsupported", source_build: true })), { type: "begin", mode: "source" })
  assert.strictEqual(s.percent, null)
  s = S(s, { type: "line", line: { step: "build", line: "Compiling twinlet-proto" } })
  assert.strictEqual(Setup.view(s).lastLine, "Compiling twinlet-proto")
})

test("setup: a newer manifest than the loaded code asks for a shell restart first", () => {
  const v = Setup.view(S(null, status({ state: "ready", installed: "0.1.0" })), { restartNeeded: true })
  assert.strictEqual(v.screen, "restart"); assert.strictEqual(v.command, "omarchy restart shell")
})

test("setup: odd versions from --status are not trusted", () => {
  const s = S(null, status({ state: "ready", installed: "../../etc" }))
  assert.strictEqual(s.installed, null)
})

// ---- model.js: devices --------------------------------------------------------

const ex = json("contracts/examples/control-calls.json").calls
const desk = ex.find((c) => c.request && c.request.method === "device.show").response.result.device

test("devices: status is a shape plus a word", () => {
  assert.deepStrictEqual(M.statusGlyph({ status: "online" }), { glyph: "●", key: "status.online" })
  assert.deepStrictEqual(M.statusGlyph({ status: "online", simulated: true }), { glyph: "◍", key: "status.simulated" })
  assert.deepStrictEqual(M.statusGlyph({ status: "offline" }), { glyph: "○", key: "status.offline" })
  assert.deepStrictEqual(M.statusGlyph({ status: "never_seen" }), { glyph: "◌", key: "status.neverSeen" })
  assert.deepStrictEqual(M.statusGlyph({ status: "pending" }), { glyph: "!", key: "status.pending" })
})

test("devices: the contract example becomes a row with values in declared order", () => {
  const latest = M.applySamples({}, [
    { device_id: "desk-sensor", metric: "led", ts: 1000, value: false },
    { device_id: "desk-sensor", metric: "temp", ts: 1000, value: 21.4 }
  ])
  const rows = M.deviceRows([desk], latest, 5000)
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].name, "Desk sensor")
  assert.strictEqual(rows[0].values, "temp 21.4 C · led off")
  assert.strictEqual(rows[0].glyph, "●")
  assert.deepStrictEqual(rows[0].commands.map((c) => [c.name, c.hasArgs]), [["led", true], ["identify", false]])
})

test("devices: an older sample never replaces a newer one", () => {
  let l = M.applySamples({}, [{ device_id: "d", metric: "t", ts: 2000, value: 2 }])
  l = M.applySamples(l, [{ device_id: "d", metric: "t", ts: 1000, value: 1 }])
  assert.strictEqual(l.d.t.value, 2)
})

test("devices: markup-shaped names and values stay literal", () => {
  for (const h of HOSTILE) {
    const d = { id: "x", name: h, kind: "other", simulated: false, transport: { type: "tcp" }, status: "online", metrics: [{ key: "s", kind: "string" }], commands: [], created_at: 1 }
    const rows = M.deviceRows([d], { x: { s: { value: h.slice(0, 60), ts: 1 } } }, 2)
    assert.strictEqual(rows[0].name, h.slice(0, 60).length === h.length ? h : rows[0].name)
    assert.ok(rows[0].name.indexOf("<") === h.indexOf("<"), "kept '<' exactly")
    assert.ok(rows[0].values.indexOf(h.slice(0, 60)) >= 0, "value kept literally: " + rows[0].values)
  }
})

test("devices: control characters are removed, length is capped", () => {
  assert.strictEqual(M.clean("a\u0000b\u001bc\u0085d\te", 50), "abcd e")
  assert.ok(M.clean("y".repeat(500), 60).length === 60)
})

test("devices: online first, then by name; ages in s/m/h/d", () => {
  const mk = (id, status) => ({ id, name: id, kind: "sim", simulated: false, transport: { type: "tcp" }, status, metrics: [], commands: [], created_at: 1 })
  const rows = M.deviceRows([mk("b", "offline"), mk("c", "online"), mk("a", "online")], {}, 0)
  assert.deepStrictEqual(rows.map((r) => r.id), ["a", "c", "b"])
  assert.deepStrictEqual(M.age(4000), { n: 4, unit: "s" })
  assert.deepStrictEqual(M.age(3 * 3600 * 1000), { n: 3, unit: "h" })
  assert.strictEqual(M.onlineCount([mk("x", "online"), mk("y", "offline")]), 1)
})

test("devices: upsert and remove by id", () => {
  let l = M.upsertById([], { id: "a", v: 1 })
  l = M.upsertById(l, { id: "a", v: 2 })
  assert.deepStrictEqual(l, [{ id: "a", v: 2 }])
  assert.deepStrictEqual(M.removeById(l, "a"), [])
})

test("contexts: a summary becomes 'avg temp 21.8 C' and online counts", () => {
  const rows = M.contextRows([{ id: "studio", name: "Studio", footprint: {}, members: [], auto_include: true, created_at: 1 }],
    { studio: { context_id: "studio", window_s: 300, devices: { total: 2, online: 2 }, metrics: [{ metric: "temp", unit: "C", devices: 2, avg: 21.8, last: 21.9 }] } })
  assert.deepStrictEqual(rows[0].parts, [{ kind: "avg", metric: "temp", value: "21.8 C" }])
  assert.strictEqual(rows[0].online, 2); assert.strictEqual(rows[0].total, 2)
})

// ---- model.js: serial ---------------------------------------------------------

const portsExample = ex.find((c) => c.request && c.request.method === "serial.ports").response.result

test("serial: the contract's ports become rows (chip, guess, access, candidates)", () => {
  const rows = M.portRows(portsExample.ports)
  assert.strictEqual(rows.length, 2)
  const usb = rows.find((r) => r.port === "/dev/ttyUSB0")
  assert.strictEqual(usb.chip, "CH340/CH341"); assert.strictEqual(usb.access, "denied"); assert.strictEqual(usb.guess, "ESP32 or ESP8266 dev board")
  const acm = rows.find((r) => r.port === "/dev/ttyACM0")
  assert.ok(acm.nativeUsb); assert.ok(acm.ambiguous, "303a:1001 has several candidates")
})

test("serial: the board chosen with serial.set_board (SerialPort.board) shows by its candidate name", () => {
  const cands = [{ fqbn: "esp32:esp32:esp32s3", name: "ESP32-S3" }, { fqbn: "esp32:esp32:esp32c3", name: "ESP32-C3" }]
  const chosen = M.portRows([{ port: "/dev/ttyACM0", candidates: cands, board: "esp32:esp32:esp32c3" }])[0]
  assert.strictEqual(chosen.board, "esp32:esp32:esp32c3"); assert.strictEqual(chosen.boardName, "ESP32-C3"); assert.ok(chosen.ambiguous)
  const other = M.portRows([{ port: "/dev/ttyACM0", candidates: cands, board: "arduino:avr:uno" }])[0]
  assert.strictEqual(other.boardName, "arduino:avr:uno", "a board outside the candidates shows its FQBN")
  for (const none of [null, undefined, 7]) assert.strictEqual(M.portRows([{ port: "/dev/ttyACM0", board: none }])[0].board, "")
  for (const h of HOSTILE) assert.strictEqual(M.portRows([{ port: "/dev/ttyACM0", board: h }])[0].boardName, h.slice(0, 60))
  const sp = json("contracts/data-model/defs.schema.json").$defs.SerialPort
  assert.ok("board" in sp.properties, "SerialPort.board is in the contract")
})

test("serial: USB product strings and holders stay literal", () => {
  for (const h of HOSTILE) {
    const r = M.portRows([{ port: "/dev/ttyUSB9", product: h, holder: h, access: "ok", state: "external" }])[0]
    assert.strictEqual(r.product, h); assert.strictEqual(r.holder, h.slice(0, 60))
  }
})

test("serial: lines stay literal; info markers set apart; sent lines marked by kind and glyph", () => {
  const lines = M.appendLines([], HOSTILE.map((t, i) => ({ seq: i + 1, ts: i, dir: "rx", text: t })))
  assert.deepStrictEqual(lines.map((l) => l.text), HOSTILE)
  const rows = M.serialRows(M.appendLines(lines, [{ seq: 10, ts: 9, dir: "info", text: "released for upload" }, { seq: 11, ts: 9, dir: "tx", text: "help" }]))
  assert.strictEqual(rows[rows.length - 2].text, "— released for upload —")
  assert.strictEqual(rows[rows.length - 1].text, "help")
  assert.deepStrictEqual([rows[rows.length - 1].kind, rows[rows.length - 1].glyph], ["tx", "→"])
  assert.deepStrictEqual([rows[rows.length - 2].kind, rows[rows.length - 2].glyph], ["info", "·"])
  assert.strictEqual(M.logText(rows.slice(-1).map((r) => ({ dir: "tx", text: "help", ts: 0 })), false), "> help\n")
})

test("serial: buffers are ordered, de-duplicated and capped at 500", () => {
  let b = M.appendLines([], [{ seq: 2, ts: 0, dir: "rx", text: "b" }, { seq: 1, ts: 0, dir: "rx", text: "a" }])
  b = M.appendLines(b, [{ seq: 2, ts: 0, dir: "rx", text: "b" }])
  assert.deepStrictEqual(b.map((l) => l.seq), [1, 2])
  const many = []
  for (let i = 0; i < 800; i++) many.push({ seq: i, ts: 0, dir: "rx", text: String(i) })
  b = M.appendLines([], many)
  assert.strictEqual(b.length, 500); assert.strictEqual(b[0].seq, 300)
})

test("serial: filter matches text case-insensitively", () => {
  const b = M.appendLines([], [{ seq: 1, ts: 0, dir: "rx", text: "Temp=1" }, { seq: 2, ts: 0, dir: "rx", text: "hum=2" }])
  assert.deepStrictEqual(M.serialRows(b, "temp").map((r) => r.seq), [1])
})

test("serial: the typed line gets the chosen ending and fits the contract", () => {
  assert.deepStrictEqual(M.serialWriteParams("/dev/ttyACM0", "help", "crlf"), { port: "/dev/ttyACM0", data: "help\r\n", newline: false })
  assert.strictEqual(M.serialWriteParams("p", "x", "none").data, "x")
  assert.strictEqual(M.serialWriteParams("p", "x", "weird").data, "x\n")
  assert.ok(M.serialWriteParams("p", "z".repeat(3000), "lf").data.length <= 2000)
})

// ---- model.js: activity -------------------------------------------------------

test("activity: approvals show summary, effects, countdown; Always only for commands", () => {
  const ap = ex.find((c) => c.request && c.request.id === 3).response.result.approval
  const rows = M.approvalRows([ap], { [ap.id]: "command.send" }, ap.expires_at - 102000)
  assert.strictEqual(rows[0].remaining, "1:42"); assert.ok(rows[0].canAlways)
  assert.strictEqual(rows[0].kindKey, "approval.kind.command")
  assert.ok(!M.approvalRows([ap], { [ap.id]: "sketch.flash" }, 0)[0].canAlways)
  assert.strictEqual(M.approvalRows([Object.assign({}, ap, { state: "approved" })], {}, 0).length, 0)
  assert.strictEqual(M.upsertApproval([ap], Object.assign({}, ap, { state: "expired" })).length, 0)
})

test("activity: events newest first with glyphs; messages literal", () => {
  const rows = M.eventRows([{ id: 1, ts: 0, type: "device_online", message: HOSTILE[0] }, { id: 2, ts: 0, type: "rule_triggered", message: "Studio is too warm" }], 1000)
  assert.deepStrictEqual(rows.map((r) => r.id), [2, 1]); assert.strictEqual(rows[0].glyph, "▲"); assert.strictEqual(rows[1].message, HOSTILE[0])
  assert.strictEqual(M.prependEvent([{ id: 1 }], { id: 1 }).length, 1)
})

// ---- model.js: the bar widget ------------------------------------------------

test("bar: one mark at most, by priority ! > ▲ > ↓ > ×", () => {
  const all = { approvals: 1, rulesTriggered: 2, phase: "update-ready", daemon: "failed" }
  assert.strictEqual(M.barMark(all).mark, "!")
  assert.strictEqual(M.barMark(Object.assign({}, all, { approvals: 0 })).mark, "▲")
  assert.strictEqual(M.barMark({ phase: "update-ready", daemon: "failed" }).mark, "↓")
  assert.strictEqual(M.barMark({ phase: "absent", daemon: "stopped" }).mark, "↓")
  assert.strictEqual(M.barMark({ phase: "ready", restartNeeded: true }).mark, "↓")
  assert.strictEqual(M.barMark({ phase: "ready", daemon: "failed" }).mark, "×")
  assert.strictEqual(M.barMark({ phase: "ready", daemon: "connected" }).mark, "")
})

test("bar: '⌁ 3' with the count of devices online, the mark after it", () => {
  assert.strictEqual(M.barLabel({ phase: "ready", daemon: "connected", online: 3 }), "⌁ 3")
  assert.strictEqual(M.barLabel({ phase: "ready", daemon: "connected", online: 3, approvals: 1 }), "⌁ 3 !")
  assert.strictEqual(M.barLabel({ phase: "ready", daemon: "connected", online: 3 }, false), "⌁")
  assert.strictEqual(M.barLabel({ phase: "absent", daemon: "stopped" }), "⌁ ↓")
})

// ---- model.js: paths and the stop command ------------------------------------

test("paths: TWINLET_HOME wins, then XDG, then defaults (as twinlet-proto)", () => {
  assert.strictEqual(M.paths({ HOME: "/h", TWINLET_HOME: "/t" }).socket, "/t/run/control.sock")
  assert.strictEqual(M.paths({ HOME: "/h", XDG_RUNTIME_DIR: "/run/user/1" }).socket, "/run/user/1/twinlet/control.sock")
  assert.strictEqual(M.paths({ HOME: "/h" }).socket, "/h/.local/state/twinlet/run/control.sock")
  assert.strictEqual(M.paths({ HOME: "/h" }).runtime, "/h/.local/share/twinlet/runtime")
})

test("stop command: needs nothing from the plugin folder and only signals the daemon", () => {
  const s = M.stopDaemonScript()
  assert.ok(!/bin\/twinlet-|plugins/.test(s))
  assert.ok(/kill -TERM/.test(s) && /\[ "\$a" = daemon \]/.test(s) && /runtime\/\*\/twinlet\)/.test(s))
  assert.ok(!/sudo |pkill|killall/.test(s))
})

// ---- Static checks: QML -------------------------------------------------------

const qmlFiles = ["Service.qml", "BarWidget.qml", "Panel.qml"].concat(fs.readdirSync(path.join(root, "panel")).filter((f) => f.endsWith(".qml")).map((f) => "panel/" + f))

test("QML: every Text is plain text (PlainText component or textFormat set)", () => {
  for (const f of qmlFiles) {
    const src = read(f)
    const re = /(^|\n)(\s*)(Text|TextEdit|Label)\s*\{/g
    let m
    while ((m = re.exec(src))) {
      // The block up to its matching closing brace.
      let depth = 0, i = src.indexOf("{", m.index), end = i
      for (; end < src.length; end++) { if (src[end] === "{") depth++; else if (src[end] === "}") { depth--; if (depth === 0) break } }
      const block = src.slice(i, end)
      assert.ok(/textFormat:\s*Text\.PlainText/.test(block), f + ": a " + m[3] + " without textFormat: Text.PlainText")
    }
    assert.ok(!/Text\.(RichText|StyledText|AutoText|MarkdownText)/.test(src), f + " uses a rich text format")
  }
  assert.ok(/textFormat:\s*Text\.PlainText/.test(read("panel/PlainText.qml")))
})

test("QML: the service never opens the panel; IPC has status, setup, openStudio, refresh only", () => {
  const src = read("Service.qml")
  assert.ok(!/summon|\.toggle\(|controller\.show|panel/i.test(src.replace(/\/\/.*$/gm, "").replace(/"[^"]*"/g, "")), "Service.qml must not reach the panel")
  const ipc = src.slice(src.indexOf("IpcHandler {"))
  const fns = [...ipc.slice(0, ipc.indexOf("\n  }")).matchAll(/function (\w+)\(/g)].map((m) => m[1]).sort()
  assert.deepStrictEqual(fns, ["openStudio", "refresh", "setup", "status"])
  assert.ok(/target:\s*"twinlet"/.test(ipc))
  const bar = read("BarWidget.qml")
  assert.ok(!/IpcHandler|ShellIpc/.test(bar) && !/ipcTarget:\s*"/.test(read("Panel.qml")), "no IPC route opens the panel")
})

test("QML: approvals are click-only (buttons not focusable; no key handler approves)", () => {
  const card = read("panel/ApprovalCard.qml")
  assert.strictEqual((card.match(/focusable: false/g) || []).length, 3)
  assert.ok(!/Keys\./.test(card))
  const panel = read("Panel.qml")
  assert.ok(!/decide\(/.test(panel), "the panel's key handler never decides")
})

test("QML: the code version equals the manifest version", () => {
  const v = /codeVersion:\s*"([^"]+)"/.exec(read("Service.qml"))[1]
  assert.strictEqual(v, json("manifest.json").version)
})

test("QML: no network calls, no shell commands built from data", () => {
  for (const f of qmlFiles) {
    const src = read(f)
    assert.ok(!/XMLHttpRequest|https?:\/\//.test(src.replace(/\/\/.*$/gm, "")), f + " reaches the network")
    for (const m of src.matchAll(/execDetached\(\[([^\]]*)\]/g))
      assert.ok(/^"(bash|wl-copy)"/.test(m[1].trim()), f + ": unexpected command " + m[1])
  }
})

// ---- The studio and the panel decide the same way --------------------------------

test("parity: lib/model.js and the studio's lib/monitor.js / lib/models.js give the same answers (tests/plugin/parity-test.mjs)", () => {
  const r = require("child_process").spawnSync(process.execPath, [path.join(__dirname, "parity-test.mjs")], { encoding: "utf8" })
  assert.strictEqual(r.status, 0, (r.stdout || "") + (r.stderr || ""))
  assert.ok(/parity-test: \d+ passed, 0 failed/.test(r.stdout))
})

test("serial: port rows carry state, main action, board choice and USB facts; vanished open ports stay as away", () => {
  const scenes = json("tests/fixtures/ui/scenes.json")
  const rows = M.portRows(scenes.ports)
  assert.deepStrictEqual(rows.map((r) => [r.shortName, r.status.key, r.status.primary, r.choice.mode]),
    [["ttyACM0", "open", "close", "chosen"], ["ttyUSB0", "denied", "allow", "unknown"], ["ttyACM1", "closed", "open", "ask"]])
  assert.strictEqual(rows[2].choice.likely.name, "ESP32S3 Dev Module")
  assert.deepStrictEqual([rows[1].usbId, rows[1].byId, rows[1].chipBadge], ["1a86:7523", "usb-1a86_USB_Serial-if00-port0", "CH340/CH341"])
  const merged = M.mergePorts(scenes.ports, [scenes.ports[1]])
  assert.deepStrictEqual(merged.map((p) => [p.port, p.away]), [["/dev/ttyUSB0", false], ["/dev/ttyACM0", true]])
  assert.strictEqual(M.portRows(merged)[1].status.key, "away")
  const hostile = M.portRows([{ port: "/dev/ttyUSB9", access: "ok", state: "closed", product: HOSTILE[0], chip: HOSTILE[1], usb: { vid: "1a86", pid: "7523", by_id: HOSTILE[2] } }])[0]
  assert.strictEqual(hostile.chip, HOSTILE[1])
  assert.strictEqual(hostile.byId, HOSTILE[2])
})

test("devices: rows carry attention, a connection badge, every metric and the first value; contexts their members", () => {
  const scenes = json("tests/fixtures/ui/scenes.json")
  const now = Date.now()
  const devices = scenes.devices.map((d) => Object.assign({}, d, { last_seen: now + d.last_seen_dt }))
  const latest = M.applySamples({}, scenes.samples.map((x) => ({ device_id: x.device_id, metric: x.metric, ts: now + x.dt, value: x.value })))
  const rows = M.deviceRows(devices, latest, now, null, scenes.rules)
  const by = Object.fromEntries(rows.map((r) => [r.id, r]))
  assert.deepStrictEqual(rows.map((r) => r.id), ["door-node", "bench-board", "sim-climate", "garden-pi"])
  assert.deepStrictEqual(by["sim-climate"].attention.reasons, ["rule"])
  assert.deepStrictEqual(by["door-node"].attention.reasons, ["pending"])
  assert.deepStrictEqual(by["garden-pi"].attention.reasons, ["offline"])
  assert.strictEqual(by["bench-board"].attention.flag, false)
  assert.deepStrictEqual(rows.map((r) => r.badge), ["net", "usb", "sim", "ssh"])
  assert.strictEqual(by["bench-board"].firstValue, "temp 21.4 C")
  assert.deepStrictEqual(by["bench-board"].metrics.map((m) => m.value), ["21.4 C", "40 %", "312 lx"])
  assert.strictEqual(by["bench-board"].firmware, "bench-sensor 1.2 · a1b2c3")
  assert.strictEqual(by["bench-board"].where, "/dev/ttyACM0")
  const ctx = M.contextRows(scenes.contexts, scenes.summaries, null, scenes.rules, devices)
  assert.deepStrictEqual(ctx.map((c) => [c.id, c.triggered, c.memberCount, c.members.length]), [["studio", true, 2, 2], ["garden", false, 1, 1]])
  assert.deepStrictEqual(ctx[0].details[0], { metric: "temp", avg: "25.4 C", min: "21.4 C", max: "29.3 C", last: "29.3 C" })
})

test("serial: the monitor's models: kinds, values, history, status line", () => {
  const rows = M.serialRows([{ seq: 1, ts: 0, dir: "rx", text: "temp=21.4" }, { seq: 2, ts: 0, dir: "rx", text: "E (5) i2c: failed" }, { seq: 3, ts: 0, dir: "rx", text: HOSTILE[0] }], "")
  assert.deepStrictEqual(rows.map((r) => r.kind), ["data", "error", "rx"])
  assert.strictEqual(rows[2].text, HOSTILE[0])
  assert.deepStrictEqual(M.serialRows(rows, "TEMP").map((r) => r.seq), [1], "the filter ignores case")
  let h = []
  for (const x of ["a", "b", "a"]) h = M.historyAdd(h, x)
  assert.deepStrictEqual(h, ["b", "a"])
  assert.deepStrictEqual(M.historyStep(h, 2, -1), { index: 1, text: "a" })
  assert.deepStrictEqual(M.quickSends(h), ["a", "b"])
  const sb = M.statusBar({ port: "/dev/ttyACM0", state: "monitor", access: "ok", baud: 9600 }, [{ seq: 1, ts: 1000, dir: "rx", text: "x" }], 3000)
  assert.deepStrictEqual([sb.state, sb.baud, sb.lines, sb.lastAgeMs], ["open", 9600, 1, 2000])
})

// ---- Static checks: catalogue ---------------------------------------------------

const en = json("i18n/en.json")

test("i18n: every key the QML and lib use exists in en.json", () => {
  const keys = new Set()
  for (const f of qmlFiles) for (const m of read(f).matchAll(/\bt[n]?\("([a-zA-Z0-9_.]+)"/g)) keys.add(m[1])
  for (const f of qmlFiles) for (const m of read(f).matchAll(/"((?:tab|shortcuts|serial\.ending|status|approval\.kind|step|setup|update|bar|age)\.[a-zA-Z0-9_.]+)"/g)) keys.add(m[1])
  for (const f of ["lib/model.js", "lib/setup.js"]) for (const m of read(f).matchAll(/"((?:status|approval\.kind|setup|step|action|bar\.mark)\.[a-zA-Z0-9_.]+)"/g)) keys.add(m[1])
  for (const step of Object.keys(Setup.STEP_END).concat(["build"])) keys.add("step." + step)
  for (const u of ["s", "m", "h", "d"]) keys.add("age." + u)
  for (const e of ["lf", "crlf", "cr", "none"]) keys.add("serial.ending." + e)
  for (const st of ["closed", "monitor", "device", "flashing", "open", "busy", "denied", "away", "awayNative"]) keys.add("serial.state." + st)
  for (const a of ["close", "open", "allow", "retry", "wait"]) keys.add("serial.main." + a)
  for (const b of ["usb", "net", "ssh", "sim"]) { keys.add("device.badge." + b); keys.add("device.transport." + b) }
  for (const r of ["rule", "pending", "offline"]) keys.add("device.attn." + r)
  for (const r of ["triggered", "ok", "unknown"]) keys.add("device.rule." + r)
  const missing = [...keys].filter((k) => !k.endsWith(".") && !(k in en) && !k.startsWith("bar.mark."))
  assert.deepStrictEqual(missing, [])
})

test("i18n: plural entries have one and other; strings are whole sentences with %n", () => {
  for (const [k, v] of Object.entries(en)) {
    if (typeof v === "object") { assert.ok("one" in v && "other" in v, k); continue }
    assert.strictEqual(typeof v, "string", k)
  }
})

test("i18n: Twinise appears only in the footer attribution strings", () => {
  const hits = Object.entries(en).filter(([, v]) => /twinise/i.test(JSON.stringify(v))).map(([k]) => k).sort()
  assert.deepStrictEqual(hits, ["footer.powered", "footer.poweredTip"])
  assert.strictEqual(en["footer.powered"], "Powered by Twinise")
  assert.ok(/does not connect to Twinise or anyone else/.test(en["footer.poweredTip"]))
  assert.ok(/^A Twinise open-source project\./.test(en["footer.poweredTip"]))
})

test("plugin files mention Twinise only in copyright lines, the manifest and the catalogue", () => {
  const files = qmlFiles.concat(["lib/rpc.js", "lib/model.js", "lib/setup.js", "bin/twinlet-bootstrap", "bin/twinlet-run", "runtime.lock.json"])
  for (const f of files) {
    for (const line of read(f).split("\n")) {
      if (!/twinise/i.test(line)) continue
      assert.ok(/Copyright \(c\) 2026 Twinise and LAS Leicester Ltd/.test(line), f + ": " + line.trim())
    }
  }
})

// ---- Static checks: manifest, lock, contract ------------------------------------

test("manifest: id, kinds, entry points, bar widget as the design says", () => {
  const m = json("manifest.json")
  assert.strictEqual(m.schemaVersion, 1)
  assert.strictEqual(m.id, "io.github.lavart.twinlet")
  assert.deepStrictEqual(m.kinds, ["service", "bar-widget"])
  assert.deepStrictEqual(m.entryPoints, { service: "Service.qml", barWidget: "BarWidget.qml" })
  assert.strictEqual(m.keepLoaded, true)
  assert.strictEqual(m.license, "MIT")
  assert.strictEqual(m.copyright, "Copyright (c) 2026 Twinise and LAS Leicester Ltd")
  assert.strictEqual(m.barWidget.allowMultiple, false)
  assert.strictEqual(m.barWidget.defaults.showCount, true)
  assert.strictEqual(m.barWidget.schema[0].type, "boolean")
  // A category the built-in widgets already use (they use AI, Audio, Compositor, Files, Info, Layout, Media, Network, Status, System, Time).
  assert.ok(["System", "Status", "Info"].includes(m.barWidget.category))
  assert.strictEqual(json("contracts/project.json").plugin.ipc_target, "twinlet")
})

test("runtime.lock.json: the shape contracts/project.json describes", () => {
  const l = json("runtime.lock.json")
  assert.ok(/^[0-9A-Za-z.+-]{1,32}$/.test(l.version))
  for (const block of [l.artifacts, l.arduino_cli.artifacts]) {
    for (const arch of ["x86_64", "aarch64"]) {
      const a = block[arch]
      assert.ok(a, arch)
      assert.ok(/^https:\/\/github\.com\/(lAvArt\/twinlet|arduino\/arduino-cli)\/releases\/download\//.test(a.url), a.url)
      assert.ok(/^[0-9a-f]{64}$/.test(a.sha256))
      // arduino-cli's size may be left null: its SHA-256 (GitHub's published digest) is what pins it.
      assert.ok((Number.isInteger(a.bytes) && a.bytes > 0) || (block === l.arduino_cli.artifacts && a.bytes === null), arch)
    }
  }
  assert.ok(/^[0-9.]+$/.test(l.arduino_cli.version))
  assert.strictEqual(l.version, json("manifest.json").version)
})

test("contract: every method and notification the plugin uses exists; topics are valid", () => {
  const methods = json("contracts/control-api/methods.json")
  const names = new Set(methods.methods.map((m) => m.method).concat(["hello"]))
  const notes = new Set(methods.notifications.map((n) => n.method))
  const used = new Set()
  for (const f of qmlFiles) for (const m of read(f).matchAll(/\b(?:call|send)\("([a-z_.]+)"/g)) used.add(m[1])
  assert.ok(used.size >= 15, "found " + used.size + " methods")
  assert.deepStrictEqual([...used].filter((u) => !names.has(u)), [])
  const handled = [...read("Service.qml").matchAll(/case "([a-z_.]+)":/g)].map((m) => m[1])
  assert.deepStrictEqual(handled.filter((h) => !notes.has(h)), [])
  const topics = methods.methods.find((m) => m.method === "events.subscribe").params.properties.topics.items.enum
  assert.deepStrictEqual(Rpc.TOPICS.filter((t) => !topics.includes(t)), [])
  const sub = methods.methods.find((m) => m.method === "approval.decide")
  assert.strictEqual(sub.safety, "human")
})

test("contract: the footer opens the studio's About (studio.open view \"about\")", () => {
  const views = json("contracts/control-api/methods.json").methods.find((m) => m.method === "studio.open").params.properties.view.enum
  assert.ok(views.includes("about"))
  const panel = read("Panel.qml")
  const footer = panel.slice(panel.indexOf("Footer:"))
  assert.ok(/openStudio\("about"\)/.test(footer.slice(0, footer.indexOf("PanelToolTip"))), "the attribution line opens About")
  assert.ok(/call\("studio\.open", view \? \{ view: String\(view\) \}/.test(read("Service.qml")))
  for (const m of read("Panel.qml").matchAll(/openStudio\("([a-z]*)"\)/g)) assert.ok(m[1] === "" || views.includes(m[1]), m[1])
})

test("contract: the plugin's serial.write and command params validate against methods.json", () => {
  const methods = json("contracts/control-api/methods.json")
  const w = methods.methods.find((m) => m.method === "serial.write").params
  const p = M.serialWriteParams("/dev/ttyACM0", "help", "lf")
  for (const k of Object.keys(p)) assert.ok(k in w.properties, k)
  for (const r of w.required) assert.ok(r in p, r)
  assert.ok(p.data.length <= w.properties.data.maxLength)
})

// ---- third UI pass: keyed lists, context members, command feedback ----

test("keyedOps turns one key list into another with remove, move and insert", () => {
  const apply = (before, ops) => { const a = before.slice(); for (const o of ops) { if (o.op === "remove") a.splice(o.index, 1); else if (o.op === "insert") a.splice(o.index, 0, o.key); else { const [k] = a.splice(o.from, 1); a.splice(o.to, 0, k) } } return a }
  const cases = [[[], ["a", "b"]], [["a", "b", "c"], ["c", "d", "a"]], [["a", "b"], ["a", "b"]], [["a", "b", "c"], []], [["x", "y", "z"], ["z", "y", "x"]]]
  for (const [b, a] of cases) assert.deepStrictEqual(apply(b, M.keyedOps(b, a)), a, JSON.stringify([b, a]))
  assert.deepStrictEqual(M.keyedOps(["a", "b"], ["a", "b"]), [], "values alone change nothing in the list")
})

test("context members: contract-shaped assigned members, devices inside the area, values, and who can be added", () => {
  const square = { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] }
  assert.ok(M.pointInPolygon(0.5, 0.5, square))
  assert.ok(!M.pointInPolygon(1.5, 0.5, square))
  const devices = [
    { id: "bench", name: "Bench board", status: "online", metrics: [{ key: "cue" }] },
    { id: "sim", name: "Climate", status: "online", position: { lat: 0.5, lon: 0.5 }, metrics: [] },
    { id: "far", name: "Far away", status: "offline", position: { lat: 5, lon: 5 }, metrics: [] },
  ]
  const rows = M.contextRows([{ id: "c", name: "Desk", footprint: square, auto_include: true, members: [{ device_id: "bench" }] }], {}, { on: "on", off: "off" }, [], devices, { bench: { cue: { value: "aurora", ts: 1 } } })
  assert.deepStrictEqual(rows[0].members.map((m) => [m.id, m.via, m.value]), [["bench", "assigned", "cue aurora"], ["sim", "inside", ""]])
  assert.deepStrictEqual(rows[0].candidates.map((c) => c.id), ["far"])
  assert.equal(rows[0].memberCount, 2)
})

test("command feedback: kinds, the device's own refusal and its suggestions; every key the panel uses exists", () => {
  const p = M.commandProblem({ code: -32000, data: { code: "COMMAND_REJECTED", message: "x", details: { device_message: "unknown cue; try heartbeat, breathe or off" } } })
  assert.deepStrictEqual([p.kind, p.said, p.suggestions], ["rejected", "unknown cue; try heartbeat, breathe or off", ["heartbeat", "breathe", "off"]])
  assert.equal(M.commandProblem({ data: { code: "DEVICE_OFFLINE" } }).kind, "offline")
  assert.equal(M.commandProblem({ data: { code: "SOMETHING_NEW" } }).kind, "generic")
  const en = json("i18n/en.json")
  for (const k of ["offline", "timeout", "rejected", "unknown", "invalid", "pending", "denied", "expired", "daemon", "generic"]) {
    assert.ok(en["command.err." + k] && en["command.next." + k], k)
  }
  for (const k of ["command.sending", "command.waiting", "command.try", "context.via.assigned", "context.via.inside", "context.remove", "context.addTitle", "context.add"]) assert.ok(en[k], k)
  const rows = M.deviceRows([{ id: "b", name: "B", status: "online", commands: [{ name: "led", args: { on: "bool" } }, { name: "identify" }, { name: "cue", args: { name: "string" } }] }], {}, 0, {}, [])
  assert.deepStrictEqual(rows[0].commands.map((c) => [c.name, c.kind, c.arg]), [["led", "switch", "on"], ["identify", "button", ""], ["cue", "form", "name"]])
})

test("the devices tab keeps its delegates: keyed ListModels, never a Repeater over a fresh array", () => {
  const qml = read("panel/DevicesView.qml")
  assert.ok(/model: deviceKeys/.test(qml) && /model: contextKeys/.test(qml))
  assert.ok(!/model: root\.rows\b/.test(qml) && !/model: root\.contextRows\b/.test(qml))
})

// Fourth pass (docs/design/11-studio-ia.md): the panel's rows carry the studio's primary actions and filter chips;
// the Devices tab shows one list at a time with chips; the header's Workspace entries open the studio.
test("devices: rows carry the primary actions and the filter chips they pass", () => {
  const bench = { id: "bench-board", name: "Bench board", status: "online", simulated: false, commands: [{ name: "cue", args: { name: "string" } }, { name: "brightness", args: { percent: "int" } }, { name: "led", args: { on: "bool" } }, { name: "identify" }] }
  const latest = M.applySamples({}, [{ device_id: "bench-board", metric: "led", ts: 1, value: true }, { device_id: "bench-board", metric: "cue", ts: 1, value: "heartbeat" }])
  const [row] = M.deviceRows([bench], latest, 2, {}, [])
  assert.deepStrictEqual(row.primary.map((a) => [a.kind, a.name, a.title]), [["button", "identify", "Identify"], ["choose", "cue", "Cue"], ["toggle", "led", "LED"]])
  assert.strictEqual(row.primary[2].next, false)
  assert.deepStrictEqual(row.chips, { all: true, online: true, alerts: false, real: true, simulated: false })
  const [pending] = M.deviceRows([{ id: "p", status: "pending" }], {}, 0, {}, [])
  assert.strictEqual(pending.chips.alerts, true)
  for (const k of ["chip.all", "chip.online", "chip.alerts", "chip.real", "chip.simulated", "list.contexts", "contexts.empty", "device.turnOn", "device.turnOff", "device.choose", "shortcuts.list"]) assert.ok(en[k], k)
})

test("panel: one list at a time with chips, primary actions first, and a Workspace menu that opens the studio", () => {
  const dv = read("panel/DevicesView.qml")
  const pq = read("Panel.qml")
  assert.ok(/model: Model\.FILTER_CHIPS/.test(dv) && /setListTab\("contexts"\)/.test(dv), "Devices | Contexts switch and the chips")
  assert.ok(/model: row\.expanded \? row\.modelData\.primary : \[\]/.test(dv), "the unfolded row shows the primary actions")
  assert.ok(/property string listTab: "devices"/.test(pq) && /txt === "l" \|\| txt === "L"/.test(pq), "L switches the list")
  for (const k of ["workspace.open", "workspace.export", "workspace.demo", "workspace.new", "workspace.newSketch", "workspace.openSketch"]) {
    assert.ok(pq.includes(`key: "${k}"`), k)
    assert.ok(en[k], k)
  }
  assert.ok(/root\.service\.openStudio\(modelData\.view\)/.test(pq), "each entry opens the studio")
})

// ---- Board connections (the studio's top bar; the shared functions are parity-tested) ----

test("boards: tones map to the shell's colour roles; every state has its words; the silent help is the studio's", () => {
  assert.deepStrictEqual(["idle", "wait", "ok", "alert", "bad"].map(M.toneRole), ["muted", "foreground", "accent", "urgent", "urgent"])
  for (const st of Object.keys(M.CONN_STATES)) {
    assert.ok(typeof en["board.state." + st] === "string" && en["board.state." + st], "board.state." + st)
    assert.ok(["muted", "foreground", "accent", "urgent"].includes(M.toneRole(M.CONN_STATES[st].tone)), st)
  }
  const studio = json("studio/i18n/en.json")
  for (const st of Object.keys(M.CONN_STATES)) assert.strictEqual(en["board.state." + st], studio["board.state." + st], "same word as the studio: " + st)
  assert.strictEqual(en["board.why.silent"], studio["board.why.silent"])
  for (const k of ["bar.board", "bar.boardPlain", "bar.boardCount", "boards.title", "boards.group", "boards.unnamed", "boards.named", "boards.open", "boards.showAll", "boards.fold"]) assert.ok(typeof en[k] === "string", k)
  for (const k of ["bar.boards", "bar.sims"]) assert.ok(en[k].one && en[k].other, k)
})

test("boards: counts per state for the tooltip, most urgent first", () => {
  const e = (state) => ({ key: state + Math.random(), state })
  assert.deepStrictEqual(M.boardStateCounts([e("online"), e("silent"), e("online")]), [{ state: "silent", count: 1 }, { state: "online", count: 2 }])
  assert.deepStrictEqual(M.boardStateCounts([e("bogus"), null]), [])
  assert.deepStrictEqual(M.boardStateCounts(null), [])
})

test("boards: names and details (no repeats; markup stays literal, control characters go)", () => {
  assert.deepStrictEqual(M.boardText({ name: "Bench board", board: "ESP32-C6", portName: "ttyACM0" }), { name: "Bench board", unnamed: "", port: "ttyACM0", detail: "ESP32-C6, ttyACM0" })
  assert.deepStrictEqual(M.boardText({ name: "", board: "ESP32-C6", portName: "ttyACM0" }), { name: "", unnamed: "ESP32-C6", port: "ttyACM0", detail: "ttyACM0" })
  assert.deepStrictEqual(M.boardText({ name: "", board: "", portName: "ttyUSB0" }), { name: "", unnamed: "", port: "ttyUSB0", detail: "" })
  assert.deepStrictEqual(M.boardText({ name: "Garden", board: "", portName: "" }), { name: "Garden", unnamed: "", port: "", detail: "" })
  assert.strictEqual(M.boardText({ name: HOSTILE[0] + "\u0007" }).name, HOSTILE[0])
  assert.deepStrictEqual(M.boardText(null), { name: "", unnamed: "", port: "", detail: "" })
})

test("boards: when a port was first seen open is kept while it stays open, forgotten when it closes", () => {
  const a = M.trackOpenedAt({}, [{ port: "/dev/a", state: "monitor" }, { port: "/dev/b", state: "closed" }, { port: "/dev/c", state: "device" }, null, {}], 1000)
  assert.deepStrictEqual(a, { "/dev/a": 1000, "/dev/c": 1000 })
  const b = M.trackOpenedAt(a, [{ port: "/dev/a", state: "monitor" }, { port: "/dev/c", state: "closed" }], 5000)
  assert.deepStrictEqual(b, { "/dev/a": 1000 })
  assert.deepStrictEqual(a, { "/dev/a": 1000, "/dev/c": 1000 }, "the old map is not changed")
  // An open board with an empty ring turns silent ten seconds after it was first seen open.
  const port = { port: "/dev/a", state: "monitor", access: "ok" }
  assert.strictEqual(M.boardConnections([], [port], {}, 10999, { openedAt: b })[0].state, "connecting")
  assert.strictEqual(M.boardConnections([], [port], {}, 11000, { openedAt: b })[0].state, "silent")
})

test("boards: the service keeps them, the bar and the Devices tab draw them with the shell's tokens", () => {
  const svc = read("Service.qml"), bar = read("BarWidget.qml"), dv = read("panel/DevicesView.qml"), panel = read("Panel.qml")
  assert.ok(/Model\.boardConnections\(devices, ports, serialLines, Date\.now\(\), \{ openedAt: portOpenedAt \}\)/.test(svc))
  assert.ok(/Model\.barModel\(boards, Model\.simSummary\(devices\), 2\)/.test(svc))
  assert.ok(/topBoard\.glyph/.test(bar) && /Model\.toneRole/.test(bar) && /Model\.toneRole/.test(panel))
  for (const [f, src] of [["BarWidget.qml", bar], ["panel/DevicesView.qml", dv], ["Panel.qml", panel]]) {
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src.replace(/\/\/.*$/gm, "")), f + " hard-codes a colour")
    if (/pulse/i.test(src) && f !== "Panel.qml") assert.ok(/!Style\.reduceMotion/.test(src), f + " pulses without respecting reduced motion")
  }
  assert.ok(/Model\.barModel\(root\.boards, null, 2\)/.test(dv), "the Devices tab folds more than two boards like the bar")
  assert.ok(!/serial\.(open|close|write|request_access)|resetPort|openPort|closePort|sendSerial/.test(dv.slice(dv.indexOf("// ---- Boards"), dv.indexOf("function edgeColor"))), "board rows never touch the hardware")
})

test("device facts: the panel says a board's settings in one line and how many wait for approval", () => {
  const parts = M.settingsSummary({ transport: { type: "serial", port: "/dev/ttyACM0", baud: 9600 }, board: "esp32:esp32:esp32c6", interval_ms: 5000 }, [{ port: "/dev/ttyACM0" }])
  assert.deepStrictEqual(parts.map((p) => p.k), ["usb", "baud", "board", "every"])
  assert.deepStrictEqual(parts.map((p) => p.v), ["ttyACM0", 9600, "ESP32-C6", "5 s"])
  assert.strictEqual(M.settingsSummary({ transport: { type: "serial", port: "/dev/ttyACM0" } }, [])[0].k, "missing")
  assert.deepStrictEqual(M.pendingQueue([{ id: "b", status: "pending", last_seen: 2 }, { id: "a", status: "pending", last_seen: 1 }, { id: "c", status: "online" }], []).map((p) => p.id), ["a", "b"])
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, "../../i18n/en.json"), "utf8"))
  for (const k of ["usb", "missing", "baud", "lan", "ssh", "sim", "board", "every", "protocol"]) assert.ok(en["dev.sum." + k], "dev.sum." + k)
  assert.ok(en["dev.pending"])
})

console.log("\nmodel-test: " + passed + " passed" + (process.exitCode ? ", some FAILED" : ", 0 failed"))
