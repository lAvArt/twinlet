// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// The runtime's setup state machine (docs/design/05-ux.md "Setup states"),
// kept pure so it is tested under node. Service.qml feeds it three kinds of
// event and draws whatever view() returns:
//
//   { type: "status", status }   one JSON object from `bin/twinlet-bootstrap --status`
//   { type: "begin", mode }      the user pressed Set up / Update / Build it here
//   { type: "line", line }       one JSON progress line from bin/twinlet-bootstrap
//   { type: "exit", code }       bin/twinlet-bootstrap finished
//
// Phases: checking → absent | unsupported | ready | update-ready;
// absent/update-ready/unsupported/failed → fetching → ready | failed.

var PHASES = ["checking", "absent", "unsupported", "ready", "update-ready", "fetching", "failed"]

// Share of the progress bar each step ends at. The download is most of the
// wait, so it gets most of the bar.
var STEP_END = { start: 2, download: 80, verify: 86, unpack: 92, install: 96, launcher: 99, done: 100 }

var ERROR_FAILURE = {
  DOWNLOAD_FAILED: "download",
  CHECKSUM_MISMATCH: "checksum",
  UNSUPPORTED_MACHINE: "unsupported",
  BUILD_FAILED: "build",
  TOOL_MISSING: "build"
}

function initial() {
  return {
    phase: "checking",
    mode: "",
    arch: "",
    installed: null,
    locked: null,
    bytes: null,
    sourceBuild: false,
    percent: null,
    step: "",
    failure: "",
    error: "",
    message: "",
    lastLine: ""
  }
}

function copy(state) {
  var next = {}
  for (var k in state) next[k] = state[k]
  return next
}

function str(v, max) {
  if (typeof v !== "string") return ""
  return v.length > max ? v.slice(0, max) : v
}

function versionOrNull(v) {
  return typeof v === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(v) ? v : null
}

function reduce(state, event) {
  var s = copy(state || initial())
  if (!event || typeof event !== "object") return s

  if (event.type === "status") {
    var st = event.status && typeof event.status === "object" ? event.status : {}
    s.arch = str(st.arch, 16)
    s.installed = versionOrNull(st.installed)
    s.locked = versionOrNull(st.locked)
    s.bytes = typeof st.bytes === "number" && st.bytes > 0 ? st.bytes : null
    s.sourceBuild = st.source_build === true
    // A status arriving while a fetch runs (a lock file change, a refresh)
    // updates the facts but never interrupts the fetch's own phase.
    if (s.phase === "fetching") return s
    var known = ["absent", "unsupported", "ready", "update-ready"]
    s.phase = known.indexOf(st.state) >= 0 ? st.state : "failed"
    if (s.phase === "failed") { s.failure = "other"; s.error = "STATUS_UNREADABLE" }
    else { s.failure = ""; s.error = ""; s.message = "" }
    return s
  }

  if (event.type === "begin") {
    if (s.phase === "fetching") return s
    s.phase = "fetching"
    s.mode = event.mode === "update" || event.mode === "source" ? event.mode : "install"
    s.percent = s.mode === "source" ? null : 0
    s.step = "start"
    s.failure = ""
    s.error = ""
    s.message = ""
    s.lastLine = ""
    return s
  }

  if (event.type === "line") {
    if (s.phase !== "fetching") return s
    var line = event.line && typeof event.line === "object" ? event.line : null
    if (!line || typeof line.step !== "string") return s
    if (line.step === "error") {
      s.phase = "failed"
      s.error = str(line.error, 40) || "INSTALL_FAILED"
      s.failure = ERROR_FAILURE[s.error] || "other"
      s.message = str(line.message, 300)
      s.percent = null
      return s
    }
    if (line.step === "build") {
      s.step = "build"
      s.percent = null
      if (typeof line.line === "string") s.lastLine = str(line.line, 200)
      return s
    }
    if (!(line.step in STEP_END)) return s
    s.step = line.step
    if (s.mode === "source") {
      s.percent = line.step === "done" ? 100 : null
    } else if (line.step === "download" && typeof line.percent === "number") {
      var start = STEP_END.start
      var p = Math.max(0, Math.min(100, line.percent))
      s.percent = Math.round(start + (STEP_END.download - start) * p / 100)
    } else {
      s.percent = STEP_END[line.step]
    }
    if (line.step === "done") {
      s.phase = "ready"
      s.installed = versionOrNull(line.version) || s.installed
      s.percent = 100
    }
    return s
  }

  if (event.type === "exit") {
    if (s.phase !== "fetching") return s
    // An exit without a done or error line (killed, crashed): never claim success.
    s.phase = "failed"
    s.failure = "other"
    s.error = event.code === 0 ? "NO_RESULT" : "INSTALL_FAILED"
    s.percent = null
    return s
  }

  return s
}

