// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// View models for the bar widget and the panel: control-API JSON in, small
// plain objects out. Qt-free so tests/plugin/model-test.js runs it under node.
//
// Device names, metric values, serial lines, USB product strings and event
// messages are untrusted text. Nothing here interprets or escapes them: the
// QML draws every one of them with Text.PlainText, so markup-shaped input stays
// literal. This file only bounds their length and removes control characters,
// which no plain-text sink should receive.

var LIMITS = {
  name: 60,
  value: 64,
  values: 160,
  serialLine: 2000,
  serialKeep: 500,
  product: 80,
  message: 200,
  devices: 200,
  ports: 32,
  events: 100,
  approvals: 20,
  contexts: 20
}

// Copied on the "Ask your agent" door; the user pastes it into their agent.
var MCP_COMMAND = "claude mcp add twinlet -- twinlet mcp"
var RESTART_COMMAND = "omarchy restart shell"

// Strips C0/C1 control characters (a tab becomes a space) and caps the length.
// Everything else, including "<", "&" and quotes, is kept exactly.
function clean(value, max) {
  var s = typeof value === "string" ? value : (value === undefined || value === null ? "" : String(value))
  s = s.replace(/\t/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
  var limit = max || 200
  return s.length > limit ? s.slice(0, limit - 1) + "…" : s
}

function isObj(v) { return !!v && typeof v === "object" && !Array.isArray(v) }
function arr(v, max) { return Array.isArray(v) ? (max ? v.slice(0, max) : v) : [] }

// ---- Paths ---------------------------------------------------------------

// Where the daemon's control socket and the runtime live, following
// crates/twinlet-proto's Paths: TWINLET_HOME wins, then XDG, then defaults.
function paths(env) {
  var e = env || {}
  var home = e.HOME || ""
  var th = e.TWINLET_HOME || ""
  var data = th ? th + "/data" : (e.XDG_DATA_HOME || home + "/.local/share") + "/twinlet"
  var state = th ? th + "/state" : (e.XDG_STATE_HOME || home + "/.local/state") + "/twinlet"
  var run = th ? th + "/run" : (e.XDG_RUNTIME_DIR ? e.XDG_RUNTIME_DIR + "/twinlet" : state + "/run")
  return { data: data, state: state, run: run, socket: run + "/control.sock", runtime: data + "/runtime" }
}

// The command that stops the daemon, run inline by Service.qml (on removal the
// plugin folder may already be gone, so no script from it can be used). It
// signals only this user's processes whose executable is a Twinlet runtime
// under the data folder and whose first argument is `daemon`.
function stopDaemonScript() {
  return 'd="${TWINLET_HOME:+$TWINLET_HOME/data}"; d="${d:-${XDG_DATA_HOME:-$HOME/.local/share}/twinlet}"; ' +
    'for p in /proc/[0-9]*; do ' +
    'e=$(readlink "$p/exe" 2>/dev/null) || continue; ' +
    'case "$e" in "$d"/runtime/*/twinlet) ;; *) continue ;; esac; ' +
    'a=$(tr "\\0" "\\n" < "$p/cmdline" 2>/dev/null | sed -n 2p); ' +
    '[ "$a" = daemon ] && kill -TERM "${p#/proc/}" 2>/dev/null; ' +
    'done; exit 0'
}

// ---- Devices -------------------------------------------------------------

// Shape plus a word, never colour alone (05-ux.md).
function statusGlyph(device) {
  var d = isObj(device) ? device : {}
  if (d.status === "pending") return { glyph: "!", key: "status.pending" }
  if (d.status === "online") return d.simulated ? { glyph: "◍", key: "status.simulated" } : { glyph: "●", key: "status.online" }
  if (d.status === "never_seen") return { glyph: "◌", key: "status.neverSeen" }
  return { glyph: "○", key: "status.offline" }
}

function formatNumber(v) {
  if (!isFinite(v)) return String(v)
  var r = Math.round(v * 100) / 100
  return String(r)
}

// One value as text. Booleans become `on`/`off` through `words`, so the QML
// can pass translated words; the defaults keep tests readable.
function formatValue(value, unit, words) {
  var w = words || { on: "on", off: "off" }
  var u = unit ? " " + clean(unit, 12) : ""
  if (typeof value === "boolean") return value ? w.on : w.off
  if (typeof value === "number") return formatNumber(value) + u
  if (typeof value === "string") return clean(value, LIMITS.value) + u
  return ""
}

// latest: { deviceId: { metric: { value, ts } } }
function applySamples(latest, samples) {
  var next = {}
  var src = isObj(latest) ? latest : {}
  for (var id in src) next[id] = src[id]
  var list = arr(samples, 1000)
  for (var i = 0; i < list.length; i++) {
    var s = list[i]
    if (!isObj(s) || typeof s.device_id !== "string" || typeof s.metric !== "string") continue
    var per = {}
    var old = next[s.device_id] || {}
    for (var m in old) per[m] = old[m]
    var prev = per[s.metric]
    if (prev && typeof prev.ts === "number" && typeof s.ts === "number" && prev.ts > s.ts) continue
    per[s.metric] = { value: s.value, ts: typeof s.ts === "number" ? s.ts : 0 }
    next[s.device_id] = per
  }
  return next
}

function valuesText(device, latestForDevice, words) {
  var d = isObj(device) ? device : {}
  var l = isObj(latestForDevice) ? latestForDevice : {}
  var parts = []
  var seen = {}
  var metrics = arr(d.metrics, 16)
  for (var i = 0; i < metrics.length; i++) {
    var m = metrics[i]
    if (!isObj(m) || typeof m.key !== "string") continue
    seen[m.key] = true
    if (!(m.key in l)) continue
    parts.push(clean(m.key, 24) + " " + formatValue(l[m.key].value, m.unit, words))
    if (parts.length >= 4) break
  }
  // Values for metrics the device did not declare still show (a bridge may
  // learn metrics after adoption).
  for (var k in l) {
    if (parts.length >= 4) break
    if (seen[k]) continue
    parts.push(clean(k, 24) + " " + formatValue(l[k].value, "", words))
  }
  return clean(parts.join(" · "), LIMITS.values)
}

// { n, unit } for "4 s" / "3 h ago"; unit is s, m, h or d.
function age(ms) {
  var t = Math.max(0, Math.floor((ms || 0) / 1000))
  if (t < 60) return { n: t, unit: "s" }
  if (t < 3600) return { n: Math.floor(t / 60), unit: "m" }
  if (t < 86400) return { n: Math.floor(t / 3600), unit: "h" }
  return { n: Math.floor(t / 86400), unit: "d" }
}

function newestTs(latestForDevice) {
  var newest = 0
  var l = isObj(latestForDevice) ? latestForDevice : {}
  for (var k in l) if (l[k] && typeof l[k].ts === "number" && l[k].ts > newest) newest = l[k].ts
  return newest
}

function deviceRows(devices, latest, now, words) {
  var list = arr(devices, LIMITS.devices)
  var l = isObj(latest) ? latest : {}
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var d = list[i]
    if (!isObj(d) || typeof d.id !== "string") continue
    var g = statusGlyph(d)
    var lt = l[d.id] || {}
    var last = Math.max(newestTs(lt), typeof d.last_seen === "number" ? d.last_seen : 0)
    var cmds = []
    var dc = arr(d.commands, 12)
    for (var c = 0; c < dc.length; c++) if (isObj(dc[c]) && typeof dc[c].name === "string") cmds.push({ name: clean(dc[c].name, 24), label: clean(dc[c].label || dc[c].name, 40), hasArgs: isObj(dc[c].args) && Object.keys(dc[c].args).length > 0 })
    rows.push({
      id: d.id,
      name: clean(d.name || d.id, LIMITS.name),
      glyph: g.glyph,
      statusKey: g.key,
      status: typeof d.status === "string" ? d.status : "offline",
      simulated: d.simulated === true,
      values: valuesText(d, lt, words),
      lastSeen: last,
      age: last > 0 ? age((now || 0) - last) : null,
      commands: cmds,
      board: typeof d.board === "string" ? clean(d.board, 60) : "",
      transport: isObj(d.transport) && typeof d.transport.type === "string" ? d.transport.type : ""
    })
  }
  // Online first, then by name: the bench is what matters at a glance.
  var rank = { pending: 0, online: 1, offline: 2, never_seen: 3 }
  rows.sort(function(a, b) {
    var ra = rank[a.status] === undefined ? 4 : rank[a.status]
    var rb = rank[b.status] === undefined ? 4 : rank[b.status]
    if (ra !== rb) return ra - rb
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)
  })
  return rows
}

