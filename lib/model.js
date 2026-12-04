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

function valuesText(device, latestForDevice, words, max) {
  var most = max || 4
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
    if (parts.length >= most) break
  }
  // Values for metrics the device did not declare still show (a bridge may
  // learn metrics after adoption).
  for (var k in l) {
    if (parts.length >= most) break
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

// {metric: value} from one device's latest samples ({metric: {value, ts}}).
function valuesOf(latestForDevice) {
  var out = {}
  if (!isObj(latestForDevice)) return out
  for (var k in latestForDevice) if (isObj(latestForDevice[k])) out[k] = latestForDevice[k].value
  return out
}

function deviceRows(devices, latest, now, words, rules) {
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
    for (var c = 0; c < dc.length; c++) if (isObj(dc[c]) && typeof dc[c].name === "string") cmds.push({ name: clean(dc[c].name, 24), label: clean(dc[c].label || dc[c].name, 40), hasArgs: isObj(dc[c].args) && Object.keys(dc[c].args).length > 0, kind: commandKind(dc[c]), arg: isObj(dc[c].args) ? clean(Object.keys(dc[c].args)[0] || "", 24) : "" })
    var metrics = []
    var dm = arr(d.metrics, 16)
    for (var m = 0; m < dm.length; m++) {
      if (!isObj(dm[m]) || typeof dm[m].key !== "string") continue
      metrics.push({ key: clean(dm[m].key, 24), value: dm[m].key in lt ? formatValue(lt[dm[m].key].value, dm[m].unit, words) : "" })
    }
    var tr = isObj(d.transport) ? d.transport : {}
    var fw = isObj(d.firmware) ? clean(String(d.firmware.name || "") + " " + String(d.firmware.ver || "") + (d.firmware.build ? " · " + d.firmware.build : ""), 80).trim() : ""
    rows.push({
      id: d.id,
      name: clean(d.name || d.id, LIMITS.name),
      glyph: g.glyph,
      statusKey: g.key,
      status: typeof d.status === "string" ? d.status : "offline",
      simulated: d.simulated === true,
      values: valuesText(d, lt, words),
      firstValue: valuesText(d, lt, words, 1),
      lastSeen: last,
      age: last > 0 ? age((now || 0) - last) : null,
      commands: cmds,
      metrics: metrics,
      board: typeof d.board === "string" ? clean(d.board, 60) : "",
      transport: typeof tr.type === "string" ? tr.type : "",
      where: clean(tr.port || tr.peer || tr.target || "", 60),
      firmware: fw,
      placed: isObj(d.position),
      badge: transportBadge(d),
      attention: deviceAttention(d, rules),
      // The same primary actions as the studio's inspector, and which filter chips the row passes.
      primary: primaryActions(dc, valuesOf(lt)),
      chips: { all: true, online: chipMatches("online", d, rules), alerts: chipMatches("alerts", d, rules), real: chipMatches("real", d, rules), simulated: chipMatches("simulated", d, rules) }
    })
  }
  // Waiting for approval first, then online, then by name: the bench is what matters at a glance.
  var rank = { pending: 0, online: 1, offline: 2, never_seen: 3 }
  rows.sort(function(a, b) {
    var ra = rank[a.status] === undefined ? 4 : rank[a.status]
    var rb = rank[b.status] === undefined ? 4 : rank[b.status]
    if (ra !== rb) return ra - rb
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)
  })
  return rows
}

// Why a device needs a look, even while its row is folded: a rule about it is
// triggered, it waits for approval (a new LAN device), or it went offline.
// Most urgent first. Same result as the studio's lib/models.js.
function deviceAttention(device, rules) {
  var reasons = []
  if (!isObj(device)) return { flag: false, reasons: reasons, mark: "" }
  var rs = arr(rules, 200)
  for (var i = 0; i < rs.length; i++) {
    var r = rs[i]
    if (isObj(r) && r.state === "triggered" && isObj(r.scope) && r.scope.device_id === device.id) { reasons.push("rule"); break }
  }
  if (device.status === "pending") reasons.push("pending")
  if (device.status === "offline") reasons.push("offline")
  var mark = reasons[0] === "rule" ? "▲" : reasons[0] === "pending" ? "!" : reasons[0] === "offline" ? "○" : ""
  return { flag: reasons.length > 0, reasons: reasons, mark: mark }
}

// ---- Filter chips and primary actions (the same rules as the studio's studio/lib/models.js; parity-tested) ----
var FILTER_CHIPS = ["all", "online", "alerts", "real", "simulated"]

// Does a device pass a filter chip? "alerts": a rule about it is triggered or it waits for approval.
function chipMatches(chip, device, rules) {
  if (!isObj(device)) return false
  if (chip === "online") return device.status === "online"
  if (chip === "alerts") {
    var rs = deviceAttention(device, rules).reasons
    for (var i = 0; i < rs.length; i++) if (rs[i] === "rule" || rs[i] === "pending") return true
    return false
  }
  if (chip === "real") return device.simulated !== true
  if (chip === "simulated") return device.simulated === true
  return true
}

var ACRONYMS = ["led", "rgb", "pwm", "ir", "uv", "gps", "adc", "dac", "io", "ota", "co2", "usb"]
var IDENTIFY_LIKE = /^(identify|ident|locate|find_me|blink|wink|ping|beep|flash_led)$/

// A command's label as a button says it: the author's label, else the name ("led" → "LED", "set_mode" → "Set mode").
function commandTitle(cmd) {
  if (!isObj(cmd)) return ""
  if (typeof cmd.label === "string" && cmd.label.trim()) return cmd.label.trim().slice(0, 40)
  var words = String(cmd.name || "").replace(/_/g, " ").trim()
  if (!words) return ""
  return words.split(" ").map(function(w, i) {
    return ACRONYMS.indexOf(w.toLowerCase()) >= 0 ? w.toUpperCase() : (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)
  }).join(" ")
}

// At most three actions for the primary strip: a command without arguments (identify-like first), one with a
// single text argument (a chooser), one with a single on/off argument (a toggle saying what it will do); then more
// buttons and toggles while there is room. `values` is {metric: latest value}.
function primaryActions(commands, values, max) {
  var limit = typeof max === "number" ? max : 3
  var list = arr(commands, 12).filter(function(c) { return isObj(c) && typeof c.name === "string" })
  var vals = isObj(values) ? values : {}
  function argsOf(c) { return isObj(c.args) ? Object.keys(c.args) : [] }
  var buttons = list.filter(function(c) { return argsOf(c).length === 0 })
  var strings = list.filter(function(c) { return argsOf(c).length === 1 && c.args[argsOf(c)[0]] === "string" })
  var toggles = list.filter(function(c) { return argsOf(c).length === 1 && c.args[argsOf(c)[0]] === "bool" })
  // A stable sort, identify-like first (Array.prototype.sort is stable in V4 and V8).
  buttons.sort(function(a, b) { return (IDENTIFY_LIKE.test(b.name) ? 1 : 0) - (IDENTIFY_LIKE.test(a.name) ? 1 : 0) })
  function button(c) { return { kind: "button", name: c.name, title: commandTitle(c), arg: "", current: null, next: null } }
  function choose(c) {
    var a = argsOf(c)[0]
    return { kind: "choose", name: c.name, title: commandTitle(c), arg: a, current: typeof vals[a] === "string" ? vals[a] : (typeof vals[c.name] === "string" ? vals[c.name] : null), next: null }
  }
  function toggle(c) {
    var a = argsOf(c)[0]
    var cur = typeof vals[a] === "boolean" ? vals[a] : (typeof vals[c.name] === "boolean" ? vals[c.name] : null)
    return { kind: "toggle", name: c.name, title: commandTitle(c), arg: a, current: cur, next: cur !== true }
  }
  var out = []
  if (buttons[0]) out.push(button(buttons[0]))
  if (strings[0]) out.push(choose(strings[0]))
  if (toggles[0]) out.push(toggle(toggles[0]))
  for (var i = 1; i < buttons.length; i++) if (out.length < limit) out.push(button(buttons[i]))
  for (var j = 1; j < toggles.length; j++) if (out.length < limit) out.push(toggle(toggles[j]))
  return out.slice(0, limit)
}

