// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick
import Quickshell
import Quickshell.Io
import "lib/rpc.js" as Rpc
import "lib/setup.js" as Setup
import "lib/model.js" as Model

// Twinlet's headless service. It owns three things and nothing else:
//
//  - the runtime's setup state (absent → fetching → ready → update-ready),
//    read from `bin/twinlet-bootstrap --status`. Loading the plugin downloads
//    nothing: a download starts only when the person presses Set up or Update
//    in the panel (or calls the `setup` IPC function themselves);
//  - the `twinlet daemon` process: started when a runtime is installed and no
//    daemon answers yet, and stopped when this service goes away;
//  - one control-socket connection to the daemon (JSON-RPC, one message per
//    line), which says hello as client "plugin", subscribes to what the panel
//    and bar widget show, and keeps that state here for them to bind to.
//
// It never opens the panel. Attention is the bar widget's mark; desktop
// notifications for approvals are the daemon's job.
Item {
  id: root

  // Injected by omarchy-shell's service loader.
  property var shell: null
  property var manifest: null

  // The version of this QML. `omarchy plugin update` hands a running shell the
  // new manifest but keeps this code, so a mismatch means "restart the shell".
  // tests/plugin/model-test.js checks it equals manifest.json's version.
  readonly property string codeVersion: "0.1.1"
  readonly property bool restartNeeded: !!manifest && typeof manifest.version === "string" && manifest.version !== codeVersion

  readonly property string pluginDir: Qt.resolvedUrl(".").toString().replace(/^file:\/\//, "").replace(/\/?$/, "/")
  readonly property var paths: Model.paths({
    HOME: Quickshell.env("HOME") || "",
    TWINLET_HOME: Quickshell.env("TWINLET_HOME") || "",
    XDG_DATA_HOME: Quickshell.env("XDG_DATA_HOME") || "",
    XDG_STATE_HOME: Quickshell.env("XDG_STATE_HOME") || "",
    XDG_RUNTIME_DIR: Quickshell.env("XDG_RUNTIME_DIR") || ""
  })

  // ---- State the bar widget and the panel bind to ------------------------

  property var setup: Setup.initial()
  readonly property var setupView: Setup.view(setup, { restartNeeded: restartNeeded })
  // stopped | starting | connected | failed | incompatible
  property string daemon: "stopped"
  property string daemonVersion: ""
  property var status: null
  property var devices: []
  property var latest: ({})
  property var contexts: []
  property var contextSummaries: ({})
  // Rules, for the devices and contexts that need a look (a triggered rule).
  property var rules: []
  property var ports: []
  property string serialAccess: "no_ports"
  property string serialFix: ""
  // port -> lines. Mutated in place (it changes many times a second);
  // serialRevision tells bindings to read it again.
  property var serialLines: ({})
  property int serialRevision: 0
  property var approvals: []
  property var approvalMethods: ({})
  property var events: []
  // job_id -> latest job.progress params, kept a few seconds after done.
  property var jobs: ({})
  // The last failed action the panel asked for: { action, code, message, hint }.
  property var lastError: null
  property bool browserMissing: false
  property string usbAccessNote: ""

  readonly property int online: Model.onlineCount(devices)
  readonly property int pendingApprovals: approvals.length
  readonly property int rulesTriggered: status && status.counts && typeof status.counts.rules_triggered === "number" ? status.counts.rules_triggered : 0
  readonly property bool firstRun: daemon === "connected" && devices.length === 0
  readonly property var attention: status && Array.isArray(status.attention) ? status.attention.slice(0, 3).map(function(a) { return Model.clean(a, 160) }) : []
  readonly property var barInput: ({
    approvals: pendingApprovals,
    rulesTriggered: rulesTriggered,
    phase: setup.phase,
    restartNeeded: restartNeeded,
    daemon: daemon,
    online: online
  })

  // Real boards and their connection states, as the studio's top bar shows them (lib/model.js boardConnections;
  // studio/lib/connection.js). Read from the devices, the ports and the serial lines kept above; recomputed every
  // second while connected (the silent and printing windows are times) and when ports or devices change.
  // portOpenedAt: port -> when this service first saw it open (the contract has no opened_at yet).
  property var portOpenedAt: ({})
  property var boards: []
  readonly property var boardBar: Model.barModel(boards, Model.simSummary(devices), 2)
  function updateBoards() {
    var next = daemon === "connected" ? Model.boardConnections(devices, ports, serialLines, Date.now(), { openedAt: portOpenedAt }) : []
    if (JSON.stringify(next) !== JSON.stringify(boards)) boards = next
  }
  onDevicesChanged: updateBoards()
  onPortsChanged: {
    portOpenedAt = Model.trackOpenedAt(portOpenedAt, ports, Date.now())
    updateBoards()
  }
  onDaemonChanged: updateBoards()

  function log(m) { console.log("[twinlet] " + m) }

  // ---- Runtime setup ----------------------------------------------------

  function checkRuntime() {
    if (statusProc.running) return
    statusProc.running = true
  }

  function onStatusText(text) {
    var parsed = null
    try { parsed = JSON.parse(String(text || "").trim().split("\n").pop()) } catch (e) { parsed = null }
    setup = Setup.reduce(setup, { type: "status", status: parsed || {} })
    if (Setup.runnable(setup) && daemon !== "connected") scheduleConnect(50)
  }

  // mode: install | update | source. Only ever called from a click (or IPC).
  function runSetup(mode) {
    if (bootProc.running || setup.phase === "fetching") return
    var m = mode || (setup.phase === "update-ready" ? "update" : (setup.phase === "unsupported" ? "source" : "install"))
    setup = Setup.reduce(setup, { type: "begin", mode: m })
    bootProc.command = m === "source"
      ? ["bash", root.pluginDir + "bin/twinlet-bootstrap", "--from-source"]
      : ["bash", root.pluginDir + "bin/twinlet-bootstrap"]
    bootProc.running = true
  }

  function onBootLine(line) {
    var s = String(line || "")
    if (s.length > 4096) return
    var obj = null
    try { obj = JSON.parse(s) } catch (e) { return }
    var wasFetching = setup.phase === "fetching"
    setup = Setup.reduce(setup, { type: "line", line: obj })
    if (wasFetching && setup.phase === "ready") afterInstall(setup.mode)
  }

  function onBootExited(code) {
    setup = Setup.reduce(setup, { type: "exit", code: code })
    checkRuntime()
  }

  // A new runtime is in place: an update stops the old daemon first, then the
  // normal connect path starts the new one.
  // After an update the old daemon may take a moment to exit; until a daemon
  // reports the new version, a connection to the old one is dropped and retried.
  property string expectVersion: ""
  property int versionRetries: 0

  function afterInstall(mode) {
    restarts = []
    if (mode === "update" || mode === "source") {
      expectVersion = setup.installed || ""
      versionRetries = 0
      stopDaemon()
      scheduleConnect(900)
    } else {
      scheduleConnect(50)
    }
  }

  // ---- The daemon process -----------------------------------------------

  // Start times of recent daemon launches; more than three in a minute means
  // it keeps dying, and the panel says so instead of looping.
  property var restarts: []
  property bool stopping: false

  function startDaemon() {
    if (daemonProc.running || stopping) return
    var now = Date.now()
    restarts = restarts.filter(function(t) { return now - t < 60000 }).concat([now])
    if (restarts.length > 3) {
      daemon = "failed"
      log("daemon keeps exiting; not starting it again until asked")
      return
    }
    daemon = "starting"
    daemonProc.running = true
  }

  function stopDaemon() {
    helloDone = false
    if (sock.connected) sock.connected = false
    if (daemonProc.running) daemonProc.running = false
    Quickshell.execDetached(["bash", "-c", Model.stopDaemonScript()])
  }

  // "Start it" in the panel.
  function startManually() {
    restarts = []
    connectAttempts = 0
    if (daemon === "failed" || daemon === "stopped") daemon = "starting"
    checkRuntime()
    scheduleConnect(50)
  }

  // ---- The control socket -------------------------------------------------

  property int nextId: 1
  property var pending: ({})
  property bool helloDone: false
  property int connectAttempts: 0
  property var sampleQueue: []

  function scheduleConnect(ms) {
    connectTimer.interval = ms
    connectTimer.restart()
  }

  function tryConnect() {
    if (stopping || sock.connected || !Setup.runnable(setup)) return
    if (daemon !== "connected" && daemon !== "failed") daemon = "starting"
    // Reset first: a socket whose last attempt failed only retries on a change.
    sock.connected = false
    sock.connected = true
  }

  function onSocketError() {
    if (stopping || sock.connected) return
    // Nothing listening yet: start the daemon once, then keep knocking for
    // about ten seconds while it comes up.
    if (!daemonProc.running && daemon !== "failed") startDaemon()
    connectAttempts++
    if (connectAttempts > 30) {
      daemon = "failed"
      return
    }
    if (daemon !== "failed") scheduleConnect(Math.min(2000, 150 + connectAttempts * 100))
  }

  function onConnected() {
    connectAttempts = 0
    send("hello", Rpc.helloParams(codeVersion), function(result, error) {
      if (error) {
        var info = Rpc.errorInfo(error)
        log("hello refused: " + info.code)
        daemon = info.code === "UNSUPPORTED" ? "incompatible" : "failed"
        sock.connected = false
        return
      }
      daemonVersion = result && typeof result.daemon_version === "string" ? Model.clean(result.daemon_version, 32) : ""
      if (expectVersion !== "" && daemonVersion !== expectVersion && versionRetries < 5) {
        versionRetries++
        log("still the old daemon (" + daemonVersion + "); stopping it again")
        stopDaemon()
        scheduleConnect(800)
        return
      }
      expectVersion = ""
      helloDone = true
      daemon = "connected"
      send("events.subscribe", { topics: Rpc.TOPICS }, null)
      reloadAll()
    })
  }

  function onDisconnected() {
    var cbs = pending
    pending = ({})
    helloDone = false
    for (var id in cbs) {
      try { cbs[id](null, { code: -32000, data: { code: "DAEMON_DOWN", message: "" } }) } catch (e) {}
    }
    if (stopping) return
    if (daemon === "connected") daemon = "starting"
    if (daemon !== "failed" && daemon !== "incompatible") scheduleConnect(400)
  }

  function send(method, params, cb) {
    if (!sock.connected) {
      if (cb) cb(null, { code: -32000, data: { code: "DAEMON_DOWN", message: "" } })
      return
    }
    var id = nextId++
    if (cb) pending[id] = cb
    sock.write(Rpc.encodeRequest(id, method, params))
    sock.flush()
  }

  // The panel's way in. Errors are remembered for the panel to show.
  function call(method, params, cb, action) {
    if (!helloDone) {
      if (cb) cb(null, { code: -32000, data: { code: "DAEMON_DOWN", message: "" } })
      return
    }
    send(method, params, function(result, error) {
      if (error) {
        var info = Rpc.errorInfo(error)
        info.action = action || method
        // A dropped connection is the daemon screen's business, not an error card.
        if (info.code !== "DAEMON_DOWN") lastError = info
        if (info.code === "BROWSER_MISSING") browserMissing = true
      }
      if (cb) cb(result, error)
    })
  }

  function onLine(line) {
    var m = Rpc.parseLine(line)
    if (m.type === "response") {
      var cb = pending[m.id]
      delete pending[m.id]
      if (cb) {
        try { cb(m.error ? null : m.result, m.error || null) } catch (e) { log("callback failed: " + e) }
      }
    } else if (m.type === "notification") {
      onNotification(m.method, m.params)
    }
  }

  function onNotification(method, p) {
    switch (method) {
    case "device.changed":
      if (p.device && typeof p.device.id === "string") devices = Model.upsertById(devices, p.device)
      scheduleStatus()
      break
    case "device.removed":
      devices = Model.removeById(devices, p.device_id)
      scheduleStatus()
      break
    case "telemetry.sample":
      if (Array.isArray(p.samples)) sampleQueue = sampleQueue.concat(p.samples.slice(0, 500))
      if (!sampleTimer.running) sampleTimer.start()
      break
    case "event.new":
      events = Model.prependEvent(events, p.event)
      if (p.event && /^rule_/.test(String(p.event.type))) { scheduleStatus(); loadRules() }
      break
    case "approval.changed":
      if (p.approval && typeof p.approval.id === "string" && typeof p.method === "string") {
        var m = {}
        for (var k in approvalMethods) m[k] = approvalMethods[k]
        m[p.approval.id] = p.method
        approvalMethods = m
      }
      approvals = Model.upsertApproval(approvals, p.approval)
      break
    case "job.progress":
      if (typeof p.job_id === "string") {
        var j = {}
        for (var id in jobs) j[id] = jobs[id]
        j[p.job_id] = p
        jobs = j
        if (p.done) jobSweep.restart()
      }
      break
    case "serial.line":
      appendSerial(p.port, p.lines)
      break
    case "serial.ports_changed":
      setPorts(p.ports, null, null)
      break
    case "sim.changed":
      scheduleStatus()
      break
    case "context.changed":
      if (p.what === "rules") loadRules()
      else loadContexts()
      break
    }
  }

  // ---- Loading -----------------------------------------------------------

  function reloadAll() {
    refreshStatus()
    send("device.list", {}, function(r) { if (r && Array.isArray(r.devices)) devices = r.devices.slice(0, Model.LIMITS.devices) })
    send("telemetry.latest", {}, function(r) { if (r && Array.isArray(r.samples)) latest = Model.applySamples({}, r.samples) })
    send("serial.ports", {}, function(r) { if (r) setPorts(r.ports, r.access, r.fix) })
    send("approval.list", {}, function(r) { if (r && Array.isArray(r.approvals)) approvals = r.approvals.filter(function(a) { return a && a.state === "pending" }) })
    send("event.list", { limit: 50 }, function(r) { if (r && Array.isArray(r.events)) events = r.events.slice(0, Model.LIMITS.events) })
    loadContexts()
    loadRules()
  }

  function loadRules() {
    send("rule.list", {}, function(r) { if (r && Array.isArray(r.rules)) rules = r.rules.slice(0, 200) })
  }

  function refreshStatus() {
    send("system.status", {}, function(r) { if (r) status = r })
  }

  function scheduleStatus() { if (!statusThrottle.running) statusThrottle.start() }

  function loadContexts() {
    send("context.list", {}, function(r) {
      if (!r || !Array.isArray(r.contexts)) return
      contexts = r.contexts.slice(0, Model.LIMITS.contexts)
      loadSummaries()
    })
  }

  function loadSummaries() {
    for (var i = 0; i < contexts.length; i++) {
      (function(id) {
        send("context.summary", { context_id: id }, function(r) {
          if (!r) return
          var next = {}
          for (var k in contextSummaries) next[k] = contextSummaries[k]
          next[id] = r
          contextSummaries = next
        })
      })(contexts[i].id)
    }
  }

  function setPorts(list, access, fix) {
    // A port that vanishes while open stays as "away": boards with built-in USB
    // drop off the bus on reset and upload, and the monitor keeps their lines.
    ports = Model.mergePorts(ports, Array.isArray(list) ? list.slice(0, Model.LIMITS.ports) : [], function(port) {
      return !!serialLines[port] && serialLines[port].length > 0
    }).slice(0, Model.LIMITS.ports)
    if (access === "ok" || access === "denied" || access === "no_ports") {
      serialAccess = access
    } else {
      // serial.ports_changed carries no summary; derive it the same way.
      var denied = false
      var present = 0
      for (var i = 0; i < ports.length; i++) {
        if (!ports[i] || ports[i].away) continue
        present++
        if (ports[i].access === "denied") denied = true
      }
      serialAccess = present === 0 ? "no_ports" : (denied ? "denied" : "ok")
    }
    if (fix !== null && fix !== undefined) serialFix = Model.clean(fix, 300)
    else if (access) serialFix = ""
  }

  function appendSerial(port, lines) {
    if (typeof port !== "string" || !Array.isArray(lines)) return
    serialLines[port] = Model.appendLines(serialLines[port] || [], lines)
    serialRevision++
  }

  // Fills a port's buffer from the daemon's ring (what was printed before the
  // panel looked, or before the shell started).
  function backfill(port) {
    call("serial.read", { port: port, max_lines: 500 }, function(r) { if (r && Array.isArray(r.lines)) appendSerial(port, r.lines) }, "serial.read")
  }

  // ---- Actions the panel offers --------------------------------------------

  function openStudio(view) {
    if (!helloDone) return
    call("studio.open", view ? { view: String(view) } : {}, function(r) { if (r) browserMissing = false }, "studio.open")
  }

  function createSimulatedDevice() {
    call("sim.create", { preset: "climate" }, null, "sim.create")
  }

  function sendCommand(deviceId, name, cb) {
    call("command.send", { device_id: String(deviceId), name: String(name) }, cb || null, "command.send")
  }

  // A command with arguments (an on/off switch in the panel). The panel words a failure itself (lib/model.js
  // commandProblem), so it is not also put up as the last-error card.
  function sendCommandArgs(deviceId, name, args, cb) {
    if (!helloDone) { if (cb) cb(null, { code: -32000, data: { code: "DAEMON_UNAVAILABLE", message: "" } }); return }
    send("command.send", { device_id: String(deviceId), name: String(name), args: args || {} }, cb || null)
  }

  // Context membership: add devices by hand, or take one out; the list is read again afterwards.
  function assignMembers(contextId, deviceIds, cb) {
    var members = []
    for (var i = 0; i < deviceIds.length; i++) members.push({ device_id: String(deviceIds[i]) })
    call("context.assign", { context_id: String(contextId), members: members }, function(r, e) { if (r) loadContexts(); if (cb) cb(r, e) }, "context.assign")
  }

  function unassignMember(contextId, deviceId, cb) {
    call("context.unassign", { context_id: String(contextId), device_ids: [String(deviceId)] }, function(r, e) { if (r) loadContexts(); if (cb) cb(r, e) }, "context.unassign")
  }

  function openPort(port, baud, reset) {
    var p = { port: String(port) }
    if (baud) p.baud = baud
    if (reset) p.reset = true
    call("serial.open", p, function(r) { if (r) { backfill(port); send("serial.ports", {}, function(s) { if (s) setPorts(s.ports, s.access, s.fix) }) } }, "serial.open")
  }

  function closePort(port) {
    call("serial.close", { port: String(port) }, null, "serial.close")
  }

  // Reset = reopen with a DTR/RTS pulse, so the board prints its boot messages.
  function resetPort(port, baud) {
    call("serial.close", { port: String(port) }, function() { root.openPort(port, baud, true) }, "serial.close")
  }

  // A person typing in the panel is the approval (05-ux.md); the daemon decides.
  function sendSerial(port, text, ending, cb) {
    call("serial.write", Model.writeParams(port, text, ending), cb || null, "serial.write")
  }

  function clearSerial(port) {
    serialLines[port] = []
    serialRevision++
  }

  function adoptPort(port, name, cb) {
    var p = { port: String(port), bridge: { format: "auto" } }
    var n = Model.clean(name, 60).trim()
    if (n) p.name = n
    call("serial.adopt", p, cb || null, "serial.adopt")
  }

  function identifyBoard(port, cb) {
    call("board.identify", { port: String(port), probe: "passive" }, function(r, err) {
      if (r && typeof r.fqbn === "string" && r.fqbn) setBoard(port, r.fqbn)
      if (cb) cb(r, err)
    }, "board.identify")
  }

  // The board a person chose for this adapter; the daemon keeps it by USB
  // serial number (studio, panel and agents share it). null forgets it.
  function setBoard(port, fqbn) {
    call("serial.set_board", { port: String(port), fqbn: fqbn ? String(fqbn) : null }, function(r) {
      if (!r) return
      var got = r.port && r.port.port === port ? r.port : null
      var next = []
      for (var i = 0; i < ports.length; i++) {
        var p = ports[i]
        if (p && p.port === port) {
          var copy = {}
          for (var k in p) copy[k] = p[k]
          if (got) for (var g in got) copy[g] = got[g]
          copy.board = got && got.board !== undefined ? got.board : (fqbn || null)
          next.push(copy)
        } else next.push(p)
      }
      ports = next
    }, "serial.set_board")
  }

  // The newest few log lines of one device, for its unfolded row.
  function deviceLogs(deviceId, cb) {
    call("device.logs", { device_id: String(deviceId), limit: 3 }, function(r) { if (cb) cb(r && Array.isArray(r.entries) ? r.entries : []) }, "device.logs")
  }

  // The daemon runs the one pkexec command from contracts/project.json; the
  // system's own password prompt is the approval.
  function requestUsbAccess(method) {
    usbAccessNote = ""
    call("serial.request_access", { method: method === "group" ? "group" : "udev" }, function(r, err) {
      if (r && r.access === "denied") usbAccessNote = "cancelled"
      send("serial.ports", {}, function(s) { if (s) setPorts(s.ports, s.access, s.fix) })
    }, "serial.request_access")
  }

  function decide(id, decision, always) {
    var p = { id: String(id), decision: decision === "approve" ? "approve" : "deny" }
    if (always === true) p.always = true
    call("approval.decide", p, function(r) {
      if (r) approvals = Model.removeById(approvals, String(id))
    }, "approval.decide")
  }

  // Copies the agent command, a setup command, or the serial log the person
  // asked to copy. The text goes to wl-copy as one argument (no shell).
  function copyText(text) {
    Quickshell.execDetached(["wl-copy", "--", String(text)])
  }

  function clearError() { lastError = null }

  function refresh() {
    checkRuntime()
    if (helloDone) reloadAll()
    else scheduleConnect(50)
  }

  function ipcStatus() {
    return {
      runtime: setup.phase,
      installed: setup.installed,
      locked: setup.locked,
      restart_needed: restartNeeded,
      daemon: daemon,
      daemon_version: daemonVersion,
      devices: devices.length,
      online: online,
      approvals: pendingApprovals,
      rules_triggered: rulesTriggered,
      serial_access: serialAccess,
      attention: attention
    }
  }

  // ---- Machinery -----------------------------------------------------------

  Process {
    id: statusProc
    command: ["bash", root.pluginDir + "bin/twinlet-bootstrap", "--status"]
    stdout: StdioCollector {
      onStreamFinished: root.onStatusText(text)
    }
  }

  Process {
    id: bootProc
    stdout: SplitParser {
      onRead: data => root.onBootLine(data)
    }
    onExited: (exitCode, exitStatus) => root.onBootExited(exitCode)
  }

  Process {
    id: daemonProc
    command: ["bash", root.pluginDir + "bin/twinlet-run", "daemon"]
    onExited: (exitCode, exitStatus) => {
      root.log("daemon exited (" + exitCode + ")")
      // Another daemon may already hold the lock; the socket tells.
      if (!root.stopping && !sock.connected) root.scheduleConnect(300)
    }
  }

  Socket {
    id: sock
    path: root.paths.socket
    parser: SplitParser {
      onRead: data => root.onLine(data)
    }
    // Only a real connect or a real drop counts: resetting a socket that never
    // connected must not look like a lost connection.
    property bool wasConnected: false
    onConnectionStateChanged: {
      if (connected && !wasConnected) {
        wasConnected = true
        root.onConnected()
      } else if (!connected && wasConnected) {
        wasConnected = false
        root.onDisconnected()
      }
    }
    onError: error => root.onSocketError()
  }

  Timer { id: connectTimer; interval: 400; repeat: false; onTriggered: root.tryConnect() }
  Timer { id: statusThrottle; interval: 600; repeat: false; onTriggered: root.refreshStatus() }

  // Telemetry arrives in bursts; the view is rebuilt at most a few times a second.
  Timer {
    id: sampleTimer
    interval: 300
    repeat: false
    onTriggered: {
      if (root.sampleQueue.length === 0) return
      var q = root.sampleQueue
      root.sampleQueue = []
      root.latest = Model.applySamples(root.latest, q)
    }
  }

  // Finished jobs leave the panel after a moment.
  Timer {
    id: jobSweep
    interval: 5000
    repeat: false
    onTriggered: {
      var j = {}
      for (var id in root.jobs) if (!root.jobs[id].done) j[id] = root.jobs[id]
      root.jobs = j
    }
  }

  // Status and context summaries stay fresh while connected; cheap reads.
  Timer {
    interval: 30000
    repeat: true
    running: root.daemon === "connected"
    onTriggered: {
      root.refreshStatus()
      if (root.contexts.length) root.loadSummaries()
    }
  }

  Timer {
    interval: 1000
    repeat: true
    running: root.daemon === "connected"
    onTriggered: root.updateBoards()
  }

  // `omarchy plugin update` replaces runtime.lock.json; "Update ready" follows.
  FileView {
    path: root.pluginDir + "runtime.lock.json"
    watchChanges: true
    printErrors: false
    onFileChanged: {
      reload()
      root.checkRuntime()
    }
  }

  // None of these open the panel.
  IpcHandler {
    target: "twinlet"

    function status(): string { return JSON.stringify(root.ipcStatus()) }
    function setup(): void { root.runSetup("") }
    function openStudio(): void { root.openStudio("") }
    function refresh(): void { root.refresh() }
  }

  Component.onCompleted: checkRuntime()

  // Inline, not through bin/: on removal the plugin folder may already be gone.
  Component.onDestruction: {
    stopping = true
    connectTimer.stop()
    Quickshell.execDetached(["bash", "-c", Model.stopDaemonScript()])
  }
}