function onlineCount(devices) {
  var n = 0
  var list = arr(devices, LIMITS.devices)
  for (var i = 0; i < list.length; i++) if (isObj(list[i]) && list[i].status === "online") n++
  return n
}

function upsertById(list, item, key) {
  var k = key || "id"
  var out = []
  var found = false
  var src = arr(list)
  for (var i = 0; i < src.length; i++) {
    if (isObj(src[i]) && src[i][k] === item[k]) { out.push(item); found = true }
    else out.push(src[i])
  }
  if (!found) out.push(item)
  return out
}

function removeById(list, id, key) {
  var k = key || "id"
  return arr(list).filter(function(x) { return !(isObj(x) && x[k] === id) })
}

// Context rows: "▣ Studio (context)  avg temp 21.8 C · 2/2 online".
function contextRows(contexts, summaries, words) {
  var list = arr(contexts, LIMITS.contexts)
  var sums = isObj(summaries) ? summaries : {}
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var c = list[i]
    if (!isObj(c) || typeof c.id !== "string") continue
    var s = sums[c.id]
    var parts = []
    var total = 0, online = 0
    if (isObj(s)) {
      if (isObj(s.devices)) { total = s.devices.total || 0; online = s.devices.online || 0 }
      var ms = arr(s.metrics, 3)
      for (var j = 0; j < ms.length && parts.length < 2; j++) {
        var m = ms[j]
        if (!isObj(m) || typeof m.metric !== "string") continue
        if (typeof m.avg === "number") parts.push({ kind: "avg", metric: clean(m.metric, 24), value: formatValue(m.avg, m.unit, words) })
        else if (m.last !== null && m.last !== undefined) parts.push({ kind: "last", metric: clean(m.metric, 24), value: formatValue(m.last, m.unit, words) })
      }
    }
    rows.push({ id: c.id, name: clean(c.name || c.id, LIMITS.name), parts: parts, total: total, online: online, hasSummary: isObj(s) })
  }
  return rows
}