// How the device is connected, as a short badge: sim | usb | net | ssh | "".
function transportBadge(device) {
  if (!isObj(device)) return ""
  if (device.simulated === true) return "sim"
  var type = isObj(device.transport) ? device.transport.type : ""
  return type === "serial" ? "usb" : type === "tcp" ? "net" : type === "ssh" ? "ssh" : ""
}

// A context's folded row: member count and one state mark.
function contextState(context, summary, rules) {
  var c = isObj(context) ? context : {}
  var triggered = false
  var rs = arr(rules, 200)
  for (var i = 0; i < rs.length; i++) if (isObj(rs[i]) && rs[i].state === "triggered" && isObj(rs[i].scope) && rs[i].scope.context_id === c.id) triggered = true
  var devs = isObj(summary) && isObj(summary.devices) ? summary.devices : null
  var total = devs && typeof devs.total === "number" && isFinite(devs.total) ? devs.total : arr(c.members).length
  var online = devs && devs.online !== undefined && devs.online !== null ? devs.online : null
  return { triggered: triggered, members: total, online: online, mark: triggered ? "▲" : "▣" }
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
// One member of a context for the panel: state glyph, name, first value, and how it got in.
function memberRow(id, d, via, latest, words) {
  var lt = isObj(latest) && isObj(latest[id]) ? latest[id] : {}
  return { id: id, name: clean(d ? (d.name || d.id) : id, LIMITS.name), glyph: statusGlyph(d || { status: "never_seen" }).glyph,
    value: d ? valuesText(d, lt, words, 1) : "", via: via }
}

// Ray casting over the outer ring of a GeoJSON Polygon ([lon, lat] pairs).
function pointInPolygon(lon, lat, polygon) {
  var ring = isObj(polygon) && Array.isArray(polygon.coordinates) ? polygon.coordinates[0] : null
  if (!Array.isArray(ring) || ring.length < 3) return false
  var inside = false
  for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    var xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1]
    if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside
  }
  return inside
}

// Keyed list updates for a QML ListModel of {key}: the operations that turn `before` into `after` (remove, then
// insert or move, applied in order). The panel's lists keep their delegates (and the scroll position) when only
// values change; a Repeater over a fresh array rebuilt every row and the list jumped back to the top.
function keyedOps(before, after) {
  var cur = arr(before).slice()
  var want = arr(after)
  var keep = {}
  for (var w = 0; w < want.length; w++) keep[want[w]] = true
  var ops = []
  for (var i = cur.length - 1; i >= 0; i--) if (!keep[cur[i]]) { ops.push({ op: "remove", index: i }); cur.splice(i, 1) }
  for (var n = 0; n < want.length; n++) {
    if (cur[n] === want[n]) continue
    var at = cur.indexOf(want[n], n + 1)
    if (at >= 0) { ops.push({ op: "move", from: at, to: n }); cur.splice(at, 1); cur.splice(n, 0, want[n]) }
    else { ops.push({ op: "insert", index: n, key: want[n] }); cur.splice(n, 0, want[n]) }
  }
  return ops
}

// ---- Commands (the same rules as the studio's studio/lib/commands.js; tests/plugin/parity-test.mjs) ----
function commandKind(cmd) {
  var args = isObj(cmd) && isObj(cmd.args) ? Object.keys(cmd.args) : []
  if (!args.length) return "button"
  if (args.length === 1 && cmd.args[args[0]] === "bool") return "switch"
  return "form"
}

function suggestionsFromText(text) {
  var m = String(text || "").match(/\b(?:try|one of|use|choose|options?:?|expected)\s+(.+)$/i)
  if (!m) return []
  var parts = m[1].replace(/[.;)]+$/, "").split(/\s*(?:,|\bor\b|\band\b|\|)\s*/)
  var out = []
  for (var i = 0; i < parts.length && out.length < 16; i++) {
    var w = parts[i].trim().replace(/^["'`]|["'`]$/g, "")
    if (/^[\w.+-]{1,24}$/.test(w) && out.indexOf(w) < 0) out.push(w)
  }
  return out
}

var COMMAND_PROBLEMS = {
  DEVICE_OFFLINE: "offline", COMMAND_TIMEOUT: "timeout", COMMAND_REJECTED: "rejected", COMMAND_UNKNOWN: "unknown",
  INVALID_PARAMS: "invalid", DEVICE_PENDING: "pending", APPROVAL_DENIED: "denied", APPROVAL_DENIED_LOCAL: "denied",
  APPROVAL_EXPIRED: "expired", APPROVAL_PENDING: "expired", DAEMON_UNAVAILABLE: "daemon"
}

// What went wrong with a command, as i18n key suffixes: {kind, code, said, suggestions}. The panel words it from
// its own catalogue ("command.err.<kind>", "command.next.<kind>").
function commandProblem(error) {
  var data = isObj(error) && isObj(error.data) ? error.data : (isObj(error) ? error : {})
  var code = typeof data.code === "string" ? data.code : "INTERNAL"
  var details = isObj(data.details) ? data.details : {}
  var said = typeof details.device_message === "string" ? clean(details.device_message, 160) : ""
  var kind = COMMAND_PROBLEMS[code] || "generic"
  return { kind: kind, code: code, said: said, suggestions: kind === "rejected" ? suggestionsFromText(said || data.message) : [] }
}

function contextRows(contexts, summaries, words, rules, devices, latest) {
  var list = arr(contexts, LIMITS.contexts)
  var sums = isObj(summaries) ? summaries : {}
  var byId = {}
  var dl = arr(devices, LIMITS.devices)
  for (var n = 0; n < dl.length; n++) if (isObj(dl[n]) && typeof dl[n].id === "string") byId[dl[n].id] = dl[n]
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var c = list[i]
    if (!isObj(c) || typeof c.id !== "string") continue
    var s = sums[c.id]
    var parts = []
    var details = []
    var total = 0, online = 0
    if (isObj(s)) {
      if (isObj(s.devices)) { total = s.devices.total || 0; online = s.devices.online || 0 }
      var ms = arr(s.metrics, 8)
      for (var j = 0; j < ms.length; j++) {
        var m = ms[j]
        if (!isObj(m) || typeof m.metric !== "string") continue
        if (parts.length < 2) {
          if (typeof m.avg === "number") parts.push({ kind: "avg", metric: clean(m.metric, 24), value: formatValue(m.avg, m.unit, words) })
          else if (m.last !== null && m.last !== undefined) parts.push({ kind: "last", metric: clean(m.metric, 24), value: formatValue(m.last, m.unit, words) })
        }
        details.push({ metric: clean(m.metric, 24), avg: typeof m.avg === "number" ? formatValue(m.avg, m.unit, words) : "",
          min: typeof m.min === "number" ? formatValue(m.min, m.unit, words) : "", max: typeof m.max === "number" ? formatValue(m.max, m.unit, words) : "",
          last: m.last !== null && m.last !== undefined && typeof m.last !== "object" ? formatValue(m.last, m.unit, words) : "" })
      }
    }
    var members = []
    var seen = {}
    var mm = arr(c.members, 40)
    for (var k = 0; k < mm.length; k++) {
      var mid = typeof mm[k] === "string" ? mm[k] : (isObj(mm[k]) && typeof mm[k].device_id === "string" ? mm[k].device_id : "")
      if (!mid || seen[mid]) continue
      seen[mid] = true
      members.push(memberRow(mid, byId[mid], "assigned", latest, words))
    }
    // With auto_include, a placed device whose position lies inside the area is a member too.
    if (c.auto_include !== false && isObj(c.footprint)) {
      for (var did in byId) {
        if (seen[did] || !isObj(byId[did].position)) continue
        if (pointInPolygon(byId[did].position.lon, byId[did].position.lat, c.footprint)) { seen[did] = true; members.push(memberRow(did, byId[did], "inside", latest, words)) }
      }
    }
    var candidates = []
    for (var cid in byId) if (!seen[cid]) candidates.push({ id: cid, name: clean(byId[cid].name || cid, LIMITS.name) })
    candidates.sort(function(a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0) })
    var ruleRows = []
    var rs = arr(rules, 200)
    for (var r = 0; r < rs.length; r++) if (isObj(rs[r]) && isObj(rs[r].scope) && rs[r].scope.context_id === c.id) ruleRows.push({ name: clean(rs[r].name || rs[r].id, 60), state: typeof rs[r].state === "string" ? rs[r].state : "unknown" })
    var st = contextState(c, s, rules)
    rows.push({ id: c.id, name: clean(c.name || c.id, LIMITS.name), parts: parts, total: total, online: online, hasSummary: isObj(s),
      triggered: st.triggered, mark: st.mark, memberCount: Math.max(st.members, members.length), members: members, candidates: candidates.slice(0, 40), details: details, rules: ruleRows })
  }
  return rows
}