// What the panel shows instead of the tabs, or null when the tabs are shown.
// `restartNeeded` and `browserMissing` come from Service.qml.
function view(state, opts) {
  var s = state || initial()
  var o = opts || {}
  if (o.restartNeeded) return { screen: "restart", titleKey: "setup.restart.title", bodyKey: "setup.restart.body", action: "copyRestart", actionKey: "action.copyCommand", command: "omarchy restart shell" }
  switch (s.phase) {
  case "checking":
    return { screen: "checking", titleKey: "setup.checking.title", bodyKey: "", action: "", actionKey: "" }
  case "absent":
    return { screen: "fresh", titleKey: "setup.fresh.title", bodyKey: "setup.fresh.body", action: "install", actionKey: "action.setUp", megabytes: megabytes(s.bytes) }
  case "unsupported":
    return { screen: "unsupported", titleKey: "setup.unsupported.title", bodyKey: s.sourceBuild ? "setup.unsupported.body" : "setup.unsupported.noRust", action: s.sourceBuild ? "source" : "", actionKey: s.sourceBuild ? "action.buildHere" : "" }
  case "fetching":
    return { screen: "progress", titleKey: s.mode === "source" ? "setup.building.title" : (s.mode === "update" ? "setup.updating.title" : "setup.installing.title"), bodyKey: "step." + s.step, action: "", actionKey: "", percent: s.percent, lastLine: s.lastLine }
  case "failed":
    if (s.failure === "checksum") return { screen: "failed", titleKey: "setup.checksum.title", bodyKey: "setup.checksum.body", action: retryAction(s), actionKey: "action.tryAgain", detail: s.error }
    if (s.failure === "download") return { screen: "failed", titleKey: "setup.download.title", bodyKey: "setup.download.body", action: retryAction(s), actionKey: "action.tryAgain", detail: s.error }
    if (s.failure === "build") return { screen: "failed", titleKey: "setup.build.title", bodyKey: "setup.build.body", action: "source", actionKey: "action.tryAgain", detail: s.message || s.error }
    if (s.failure === "unsupported") return { screen: "unsupported", titleKey: "setup.unsupported.title", bodyKey: s.sourceBuild ? "setup.unsupported.body" : "setup.unsupported.noRust", action: s.sourceBuild ? "source" : "", actionKey: s.sourceBuild ? "action.buildHere" : "" }
    return { screen: "failed", titleKey: "setup.other.title", bodyKey: "setup.other.body", action: retryAction(s), actionKey: "action.tryAgain", detail: s.message || s.error }
  default:
    return null
  }
}

function retryAction(s) {
  if (s.mode === "source") return "source"
  return s.installed ? "update" : "install"
}

function megabytes(bytes) {
  if (typeof bytes !== "number" || bytes <= 0) return 0
  return Math.max(1, Math.round(bytes / (1024 * 1024)))
}

// True when a runtime binary is installed and may be started.
function runnable(state) {
  var s = state || initial()
  return !!s.installed && (s.phase === "ready" || s.phase === "update-ready" || (s.phase === "failed" && !!s.installed) || (s.phase === "unsupported" && !!s.installed))
}

if (typeof module !== "undefined") {
  module.exports = {
    PHASES: PHASES,
    STEP_END: STEP_END,
    initial: initial,
    reduce: reduce,
    view: view,
    megabytes: megabytes,
    runnable: runnable
  }
}