// ---- Serial --------------------------------------------------------------

function portRows(ports) {
  var list = arr(ports, LIMITS.ports)
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var p = list[i]
    if (!isObj(p) || typeof p.port !== "string") continue
    var cands = []
    var pc = arr(p.candidates, 8)
    for (var c = 0; c < pc.length; c++) if (isObj(pc[c]) && typeof pc[c].fqbn === "string") cands.push({ fqbn: clean(pc[c].fqbn, 60), name: clean(pc[c].name || pc[c].fqbn, 40), why: clean(pc[c].why || "", 80) })
    // The board a person chose for this adapter (serial.set_board in the studio
    // or by an agent); shown by its candidate name when it is one of them.
    var board = typeof p.board === "string" ? clean(p.board, 60) : ""
    var boardName = board
    for (var b = 0; b < cands.length; b++) if (cands[b].fqbn === board) boardName = cands[b].name
    rows.push({
      port: clean(p.port, 64),
      chip: clean(p.chip || "", 80),
      product: clean(p.product || "", LIMITS.product),
      guess: clean(p.board_guess || "", 80),
      candidates: cands,
      board: board,
      boardName: boardName,
      identified: cands.length === 1,
      ambiguous: cands.length > 1,
      nativeUsb: p.native_usb === true,
      access: p.access === "denied" ? "denied" : "ok",
      state: ["closed", "monitor", "device", "flashing", "external"].indexOf(p.state) >= 0 ? p.state : "closed",
      holder: clean(p.holder || "", 60),
      baud: typeof p.baud === "number" ? p.baud : null,
      deviceId: typeof p.device_id === "string" ? p.device_id : ""
    })
  }
  return rows
}