// ---- Serial --------------------------------------------------------------
//
// The port cards and the monitor. These functions have the same names and
// results as the studio's studio/lib/monitor.js; tests/plugin/parity-test.mjs
// feeds both the same fixtures, so the panel and the studio always agree on a
// port's state and main action, which board to suggest first, how a line is
// classified and what the live values are.

// Shape plus a word for every state, never colour alone.
var PORT_GLYPHS = { open: "●", device: "●", closed: "○", busy: "◐", denied: "⊘", away: "◌", flashing: "↻" }

// key: open | device | closed | busy | denied | away | flashing
// primary: close | open | allow | retry | wait
function portStatus(p) {
  var port = isObj(p) ? p : {}
  var key
  if (port.away) key = "away"
  else if (port.access === "denied") key = "denied"
  else if (port.state === "external") key = "busy"
  else if (port.state === "flashing") key = "flashing"
  else if (port.state === "device") key = "device"
  else if (port.state === "monitor") key = "open"
  else key = "closed"
  var primary = { open: "close", device: "close", closed: "open", denied: "allow", busy: "retry", away: "wait", flashing: "wait" }[key]
  return { key: key, glyph: PORT_GLYPHS[key], primary: primary, isOpen: key === "open" || key === "device" || key === "flashing" }
}

function portShortName(port) {
  var s = String(port || "")
  var i = s.lastIndexOf("/")
  return i >= 0 ? s.slice(i + 1) : s
}

function chipBadge(p) {
  var chip = String((p && (p.chip || p.product)) || "")
  var cut = chip.indexOf(" (")
  return (cut > 0 ? chip.slice(0, cut) : chip).slice(0, 40)
}

function usbId(p) {
  var u = p && p.usb
  return u && u.vid && u.pid ? String(u.vid).toLowerCase() + ":" + String(u.pid).toLowerCase() : ""
}

// mode: chosen | identified | ask | unknown (see studio/lib/monitor.js).
function boardChoice(p) {
  var cands = []
  var pc = arr(p && p.candidates, 8)
  for (var i = 0; i < pc.length; i++) if (isObj(pc[i]) && typeof pc[i].fqbn === "string") cands.push({ fqbn: pc[i].fqbn, name: String(pc[i].name || pc[i].fqbn), why: String(pc[i].why || "") })
  var board = p && typeof p.board === "string" && p.board ? p.board : ""
  if (board) {
    var hit = null
    var others = []
    for (var j = 0; j < cands.length; j++) { if (cands[j].fqbn === board) hit = cands[j]; else others.push(cands[j]) }
    return { mode: "chosen", fqbn: board, name: hit ? hit.name : board, likely: null, others: others, candidates: cands }
  }
  if (cands.length === 1) return { mode: "identified", fqbn: cands[0].fqbn, name: cands[0].name, likely: null, others: [], candidates: cands, why: cands[0].why }
  if (cands.length > 1) return { mode: "ask", fqbn: "", name: "", likely: cands[0], others: cands.slice(1), candidates: cands }
  return { mode: "unknown", fqbn: "", name: String((p && p.board_guess) || ""), likely: null, others: [], candidates: cands }
}

// Keeps a port that vanished while open (or with lines on screen) as `away`.
function mergePorts(previous, next, keep) {
  var out = []
  var seen = {}
  var nx = arr(next)
  for (var i = 0; i < nx.length; i++) {
    var p = nx[i]
    if (!isObj(p) || typeof p.port !== "string") continue
    var copy = {}
    for (var k in p) copy[k] = p[k]
    copy.away = false
    out.push(copy)
    seen[p.port] = true
  }
  var pv = arr(previous)
  for (var j = 0; j < pv.length; j++) {
    var old = pv[j]
    if (!isObj(old) || seen[old.port]) continue
    if (old.state === "monitor" || old.state === "device" || old.state === "flashing" || (keep && keep(old.port))) {
      var a = {}
      for (var q in old) a[q] = old[q]
      a.away = true
      out.push(a)
    }
  }
  return out
}

