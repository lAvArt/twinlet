// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick
import Quickshell

// A headless Quickshell config that loads the plugin's Service.qml exactly as
// omarchy-shell would (a manifest object injected, no parent window) and
// reports its state. Run only by tests/plugin/service-test.sh, offscreen, with
// HOME, XDG folders and TWINLET_HOME pointing into a temporary sandbox. It
// creates no window and never opens the panel.
//
// TWINLET_TEST_PLUGIN  the plugin folder to load Service.qml from
// TWINLET_TEST_MODE    connect | absent | daemon-fails
ShellRoot {
  id: root

  readonly property string pluginDir: Quickshell.env("TWINLET_TEST_PLUGIN") || ""
  readonly property string mode: Quickshell.env("TWINLET_TEST_MODE") || "connect"
  property var service: null
  property int ticks: 0
  property bool acted: false
  property var log: []

  function out(tag, obj) { console.log("TWINLET-TEST " + tag + " " + JSON.stringify(obj)) }

  function snapshot() {
    var s = root.service
    var lines = 0
    for (var p in s.serialLines) lines += s.serialLines[p].length
    return {
      phase: s.setup.phase,
      installed: s.setup.installed,
      screen: s.setupView ? s.setupView.screen : null,
      daemon: s.daemon,
      daemonVersion: s.daemonVersion,
      devices: s.devices.length,
      online: s.online,
      ports: s.ports.length,
      serialAccess: s.serialAccess,
      serialLines: lines,
      approvals: s.pendingApprovals,
      approvalMethods: Object.keys(s.approvalMethods).length,
      events: s.events.length,
      contexts: s.contexts.length,
      latestDevices: Object.keys(s.latest).length,
      jobs: Object.keys(s.jobs).length,
      statusLoaded: !!s.status,
      lastError: s.lastError,
      restartNeeded: s.restartNeeded,
      barInput: s.barInput,
      ipc: s.ipcStatus()
    }
  }

  Component.onCompleted: {
    var comp = Qt.createComponent("file://" + root.pluginDir + "/Service.qml", Component.PreferSynchronous)
    if (comp.status !== Component.Ready) {
      out("load-error", { error: comp.errorString() })
      Qt.quit()
      return
    }
    root.service = comp.createObject(null)
    if (!root.service) { out("load-error", { error: "createObject returned null" }); Qt.quit(); return }
    // As omarchy-shell's service loader does: the public manifest.
    root.service.manifest = { id: "io.github.lavart.twinlet", version: "0.1.0" }
    out("loaded", { pluginDir: root.service.pluginDir, socket: root.service.paths.socket })
  }

  Timer {
    interval: 100
    repeat: true
    running: true
    onTriggered: {
      root.ticks++
      var s = root.service
      if (!s) return
      if (root.mode === "connect") {
        if (s.daemon === "connected" && !root.acted && root.ticks > 15) {
          root.acted = true
          root.out("connected", root.snapshot())
          // Notifications as the daemon sends them (mock-control's canned ones
          // carry empty arrays), through the same line handler.
          var device = { id: "desk-sensor", name: "<b>Desk</b> sensor", kind: "arduino", simulated: false,
            transport: { type: "serial", port: "/dev/ttyACM0" }, status: "online", last_seen: Date.now(),
            metrics: [{ key: "temp", unit: "C", kind: "number" }], commands: [{ name: "led", args: { on: "bool" } }, { name: "identify" }],
            created_at: 1 }
          var lines = [
            { jsonrpc: "2.0", method: "device.changed", params: { device: device } },
            { jsonrpc: "2.0", method: "telemetry.sample", params: { samples: [{ device_id: "desk-sensor", metric: "temp", ts: Date.now(), value: 21.4 }] } },
            { jsonrpc: "2.0", method: "serial.line", params: { port: "/dev/ttyACM0", lines: [
              { seq: 1, ts: 1, dir: "rx", text: "temp=21.4 hum=40" }, { seq: 2, ts: 2, dir: "info", text: "released for upload" }] } },
            { jsonrpc: "2.0", method: "approval.changed", params: { method: "command.send", approval: {
              id: "ap_k3m9x2p7q1zt", mode: "desktop", summary: "Send command \"led\" to Desk sensor", effects: ["Desk sensor runs the command immediately"],
              expires_at: Date.now() + 120000, state: "pending" } } },
            { jsonrpc: "2.0", method: "event.new", params: { event: { id: 99, ts: Date.now(), type: "device_online", device_id: "desk-sensor", message: "Desk sensor came online" } } },
            { jsonrpc: "2.0", method: "job.progress", params: { job_id: "job_000000000001", kind: "compile", phase: "compiling", percent: 40, done: false } }
          ]
          for (var i = 0; i < lines.length; i++) s.onLine(JSON.stringify(lines[i]))
          // An invalid line and an oversized one are ignored, not fatal.
          s.onLine("{not json")
          s.onLine("x".repeat(1100000))
          // The panel's actions, against mock-control (which touches no hardware).
        }
        if (root.acted && root.ticks === 30) {
          s.openStudio("")
          s.openPort("/dev/ttyACM0", 115200, false)
          s.sendSerial("/dev/ttyACM0", "help", "crlf")
          s.createSimulatedDevice()
          s.decide("ap_k3m9x2p7q1zt", "deny", false)
        }
        if (root.acted && root.ticks === 25) root.out("notified", root.snapshot())
        if (root.acted && root.ticks > 45) {
          root.out("after-actions", root.snapshot())
          Qt.quit()
        }
        if (root.ticks > 120) { root.out("timeout", root.snapshot()); Qt.quit() }
      } else if (root.mode === "absent") {
        if (root.ticks === 25) {
          root.out("absent", root.snapshot())
          Qt.quit()
        }
      } else if (root.mode === "daemon-fails") {
        if (s.daemon === "failed" || s.daemon === "connected" || root.ticks > 250) {
          root.out("daemon", root.snapshot())
          Qt.quit()
        }
      }
    }
  }
}