// Merges new lines into a port's buffer: ordered by seq, no duplicates, the
// newest `keep` kept (the panel shows 500; the studio shows the full ring).
function appendLines(existing, lines, keep) {
  var cap = keep || LIMITS.serialKeep
  var out = arr(existing).slice()
  var lastSeq = out.length ? out[out.length - 1].seq : -1
  var add = arr(lines, 2000)
  var needSort = false
  for (var i = 0; i < add.length; i++) {
    var l = add[i]
    if (!isObj(l) || typeof l.seq !== "number") continue
    var line = { seq: l.seq, ts: typeof l.ts === "number" ? l.ts : 0, dir: l.dir === "tx" || l.dir === "info" ? l.dir : "rx", text: clean(l.text, LIMITS.serialLine) }
    if (l.seq <= lastSeq) {
      var dup = false
      for (var j = out.length - 1; j >= 0 && out[j].seq >= l.seq; j--) if (out[j].seq === l.seq) { dup = true; break }
      if (dup) continue
      needSort = true
    }
    out.push(line)
    if (l.seq > lastSeq) lastSeq = l.seq
  }
  if (needSort) out.sort(function(a, b) { return a.seq - b.seq })
  return out.length > cap ? out.slice(out.length - cap) : out
}

// Rows for the monitor view. Markers written by Twinlet (dir "info") are set
// apart as "— text —"; what the user sent is prefixed with "> ".
function serialRows(lines, filter) {
  var f = typeof filter === "string" ? filter.toLowerCase() : ""
  var src = arr(lines)
  var rows = []
  for (var i = 0; i < src.length; i++) {
    var l = src[i]
    if (f && String(l.text).toLowerCase().indexOf(f) < 0) continue
    var shown = l.dir === "info" ? "— " + l.text + " —" : (l.dir === "tx" ? "> " + l.text : l.text)
    rows.push({ seq: l.seq, ts: l.ts, dir: l.dir, text: shown })
  }
  return rows
}

var LINE_ENDINGS = { lf: "\n", crlf: "\r\n", cr: "\r", none: "" }

// serial.write params for a line the person typed. The ending is appended
// here (newline: false), so the panel's choice works on a port opened with
// any line_ending.
function serialWriteParams(port, text, ending) {
  var e = LINE_ENDINGS.hasOwnProperty(ending) ? LINE_ENDINGS[ending] : "\n"
  var data = String(text || "")
  if (data.length + e.length > 2000) data = data.slice(0, 2000 - e.length)
  return { port: String(port), data: data + e, newline: false }
}

// ---- Activity ------------------------------------------------------------

function remaining(expiresAt, now) {
  var s = Math.max(0, Math.floor(((expiresAt || 0) - (now || 0)) / 1000))
  var m = Math.floor(s / 60)
  var r = s % 60
  return m + ":" + (r < 10 ? "0" : "") + r
}

// methods: { approvalId: "command.send" } learned from approval.changed.
function approvalRows(approvals, methods, now) {
  var list = arr(approvals, LIMITS.approvals)
  var m = isObj(methods) ? methods : {}
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var a = list[i]
    if (!isObj(a) || typeof a.id !== "string" || a.state !== "pending") continue
    var effects = []
    var ae = arr(a.effects, 6)
    for (var j = 0; j < ae.length; j++) effects.push(clean(ae[j], LIMITS.message))
    rows.push({
      id: a.id,
      summary: clean(a.summary, 300),
      effects: effects,
      remaining: remaining(a.expires_at, now),
      expired: (a.expires_at || 0) <= (now || 0),
      // "Always allow" exists only for device commands (05-ux.md).
      canAlways: m[a.id] === "command.send",
      kindKey: approvalKindKey(m[a.id])
    })
  }
  return rows
}