function portRows(ports) {
  var list = arr(ports, LIMITS.ports)
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var p = list[i]
    if (!isObj(p) || typeof p.port !== "string") continue
    var cands = []
    var pc = arr(p.candidates, 8)
    for (var c = 0; c < pc.length; c++) if (isObj(pc[c]) && typeof pc[c].fqbn === "string") cands.push({ fqbn: clean(pc[c].fqbn, 60), name: clean(pc[c].name || pc[c].fqbn, 40), why: clean(pc[c].why || "", 80) })
    // The board a person chose for this adapter (serial.set_board in the studio,
    // the panel or by an agent); shown by its candidate name when it is one of them.
    var board = typeof p.board === "string" ? clean(p.board, 60) : ""
    var boardName = board
    for (var b = 0; b < cands.length; b++) if (cands[b].fqbn === board) boardName = cands[b].name
    var choice = boardChoice({ board: board, candidates: cands, board_guess: clean(p.board_guess || "", 80) })
    var u = isObj(p.usb) ? p.usb : {}
    rows.push({
      port: clean(p.port, 64),
      shortName: clean(portShortName(p.port), 40),
      chip: clean(p.chip || "", 80),
      chipBadge: clean(chipBadge(p), 40),
      usbId: clean(usbId(p), 16),
      byId: clean(u.by_id || "", 120),
      serialNo: clean(u.serial || "", 60),
      product: clean(p.product || "", LIMITS.product),
      guess: clean(p.board_guess || "", 80),
      candidates: cands,
      board: board,
      boardName: boardName,
      choice: choice,
      identified: cands.length === 1,
      ambiguous: cands.length > 1,
      nativeUsb: p.native_usb === true,
      access: p.access === "denied" ? "denied" : "ok",
      state: ["closed", "monitor", "device", "flashing", "external"].indexOf(p.state) >= 0 ? p.state : "closed",
      status: portStatus(p),
      away: p.away === true,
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

var ERROR_RE = /^E \(\d+\)|(^|[^a-z])(error|fail(ed|ure)?|fatal|panic|abort(ed)?|exception|guru meditation|brownout|backtrace|assert(ion)? failed)([^a-z]|$)/i

// Numeric values printed on one line: JSON first, then name=value pairs.
function parseValues(text) {
  var s = String(text || "").trim()
  if (!s) return null
  var values = {}
  var n = 0
  if (s.charAt(0) === "{") {
    try {
      var obj = JSON.parse(s)
      var keys = Object.keys(obj || {})
      for (var i = 0; i < keys.length; i++) {
        if (typeof obj[keys[i]] === "number" && isFinite(obj[keys[i]]) && n < 16) { values[keys[i].slice(0, 24)] = obj[keys[i]]; n++ }
      }
      return n ? values : null
    } catch (e) {
      // not JSON: try pairs
    }
  }
  var re = /([A-Za-z_][\w.]{0,23})\s*[=:]\s*(-?\d+(?:\.\d+)?)(?![\w.])/g
  var m
  while ((m = re.exec(s)) !== null && n < 16) { values[m[1]] = Number(m[2]); n++ }
  return n ? values : null
}

// What the chip's boot ROM and bootloader print before the sketch starts
// (ESP32 family and ESP8266).
var BOOT_RE = /^(?:ets [A-Z][a-z]{2} +\d{1,2} \d{4}|ESP-ROM:|Build:[A-Z][a-z]{2} +\d|rst:0x[0-9a-f]+|boot:0x[0-9a-f]+|configsip: ?\d|clk_drv:0x|mode:(?:DIO|QIO|DOUT|QOUT|FAST_READ|SLOW_READ)\b|load:0x[0-9a-f]+|load 0x[0-9a-f]+, len|entry 0x[0-9a-f]+|SPIWP:0x|Saved PC:0x|waiting for download|ho \d+ tail \d+ room \d+|tail \d+$|chksum 0x|csum 0x|rst cause:\d|boot mode:\(|I \(\d+\) boot[:.]|ESP-IDF v\d)/i

function isBootLine(line) {
  return !!line && line.dir === "rx" && BOOT_RE.test(String(line.text || "").replace(/^\s+/, ""))
}

// rx | tx | info | error | boot | data
function classifyLine(line) {
  if (!line) return "rx"
  if (line.dir === "info") return "info"
  if (line.dir === "tx") return "tx"
  var text = String(line.text || "")
  if (ERROR_RE.test(text)) return "error"
  if (isBootLine(line)) return "boot"
  return parseValues(text) ? "data" : "rx"
}

var LINE_GLYPHS = { rx: " ", data: " ", tx: "→", info: "·", error: "!", boot: "◦" }

function shownText(line) {
  return line && line.dir === "info" ? "— " + line.text + " —" : String(line && line.text !== undefined && line.text !== null ? line.text : "")
}

function lineMatches(line, query) {
  var q = String(query || "").toLowerCase()
  return !q || String(line && line.text !== undefined && line.text !== null ? line.text : "").toLowerCase().indexOf(q) >= 0
}

function matchSegments(text, query) {
  var s = String(text === undefined || text === null ? "" : text)
  var q = String(query || "")
  if (!q) return [{ text: s, match: false }]
  var low = s.toLowerCase()
  var lq = q.toLowerCase()
  var out = []
  var i = 0
  for (;;) {
    var at = low.indexOf(lq, i)
    if (at < 0) break
    if (at > i) out.push({ text: s.slice(i, at), match: false })
    out.push({ text: s.slice(at, at + q.length), match: true })
    i = at + q.length
  }
  if (i < s.length || !out.length) out.push({ text: s.slice(i), match: false })
  return out
}

function metricSeries(lines, maxMetrics, maxPoints) {
  var mm = maxMetrics || 6
  var mp = maxPoints || 60
  var src = arr(lines)
  var order = []
  var series = {}
  for (var i = Math.max(0, src.length - 1000); i < src.length; i++) {
    var l = src[i]
    if (!l || l.dir !== "rx" || isBootLine(l)) continue
    var v = parseValues(l.text)
    if (!v) continue
    var keys = Object.keys(v)
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j]
      var s = series[k]
      if (!s) {
        if (order.length >= mm) continue
        s = { key: k, last: v[k], points: [] }
        series[k] = s
        order.push(k)
      }
      s.last = v[k]
      s.points.push({ ts: l.ts, value: v[k] })
      if (s.points.length > mp) s.points.shift()
    }
  }
  var out = []
  for (var o = 0; o < order.length; o++) if (series[order[o]].points.length >= 2) out.push(series[order[o]])
  return out
}

function lineRate(lines, now, windowMs) {
  var w = windowMs || 10000
  var src = arr(lines)
  var n = 0
  for (var i = src.length - 1; i >= 0; i--) {
    var l = src[i]
    if (!l || l.dir !== "rx") continue
    if (now - l.ts > w) break
    if (l.ts <= now) n++
  }
  return Math.round((n / (w / 1000)) * 10) / 10
}

function lastRxTs(lines) {
  var src = arr(lines)
  for (var i = src.length - 1; i >= 0; i--) if (src[i] && src[i].dir === "rx") return src[i].ts || 0
  return 0
}

function clockText(ts) {
  var d = new Date(ts)
  function p(n, w) { var s = String(n); while (s.length < (w || 2)) s = "0" + s; return s }
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + "." + p(d.getMilliseconds(), 3)
}

function logText(lines, timestamps) {
  var src = arr(lines)
  var out = []
  for (var i = 0; i < src.length; i++) {
    var l = src[i]
    var body = l.dir === "tx" ? "> " + l.text : shownText(l)
    out.push(timestamps ? clockText(l.ts) + "  " + body : body)
  }
  return out.join("\n") + (src.length ? "\n" : "")
}

var HISTORY_MAX = 30

function historyAdd(list, text, max) {
  var cap = max || HISTORY_MAX
  var s = String(text === undefined || text === null ? "" : text)
  var src = arr(list)
  if (!s) return src.slice()
  var out = src.filter(function(x) { return x !== s })
  out.push(s)
  return out.length > cap ? out.slice(out.length - cap) : out
}

function historyStep(list, index, delta) {
  var l = arr(list)
  var cur = typeof index === "number" && Math.floor(index) === index ? index : l.length
  var next = Math.max(0, Math.min(l.length, cur + delta))
  return { index: next, text: next >= l.length ? "" : l[next] }
}

function quickSends(list, n) {
  return arr(list).slice(-(n || 5)).reverse()
}

// Rows for the monitor view: the kind (and its gutter glyph) set apart; the
// text is shown as is, Twinlet's own markers as "— text —".
function serialRows(lines, filter) {
  var src = arr(lines)
  var rows = []
  for (var i = 0; i < src.length; i++) {
    var l = src[i]
    if (!lineMatches(l, filter)) continue
    var kind = classifyLine(l)
    rows.push({ seq: l.seq, ts: l.ts, dir: l.dir, kind: kind, glyph: LINE_GLYPHS[kind], text: shownText(l) })
  }
  return rows
}

var LINE_ENDINGS = { lf: "\n", crlf: "\r\n", cr: "\r", none: "" }

// serial.write params for a line the person typed. The ending is appended
// here (newline: false), so the panel's choice works on a port opened with
// any line_ending.
function writeParams(port, text, ending) {
  var e = LINE_ENDINGS.hasOwnProperty(ending) ? LINE_ENDINGS[ending] : "\n"
  var data = String(text === undefined || text === null ? "" : text)
  if (data.length + e.length > 2000) data = data.slice(0, 2000 - e.length)
  return { port: String(port), data: data + e, newline: false }
}
var serialWriteParams = writeParams

// ---- Reading tools (same as studio/lib/monitor.js) ------------------------

function pad0(v, w) { var s = String(v); while (s.length < w) s = "0" + s; return s }

// "+0.250", "+12.345", "+1:02.345", "+1:02:03.456"
function durationText(ms) {
  var n = Number(ms) || 0
  var sign = n < 0 ? "−" : "+"
  var a = Math.round(Math.abs(n))
  var milli = a % 1000; a = (a - milli) / 1000
  var sec = a % 60; a = (a - sec) / 60
  var min = a % 60; var hrs = (a - min) / 60
  if (hrs) return sign + hrs + ":" + pad0(min, 2) + ":" + pad0(sec, 2) + "." + pad0(milli, 3)
  if (min) return sign + min + ":" + pad0(sec, 2) + "." + pad0(milli, 3)
  return sign + sec + "." + pad0(milli, 3)
}

function timeText(mode, ts, firstTs, prevTs) {
  if (mode === "since") return durationText(ts - (isFinite(firstTs) && firstTs !== null ? firstTs : ts))
  if (mode === "delta") return durationText(isFinite(prevTs) && prevTs !== null ? ts - prevTs : 0)
  return clockText(ts)
}

// The bytes of a line; the daemon's "\xNN" for bytes that are not UTF-8 become the byte again.
function lineBytes(text) {
  var s = String(text === undefined || text === null ? "" : text)
  var out = []
  var hex = /^[0-9a-fA-F]{2}$/
  for (var i = 0; i < s.length;) {
    if (s.charAt(i) === "\\" && s.charAt(i + 1) === "x" && hex.test(s.slice(i + 2, i + 4))) { out.push(parseInt(s.slice(i + 2, i + 4), 16)); i += 4; continue }
    var cp = s.codePointAt(i)
    i += cp > 0xffff ? 2 : 1
    if (cp < 0x80) out.push(cp)
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63))
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
  }
  return out
}

function hexText(text, max) {
  var bytes = lineBytes(text)
  var shown = bytes.slice(0, max || 256)
  var hex = []
  var ascii = ""
  for (var i = 0; i < shown.length; i++) {
    hex.push(pad0(shown[i].toString(16).toUpperCase(), 2))
    ascii += shown[i] >= 0x20 && shown[i] < 0x7f ? String.fromCharCode(shown[i]) : "."
  }
  return { hex: hex.join(" "), ascii: ascii, count: bytes.length, more: Math.max(0, bytes.length - shown.length) }
}

var COMMON_BAUDS = [115200, 9600, 74880, 57600, 38400, 19200, 230400, 460800, 921600]

function garbleScore(lines, n) {
  var src = arr(lines)
  var want = n || 40
  var chars = 0
  var bad = 0
  var seen = 0
  for (var i = src.length - 1; i >= 0 && seen < want; i--) {
    var l = src[i]
    if (!l || l.dir !== "rx") continue
    seen++
    var s = String(l.text || "")
    var esc = s.match(/\\x[0-9a-fA-F]{2}/g)
    var escN = esc ? esc.length : 0
    var rest = escN ? s.replace(/\\x[0-9a-fA-F]{2}/g, "") : s
    var ctrl = rest.match(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f�]/g)
    chars += rest.length + escN
    bad += escN + (ctrl ? ctrl.length : 0)
  }
  return { lines: seen, chars: chars, bad: bad, ratio: chars ? Math.round((bad / chars) * 1000) / 1000 : 0 }
}

// null when the text reads fine; else other speeds to try (reopening only,
// nothing is written to the board).
function baudHint(lines, baud) {
  var g = garbleScore(lines)
  if (g.chars < 24 || g.ratio < 0.2) return null
  return { ratio: g.ratio, suggest: COMMON_BAUDS.filter(function(b) { return b !== baud }).slice(0, 3) }
}

function findMatches(lines, query) {
  var out = []
  if (!query) return out
  var src = arr(lines)
  for (var i = 0; i < src.length; i++) if (lineMatches(src[i], query)) out.push(i)
  return out
}

function stepMatch(count, current, delta) {
  if (!count) return -1
  if (typeof current !== "number" || current % 1 !== 0 || current < 0 || current >= count) return delta < 0 ? count - 1 : 0
  return (((current + delta) % count) + count) % count
}

function markKey(line) {
  return line && typeof line.seq === "number" ? "s" + line.seq : "t" + (line && line.ts !== undefined && line.ts !== null ? line.ts : 0) + ":" + String(line && line.text !== undefined && line.text !== null ? line.text : "").slice(0, 40)
}

function markToggle(marks, line, max) {
  var list = arr(marks)
  if (!line) return list.slice()
  var key = markKey(line)
  for (var i = 0; i < list.length; i++) if (list[i].key === key) return list.filter(function(m) { return m.key !== key })
  var out = list.concat([{ key: key, seq: typeof line.seq === "number" ? line.seq : null, ts: line.ts !== undefined && line.ts !== null ? line.ts : 0, text: String(line.text !== undefined && line.text !== null ? line.text : "").slice(0, 80) }])
  out.sort(function(a, b) { return a.ts - b.ts || (a.seq === null ? 0 : a.seq) - (b.seq === null ? 0 : b.seq) })
  var cap = max || 50
  return out.length > cap ? out.slice(out.length - cap) : out
}

function foldBoot(lines, min) {
  var src = arr(lines)
  var least = min || 3
  var out = []
  for (var i = 0; i < src.length;) {
    if (classifyLine(src[i]) === "boot") {
      var j = i
      while (j < src.length && classifyLine(src[j]) === "boot") j++
      if (j - i >= least) { out.push({ boot: true, index: i, count: j - i, lines: src.slice(i, j) }); i = j; continue }
    }
    out.push({ line: src[i], index: i })
    i++
  }
  return out
}