function approvalKindKey(method) {
  switch (method) {
  case "sketch.flash": return "approval.kind.flash"
  case "command.send": return "approval.kind.command"
  case "serial.write": return "approval.kind.serial"
  case "board.identify": return "approval.kind.identify"
  default: return "approval.kind.generic"
  }
}

function upsertApproval(list, approval) {
  if (!isObj(approval) || typeof approval.id !== "string") return arr(list)
  if (approval.state !== "pending") return removeById(list, approval.id)
  return upsertById(list, approval)
}

var EVENT_GLYPH = {
  rule_triggered: "▲", rule_cleared: "△", device_online: "●", device_offline: "○", device_pending: "!",
  firmware_changed: "↻", command_sent: "→", command_acked: "✓", command_failed: "×", flash_done: "↻",
  approval_requested: "!", approval_decided: "✓"
}

function eventRows(events, now) {
  var list = arr(events, LIMITS.events)
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var e = list[i]
    if (!isObj(e) || typeof e.type !== "string") continue
    rows.push({ id: e.id, glyph: EVENT_GLYPH[e.type] || "·", type: e.type, message: clean(e.message, LIMITS.message), age: age((now || 0) - (e.ts || 0)) })
  }
  rows.sort(function(a, b) { return (b.id || 0) - (a.id || 0) })
  return rows
}

function prependEvent(events, event) {
  if (!isObj(event)) return arr(events)
  var out = [event].concat(arr(events).filter(function(e) { return !(isObj(e) && e.id === event.id) }))
  return out.slice(0, LIMITS.events)
}

// ---- Bar widget ----------------------------------------------------------

// One extra mark at most, by priority (05-ux.md "Bar widget"):
//   ! approval waiting → ▲ a rule is triggered → ↓ setup or update ready → × a problem.
function barMark(input) {
  var i = input || {}
  if ((i.approvals || 0) > 0) return { mark: "!", key: "bar.mark.approval" }
  if ((i.rulesTriggered || 0) > 0) return { mark: "▲", key: "bar.mark.rule" }
  if (i.phase === "absent" || i.phase === "update-ready" || i.phase === "unsupported" || i.restartNeeded) return { mark: "↓", key: "bar.mark.setup" }
  if (i.phase === "failed" || i.daemon === "failed" || i.daemon === "stopped" || i.daemon === "incompatible") return { mark: "×", key: "bar.mark.problem" }
  return { mark: "", key: "" }
}

function barLabel(input, showCount) {
  var i = input || {}
  var m = barMark(i)
  var parts = ["⌁"]
  var ready = i.daemon === "connected"
  if (showCount !== false && ready) parts.push(String(i.online || 0))
  if (m.mark) parts.push(m.mark)
  return parts.join(" ")
}

if (typeof module !== "undefined") {
  module.exports = {
    LIMITS: LIMITS,
    MCP_COMMAND: MCP_COMMAND,
    RESTART_COMMAND: RESTART_COMMAND,
    clean: clean,
    paths: paths,
    stopDaemonScript: stopDaemonScript,
    statusGlyph: statusGlyph,
    formatValue: formatValue,
    applySamples: applySamples,
    valuesText: valuesText,
    age: age,
    deviceRows: deviceRows,
    onlineCount: onlineCount,
    upsertById: upsertById,
    removeById: removeById,
    contextRows: contextRows,
    portRows: portRows,
    appendLines: appendLines,
    serialRows: serialRows,
    serialWriteParams: serialWriteParams,
    remaining: remaining,
    approvalRows: approvalRows,
    upsertApproval: upsertApproval,
    eventRows: eventRows,
    prependEvent: prependEvent,
    barMark: barMark,
    barLabel: barLabel
  }
}