function statusBar(p, lines, now) {
  var st = portStatus(p)
  var src = arr(lines)
  var last = lastRxTs(src)
  return {
    port: String((p && p.port) || ""),
    state: st.key,
    glyph: st.glyph,
    baud: p && typeof p.baud === "number" ? p.baud : null,
    lines: src.length,
    rate: st.isOpen ? lineRate(src, now) : 0,
    lastAgeMs: last ? Math.max(0, now - last) : null
  }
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

// ---- Board connections ---------------------------------------------------

// The connection life cycle of each real board (docs/design/11-studio-ia.md § 9): plugged in → connecting →
// online, or silent / printing, restarting, flashing, busy, no access, unplugged. The same names and results as
// the studio's studio/lib/connection.js (tests/plugin/parity-test.mjs feeds both the same fixtures). The contract
// has no per-port handshake state, so it is read from the port's monitor ring: the broker's info markers, the
// challenges it wrote (tx lines) and what the board printed (rx lines).

// How long without a byte (or an answer) before an open port counts as silent; also the "printing" window.
var SILENT_AFTER_MS = 10000
// Challenges without a hello before the port counts as silent even if it opened less than 10 s ago.
var SILENT_AFTER_CHALLENGES = 5

// Every state: a glyph (shape is the cue that is not colour), a tone (idle, wait, ok, alert, bad; the QML maps it
// to the shell's colours with toneRole), whether it pulses (never under reduced motion), and how urgent it is.
var CONN_STATES = {
  plugged: { glyph: "•", tone: "idle", pulse: false, rank: 2 },
  connecting: { glyph: "◔", tone: "wait", pulse: true, rank: 4 },
  online: { glyph: "●", tone: "ok", pulse: false, rank: 1 },
  printing: { glyph: "◑", tone: "wait", pulse: false, rank: 5 },
  silent: { glyph: "◆", tone: "alert", pulse: false, rank: 6 },
  restarting: { glyph: "◌", tone: "wait", pulse: true, rank: 3 },
  flashing: { glyph: "↻", tone: "wait", pulse: true, rank: 3 },
  busy: { glyph: "■", tone: "bad", pulse: false, rank: 7 },
  denied: { glyph: "⊘", tone: "bad", pulse: false, rank: 7 },
  unplugged: { glyph: "○", tone: "idle", pulse: false, rank: 0 },
  offline: { glyph: "○", tone: "idle", pulse: false, rank: 0 }
}

function connStr(v) { return typeof v === "string" ? v : "" }
function connLow(v) { return connStr(v).toLowerCase() }

// Info markers the broker writes into a port's ring (crates/twinlet-serial broker.rs; kept literally there).
var CONN_START_RE = /^(opened\b|board is back\b|reopened\b)/
var CONN_END_RE = /^(closed\b|released for upload\b|the board has not come back\b|port disconnected$)/
var CONN_AWAY_RE = /^(board restarted, waiting for it to come back|port disconnected, waiting for it to come back)/
var CONN_NO_ANSWER_RE = /^no answer from the board\b/
var CONN_LINK_RE = /^link (connecting|online|printing|silent)\b/
var CONN_PROBES_RE = /\((\d+) challenges? sent/
var CONN_CHALLENGE_RE = /^\{\s*"t"\s*:\s*"challenge"/
var CONN_HELLO_RE = /^\{.*"t"\s*:\s*"hello"/

// What the newest stretch of a port's ring says (since it was last opened or came back): start, auto, challenges,
// firstTs, lastRx, rx, hello, noAnswer, away, ended, and the daemon's newest link marker: link, linkTs, probes (see
// studio/lib/connection.js).
function portActivity(lines) {
  var out = { start: null, auto: false, challenges: 0, firstTs: null, lastRx: null, rx: 0, hello: false, noAnswer: false, away: false, ended: false, link: null, linkTs: null, probes: null }
  var list = Array.isArray(lines) ? lines : []
  var awayOpen = true // the newest away marker counts only if no start marker came after it
  for (var i = list.length - 1; i >= 0; i--) {
    var l = list[i]
    if (!l || typeof l !== "object") continue
    var text = connStr(l.text).trim()
    var ts = Number.isFinite(l.ts) ? l.ts : null
    if (l.dir === "info") {
      if (CONN_START_RE.test(text)) { out.start = ts; out.auto = /^opened automatically\b/.test(text); break }
      if (CONN_END_RE.test(text)) { out.ended = out.firstTs === null; break }
      if (CONN_AWAY_RE.test(text)) { if (awayOpen) out.away = true; break }
      if (CONN_NO_ANSWER_RE.test(text)) out.noAnswer = true
      var lm = out.link === null ? CONN_LINK_RE.exec(text) : null
      if (lm) {
        out.link = lm[1]
        out.linkTs = ts
        var pm = CONN_PROBES_RE.exec(text)
        out.probes = pm ? Number(pm[1]) : /no challenge sent/.test(text) ? 0 : null
      }
      continue
    }
    awayOpen = false
    if (ts !== null) out.firstTs = ts
    if (l.dir === "tx" && CONN_CHALLENGE_RE.test(text)) out.challenges++
    else if (l.dir === "rx") {
      out.rx++
      if (out.lastRx === null && ts !== null) out.lastRx = ts
      if (CONN_HELLO_RE.test(text)) out.hello = true
    }
  }
  return out
}

function connUsbOf(v) { return v && typeof v === "object" && v.usb && typeof v.usb === "object" ? v.usb : null }

// Does a registered device's serial transport describe this port? USB serial number first, then by-id, then path.
function portMatchesDevice(port, device) {
  if (!port || !device || !device.transport || device.transport.type !== "serial") return false
  if (connStr(port.device_id) && port.device_id === device.id) return true
  var a = connUsbOf(device.transport)
  var b = connUsbOf(port)
  if (a && b && connStr(a.serial) && connStr(b.serial)) {
    return connLow(a.serial) === connLow(b.serial) && connLow(a.vid) === connLow(b.vid) && connLow(a.pid) === connLow(b.pid)
  }
  if (a && b && connStr(a.by_id) && connStr(b.by_id)) return a.by_id === b.by_id
  return connStr(device.transport.port) !== "" && device.transport.port === port.port
}

// The state of one board: device (or null), port (with `opened_at` when known), portActivity() of its ring, now
// (ms). Out: one key of CONN_STATES.
function connectionState(device, port, activity, now) {
  var act = activity || portActivity([])
  // A board on the network (Wi-Fi, SSH) has no port: online, waiting for approval, or offline.
  if (device && (!device.transport || device.transport.type !== "serial")) {
    return device.status === "online" ? "online" : device.status === "pending" ? "connecting" : "offline"
  }
  // No port seen (the list may not be loaded yet): a live session still means the board is there.
  if (!port) return device && device.status === "online" ? "online" : "unplugged"
  if (port.access === "denied") return "denied"
  if (port.state === "external") return "busy"
  if (port.state === "flashing") return "flashing"
  if (port.away || act.away) return "restarting"
  var open = port.state === "monitor" || port.state === "device"
  if (!open) return "plugged"
  var online = device ? device.status === "online" : port.state === "device"
  if (online) return "online"
  // The daemon's own word, the same for every client. A line received after a "silent" marker is printing.
  if (act.link) {
    if (act.link === "silent" && act.lastRx !== null && act.linkTs !== null && act.lastRx > act.linkTs) return "printing"
    return act.link
  }
  var t = Number.isFinite(now) ? now : 0
  if (act.lastRx !== null && t - act.lastRx < SILENT_AFTER_MS) return "printing"
  if (act.noAnswer || act.challenges >= SILENT_AFTER_CHALLENGES) return "silent"
  // Quiet since when: the newest open/back marker, else when the port was seen open, else its oldest kept line.
  var since = act.start !== null ? act.start : Number.isFinite(port.opened_at) ? port.opened_at : act.firstTs
  if (since !== null && t - since >= SILENT_AFTER_MS) return "silent"
  return "connecting"
}

// "esp32:esp32:esp32c6" → "ESP32-C6"; else the catalogue's name for it; else the adapter's family, shortened.
function boardShort(fqbn, port) {
  var f = connStr(fqbn)
  var last = f.split(":").pop() || ""
  var m = /^esp32([a-z]\d+)?$/i.exec(last)
  if (m) return m[1] ? "ESP32-" + m[1].toUpperCase() : "ESP32"
  if (/^esp8266$/i.test(last) || /^esp8266:/i.test(f) && !last) return "ESP8266"
  var cands = port && Array.isArray(port.candidates) ? port.candidates : []
  for (var i = 0; i < cands.length; i++) if (cands[i] && cands[i].fqbn === f && connStr(cands[i].name)) return connStr(cands[i].name).slice(0, 32)
  if (f) return last.slice(0, 32)
  if (cands.length === 1 && cands[0] && connStr(cands[0].name)) return connStr(cands[0].name).slice(0, 32)
  var guess = connStr(port && (port.board_guess || port.chip || port.product))
  var cut = guess.indexOf(" (")
  return (cut > 0 ? guess.slice(0, cut) : guess).slice(0, 32)
}

function connShortPort(p) { var s = connStr(p); var i = s.lastIndexOf("/"); return i >= 0 ? s.slice(i + 1) : s }

// Every real board, most urgent first: registered real devices (serial ones with or without their port; network
// ones online or offline) and ports with no device yet. `rings` maps a port path to its lines (an array, or an
// object with `lines`; a plain object or a Map-like with .get); `opts.openedAt` maps a port path to when it was
// first seen open (likewise).
//   { key, device_id, name, port, portName, board, state, glyph, tone, pulse, auto }
function boardConnections(devices, ports, rings, now, opts) {
  var openedAt = opts && opts.openedAt ? opts.openedAt : null
  var withOpened = function(p) {
    if (!p || !openedAt || Number.isFinite(p.opened_at)) return p
    var t = typeof openedAt.get === "function" ? openedAt.get(p.port) : openedAt[p.port]
    if (!Number.isFinite(t)) return p
    var copy = {}
    for (var k in p) copy[k] = p[k]
    copy.opened_at = t
    return copy
  }
  var devs = Array.isArray(devices) ? devices : []
  var list = Array.isArray(ports) ? ports : []
  var ringOf = function(p) {
    if (!rings || !p) return []
    var r = typeof rings.get === "function" ? rings.get(p) : rings[p]
    return Array.isArray(r) ? r : r && Array.isArray(r.lines) ? r.lines : []
  }
  var used = {}
  var out = []
  var push = function(key, device, port, name) {
    var act = port ? portActivity(ringOf(port.port)) : portActivity([])
    var state = connectionState(device, withOpened(port), act, now)
    var s = CONN_STATES[state]
    var path = port ? connStr(port.port) : connStr(device && device.transport && device.transport.port)
    out.push({
      key: key, device_id: device ? device.id : null, name: name, port: path, portName: connShortPort(path),
      board: boardShort(device && device.board || port && port.board, port), state: state, glyph: s.glyph, tone: s.tone,
      pulse: s.pulse, auto: act.auto
    })
  }
  for (var i = 0; i < devs.length; i++) {
    var d = devs[i]
    if (!d || d.simulated || !d.transport) continue
    if (d.transport.type !== "serial") { push("dev:" + d.id, d, null, connStr(d.name) || d.id); continue }
    var hit = null
    for (var j = 0; j < list.length; j++) if (!used[j] && portMatchesDevice(list[j], d)) { hit = j; break }
    if (hit !== null) used[hit] = true
    push("dev:" + d.id, d, hit !== null ? list[hit] : null, connStr(d.name) || d.id)
  }
  for (var k = 0; k < list.length; k++) {
    var p = list[k]
    if (used[k] || !p || typeof p.port !== "string") continue
    // A port that vanished and was never open is not a board on the bench any more.
    if (p.away && p.state !== "monitor" && p.state !== "device" && p.state !== "flashing") continue
    push("port:" + p.port, null, p, "")
  }
  out.sort(function(a, b) {
    var r = CONN_STATES[b.state].rank - CONN_STATES[a.state].rank
    if (r) return r
    return (a.name || a.portName) < (b.name || b.portName) ? -1 : (a.name || a.portName) > (b.name || b.portName) ? 1 : 0
  })
  return out
}

// Simulated devices, for when no real board is there: how many, how many online.
function simSummary(devices) {
  var n = 0
  var on = 0
  var devs = Array.isArray(devices) ? devices : []
  for (var i = 0; i < devs.length; i++) if (devs[i] && devs[i].simulated) { n++; if (devs[i].status === "online") on++ }
  return { count: n, online: on }
}

// Up to `max` chips; more boards collapse into one group ("3 boards ●●●") whose dots are the boards' glyphs, most
// urgent first. With no real board: the simulators (collapsed).
function barModel(entries, sims, maxChips) {
  var list = Array.isArray(entries) ? entries : []
  var max = maxChips || 2
  var s = sims || { count: 0, online: 0 }
  if (!list.length) return { mode: "empty", chips: [], group: null, sims: s.count ? s : null }
  if (list.length <= max) return { mode: "chips", chips: list, group: null, sims: null }
  var dots = []
  for (var i = 0; i < list.length && i < 5; i++) dots.push({ glyph: list[i].glyph, tone: list[i].tone, state: list[i].state })
  return { mode: "group", chips: [], group: { count: list.length, dots: dots, worst: list[0].state }, sims: null }
}

// Changes worth a note between two looks at the boards (null `before` = the first look: nothing to say).
//   kind: connected · plugged · silent · unplugged
function connectionChanges(before, after) {
  var out = []
  if (!before) return out
  var prev = {}
  for (var i = 0; i < before.length; i++) if (before[i]) prev[before[i].key] = before[i]
  for (var j = 0; j < (after || []).length; j++) {
    var a = after[j]
    var b = prev[a.key]
    if (a.state === "online" && (!b || b.state !== "online")) out.push({ kind: "connected", entry: a })
    else if (!b || b.state === "unplugged") { if (a.state !== "unplugged") out.push({ kind: "plugged", entry: a }) }
    else if (a.state === "silent" && b.state !== "silent") out.push({ kind: "silent", entry: a })
    else if (a.state === "unplugged" && b.state !== "unplugged") out.push({ kind: "unplugged", entry: a })
  }
  return out
}

// Plugin only: which shell colour a tone takes (Commons.Color has foreground, muted, accent and urgent; the shape
// carries the state, the colour only reinforces it). alert and bad share urgent; their glyphs differ.
function toneRole(tone) {
  if (tone === "ok") return "accent"
  if (tone === "alert" || tone === "bad") return "urgent"
  if (tone === "wait") return "foreground"
  return "muted"
}

// Plugin only: counts per state, most urgent first, for "3 boards: 1 silent, 2 online".
function boardStateCounts(entries) {
  var list = Array.isArray(entries) ? entries : []
  var order = []
  var counts = {}
  for (var i = 0; i < list.length; i++) {
    var st = list[i] && list[i].state
    if (!CONN_STATES[st]) continue
    if (!counts[st]) { counts[st] = 0; order.push(st) }
    counts[st]++
  }
  order.sort(function(a, b) { return CONN_STATES[b].rank - CONN_STATES[a].rank })
  return order.map(function(st) { return { state: st, count: counts[st] } })
}

// Plugin only: the words of one board entry. name: its device's name (cleaned); unnamed: the short board name for
// "%1 board" when there is no name; port: the port's short name; detail: "ESP32-C6, ttyACM0" (what the name does
// not already say). With neither a name nor a board, the port's name is the name.
function boardText(entry) {
  var e = isObj(entry) ? entry : {}
  var name = clean(e.name, LIMITS.name)
  var board = clean(e.board, LIMITS.name)
  var port = clean(e.portName, LIMITS.name)
  var parts = []
  if (name && board) parts.push(board)
  if (port && (name || board)) parts.push(port)
  return { name: name, unnamed: name ? "" : board, port: port, detail: parts.join(", ") }
}

// Plugin only: keeps `map` (port → ms first seen open) in step with the port list: a port open now keeps its first
// time (or gets `now`), every other port is forgotten. Returns a new object.
function trackOpenedAt(map, ports, now) {
  var out = {}
  var list = Array.isArray(ports) ? ports : []
  for (var i = 0; i < list.length; i++) {
    var p = list[i]
    if (!p || typeof p.port !== "string" || (p.state !== "monitor" && p.state !== "device")) continue
    out[p.port] = map && Number.isFinite(map[p.port]) ? map[p.port] : now
  }
  return out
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

// ---- device facts shared with the studio's device manager (studio/lib/devsummary.js; parity-tested) ----

/** The board families in the order the chips show them. */
var FAMILY_IDS = ["esp32", "esp8266", "avr", "megaavr", "samd", "rp2040", "renesas", "nrf52", "linux", "unknown"];

var PLATFORM_FAMILY = [
  [/^(esp32|arduino:esp32)(:|$)/, "esp32"], [/^esp8266(:|$)/, "esp8266"], [/^arduino:avr(:|$)/, "avr"],
  [/^arduino:megaavr(:|$)/, "megaavr"], [/^arduino:samd(:|$)/, "samd"], [/^(rp2040|arduino:mbed_rp2040)(:|$)/, "rp2040"],
  [/^arduino:renesas/, "renesas"], [/^arduino:mbed_nano(:|$)/, "nrf52"],
];

function str(v) { return typeof v === "string" ? v : ""; }

/** The family of an FQBN from its platform part ("esp32:esp32:esp32c6" → "esp32"); null when not one of them. */
function familyOf(fqbn) {
  var f = str(fqbn);
  if (!f) return null;
  for (var i = 0; i < PLATFORM_FAMILY.length; i++) if (PLATFORM_FAMILY[i][0].test(f)) return PLATFORM_FAMILY[i][1];
  return null;
}

/** The family a device is filed under: its board"s; a Linux board without one is "linux"; otherwise "unknown". */
function deviceFamily(device) {
  var fam = familyOf(device && device.board);
  if (fam) return fam;
  return device && device.kind === "linux" ? "linux" : "unknown";
}

/** The usual speeds first (115200 is the default; 74880 is what an ESP8266 prints its boot messages at), then the rest. */
var COMMON_BAUD_RATES = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600, 1500000, 2000000];
var OTHER_BAUD_RATES = [300, 600, 1200, 2400, 4800, 14400, 28800, 31250, 76800, 128000, 250000, 256000, 500000, 1000000];
var DEFAULT_BAUD_RATE = 115200;
var MIN_BAUD = 300;
var MAX_BAUD = 4000000;

/** Is this a speed the port can be opened at (a whole number the daemon accepts)? */
function validBaud(v) {
  return typeof v === "number" && Math.floor(v) === v && v >= MIN_BAUD && v <= MAX_BAUD;
}

/** "250 ms", "5 s", "1.5 s", "2 min", "1 h". */
function intervalText(ms) {
  if (typeof ms !== "number" || !(ms > 0)) return "";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) { var s = Math.round(ms / 100) / 10; return (Math.floor(s) === s ? String(s) : s.toFixed(1)) + " s"; }
  if (ms < 3600000) { var m = Math.round(ms / 6000) / 10; return (Math.floor(m) === m ? String(m) : m.toFixed(1)) + " min"; }
  var h = Math.round(ms / 360000) / 10;
  return (Math.floor(h) === h ? String(h) : h.toFixed(1)) + " h";
}

function shortPort(p) { var s = str(p); var i = s.lastIndexOf("/"); return i >= 0 ? s.slice(i + 1) : s; }

/** "esp32:esp32:esp32c6" → "ESP32-C6"; other boards: the FQBN"s last part. */
function boardLabel(fqbn) {
  var f = str(fqbn);
  if (!f) return "";
  var last = f.split(":").pop() || "";
  var m = /^esp32([a-z]\d+)?$/i.exec(last);
  if (m) return m[1] ? "ESP32-" + m[1].toUpperCase() : "ESP32";
  return last;
}

/**
 * How a device is reached, as data the views put into words:
 *   type   usb | lan | ssh | sim | none
 *   port, portName, baud, present (the port is plugged in now), address (LAN peer), target (SSH)
 * `ports` is the list of SerialPort objects present now (for `present`).
 */
function connectionOf(device, ports) {
  var out = { type: "none", port: "", portName: "", baud: null, present: false, address: "", target: "" };
  if (!device) return out;
  if (device.simulated) { out.type = "sim"; return out; }
  var tr = device.transport || {};
  if (tr.type === "serial") {
    out.type = "usb";
    out.port = str(tr.port);
    out.portName = shortPort(tr.port);
    out.baud = typeof tr.baud === "number" ? tr.baud : DEFAULT_BAUD_RATE;
    var list = Array.isArray(ports) ? ports : [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p && !p.away && (p.port === tr.port || (p.device_id && p.device_id === device.id))) { out.present = true; break; }
    }
  } else if (tr.type === "tcp") {
    out.type = "lan";
    out.address = str(tr.peer);
  } else if (tr.type === "ssh") {
    out.type = "ssh";
    out.target = str(tr.target);
  }
  return out;
}

/**
 * A device"s settings in one line, as keyed parts the views translate: [{k, v}] with k one of
 * usb, missing (USB port not plugged in), baud, lan, ssh, sim, board, every, protocol.
 */
function settingsSummary(device, ports) {
  var out = [];
  if (!device) return out;
  var c = connectionOf(device, ports);
  if (c.type === "usb") {
    out.push({ k: c.present ? "usb" : "missing", v: c.portName });
    out.push({ k: "baud", v: c.baud });
  } else if (c.type === "lan") out.push({ k: "lan", v: c.address });
  else if (c.type === "ssh") out.push({ k: "ssh", v: c.target });
  else if (c.type === "sim") out.push({ k: "sim", v: "" });
  if (str(device.board)) out.push({ k: "board", v: boardLabel(device.board) });
  if (typeof device.interval_ms === "number") out.push({ k: "every", v: intervalText(device.interval_ms) });
  if (device.bridge && str(device.bridge.format)) out.push({ k: "protocol", v: device.bridge.format });
  return out;
}

/**
 * LAN devices waiting for approval, oldest first, without the ones a person put off ("Not now") in this browser:
 *   { id, name, address, board, seen }
 * `hidden` is an array of ids or an object {id: true}.
 */
function pendingQueue(devices, hidden) {
  var list = Array.isArray(devices) ? devices : [];
  var hide = {};
  if (Array.isArray(hidden)) { for (var i = 0; i < hidden.length; i++) hide[hidden[i]] = true; } else if (hidden && typeof hidden === "object") hide = hidden;
  var out = [];
  for (var j = 0; j < list.length; j++) {
    var d = list[j];
    if (!d || d.status !== "pending" || hide[d.id] === true) continue;
    var tr = d.transport || {};
    out.push({ id: d.id, name: str(d.name) || d.id, address: tr.type === "tcp" ? str(tr.peer) : "", board: boardLabel(d.board), seen: typeof d.last_seen === "number" ? d.last_seen : null });
  }
  out.sort(function (a, b) {
    var x = a.seen === null ? Infinity : a.seen;
    var y = b.seen === null ? Infinity : b.seen;
    return x !== y ? x - y : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return out;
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
    deviceAttention: deviceAttention,
    FILTER_CHIPS: FILTER_CHIPS,
    chipMatches: chipMatches,
    commandTitle: commandTitle,
    primaryActions: primaryActions,
    transportBadge: transportBadge,
    contextState: contextState,
    PORT_GLYPHS: PORT_GLYPHS,
    portStatus: portStatus,
    portShortName: portShortName,
    chipBadge: chipBadge,
    usbId: usbId,
    boardChoice: boardChoice,
    mergePorts: mergePorts,
    portRows: portRows,
    appendLines: appendLines,
    parseValues: parseValues,
    classifyLine: classifyLine,
    LINE_GLYPHS: LINE_GLYPHS,
    shownText: shownText,
    lineMatches: lineMatches,
    matchSegments: matchSegments,
    metricSeries: metricSeries,
    lineRate: lineRate,
    lastRxTs: lastRxTs,
    clockText: clockText,
    logText: logText,
    HISTORY_MAX: HISTORY_MAX,
    historyAdd: historyAdd,
    historyStep: historyStep,
    quickSends: quickSends,
    serialRows: serialRows,
    writeParams: writeParams,
    serialWriteParams: serialWriteParams,
    statusBar: statusBar,
    isBootLine: isBootLine,
    durationText: durationText,
    timeText: timeText,
    lineBytes: lineBytes,
    hexText: hexText,
    COMMON_BAUDS: COMMON_BAUDS,
    garbleScore: garbleScore,
    baudHint: baudHint,
    findMatches: findMatches,
    stepMatch: stepMatch,
    markKey: markKey,
    markToggle: markToggle,
    foldBoot: foldBoot,
    remaining: remaining,
    approvalRows: approvalRows,
    keyedOps: keyedOps,
    pointInPolygon: pointInPolygon,
    commandKind: commandKind,
    suggestionsFromText: suggestionsFromText,
    commandProblem: commandProblem,
    upsertApproval: upsertApproval,
    eventRows: eventRows,
    prependEvent: prependEvent,
    barMark: barMark,
    barLabel: barLabel,
    SILENT_AFTER_MS: SILENT_AFTER_MS,
    SILENT_AFTER_CHALLENGES: SILENT_AFTER_CHALLENGES,
    CONN_STATES: CONN_STATES,
    portActivity: portActivity,
    portMatchesDevice: portMatchesDevice,
    connectionState: connectionState,
    boardShort: boardShort,
    boardConnections: boardConnections,
    simSummary: simSummary,
    barModel: barModel,
    connectionChanges: connectionChanges,
    toneRole: toneRole,
    boardStateCounts: boardStateCounts,
    trackOpenedAt: trackOpenedAt,
    boardText: boardText,
    FAMILY_IDS: FAMILY_IDS,
    familyOf: familyOf,
    deviceFamily: deviceFamily,
    COMMON_BAUD_RATES: COMMON_BAUD_RATES,
    OTHER_BAUD_RATES: OTHER_BAUD_RATES,
    DEFAULT_BAUD_RATE: DEFAULT_BAUD_RATE,
    MIN_BAUD: MIN_BAUD,
    MAX_BAUD: MAX_BAUD,
    validBaud: validBaud,
    intervalText: intervalText,
    boardLabel: boardLabel,
    connectionOf: connectionOf,
    settingsSummary: settingsSummary,
    pendingQueue: pendingQueue
  }
}
