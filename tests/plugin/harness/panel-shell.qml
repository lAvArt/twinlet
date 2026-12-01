// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick
import Quickshell

// Headless check of the real Panel.qml and BarWidget.qml. Run only by
// tests/plugin/panel-test.sh, offscreen in a sandbox, from a temporary config
// folder that maps `qs.Commons` and `qs.Ui` to the installed shell. The panel
// is created closed (its window is never shown and never takes focus); the
// test walks its tabs and states and reports what it drew and every QML
// warning, so binding errors that qmllint cannot see fail the test.
ShellRoot {
  id: root

  readonly property string pluginDir: Quickshell.env("TWINLET_TEST_PLUGIN") || ""
  property var service: null
  property var host: null
  property var panel: null
  property var widget: null
  property int ticks: 0
  property int step: 0

  function out(tag, obj) { console.log("TWINLET-TEST " + tag + " " + JSON.stringify(obj)) }

  // Every Text drawn under an item: its text and format.
  function texts(item, acc) {
    acc = acc || []
    if (!item) return acc
    if (item.visible === false) return acc
    if (typeof item.textFormat === "number" && typeof item.text === "string" && item.text !== "")
      acc.push({ text: item.text, plain: item.textFormat === Text.PlainText })
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) texts(kids[i], acc)
    if (item.contentItem && item.contentItem !== item) texts(item.contentItem, acc)
    return acc
  }

  // A stand-in for the bar widget: the panel only reads `service` from it.
  Component {
    id: hostComponent
    QtObject { property var service: null }
  }
  Item { id: anchor; width: 20; height: 20 }

  Component.onCompleted: {
    var sc = Qt.createComponent("file://" + root.pluginDir + "/Service.qml", Component.PreferSynchronous)
    if (sc.status !== Component.Ready) { out("load-error", { what: "Service", error: sc.errorString() }); Qt.quit(); return }
    root.service = sc.createObject(null)
    root.service.manifest = { id: "io.github.lavart.twinlet", version: "0.1.0" }
    root.host = hostComponent.createObject(root, { service: root.service })

    var pc = Qt.createComponent("file://" + root.pluginDir + "/Panel.qml", Component.PreferSynchronous)
    if (pc.status !== Component.Ready) { out("load-error", { what: "Panel", error: pc.errorString() }); Qt.quit(); return }
    root.panel = pc.createObject(anchor, { hostWidget: root.host, anchorItem: anchor })
    if (!root.panel) { out("load-error", { what: "Panel", error: "createObject returned null" }); Qt.quit(); return }

    var bc = Qt.createComponent("file://" + root.pluginDir + "/BarWidget.qml", Component.PreferSynchronous)
    if (bc.status !== Component.Ready) { out("load-error", { what: "BarWidget", error: bc.errorString() }); Qt.quit(); return }
    root.widget = bc.createObject(anchor, {})
    out("loaded", { panelOpened: root.panel.opened })
  }

  Timer {
    interval: 100
    repeat: true
    running: true
    onTriggered: {
      root.ticks++
      var s = root.service, p = root.panel
      if (!s || !p) return
      if (root.ticks > 200) { root.out("timeout", { daemon: s.daemon }); Qt.quit(); return }
      if (s.daemon !== "connected") return
      if (root.step === 0 && root.ticks > 10) {
        // Hostile strings arrive as the daemon would send them.
        var hostile = "<img src=\"https://example.invalid/t\"><b>Desk</b>"
        var lines = [
          { jsonrpc: "2.0", method: "device.changed", params: { device: { id: "desk", name: hostile, kind: "arduino", simulated: false,
            transport: { type: "tcp" }, status: "online", last_seen: Date.now(), metrics: [{ key: "temp", unit: "C", kind: "number" }],
            commands: [{ name: "identify" }], created_at: 1 } } },
          { jsonrpc: "2.0", method: "telemetry.sample", params: { samples: [{ device_id: "desk", metric: "temp", ts: Date.now(), value: 21.4 }] } },
          { jsonrpc: "2.0", method: "serial.line", params: { port: "/dev/ttyACM0", lines: [{ seq: 1, ts: Date.now(), dir: "rx", text: "<i>boot</i> temp=21" }] } },
          { jsonrpc: "2.0", method: "approval.changed", params: { method: "command.send", approval: { id: "ap_aaaaaaaaaaaa", mode: "desktop",
            summary: "Send command \"identify\" to " + hostile, effects: ["It blinks"], expires_at: Date.now() + 120000, state: "pending" } } },
          { jsonrpc: "2.0", method: "event.new", params: { event: { id: 7, ts: Date.now(), type: "rule_triggered", message: "<u>Studio</u> is too warm" } } }
        ]
        for (var i = 0; i < lines.length; i++) s.onLine(JSON.stringify(lines[i]))
        root.step = 1
      } else if (root.step === 1 && root.ticks > 16) {
        p.tab = 0
        root.out("devices", { tab: p.tab, showTabs: p.showTabs, opened: p.opened, texts: root.texts(p) })
        p.setDeviceExpanded("desk", true)
        root.step = 2
      } else if (root.step === 2 && root.ticks > 19) {
        root.out("detail", { texts: root.texts(p), expanded: p.isDeviceExpanded("desk") })
        p.setDeviceExpanded("desk", false)
        p.setTab(1)
        p.selectPort("/dev/ttyACM0")
        p.setPortExpanded("/dev/ttyACM0", true)
        p.setPortExpanded("/dev/ttyUSB0", true)
        root.step = 3
      } else if (root.step === 3 && root.ticks > 23) {
        root.out("serial", { tab: p.tab, texts: root.texts(p) })
        p.setTab(2)
        root.step = 4
      } else if (root.step === 4 && root.ticks > 26) {
        root.out("activity", { tab: p.tab, texts: root.texts(p) })
        // The setup screens, by feeding the service the states the bootstrap reports.
        s.setup = { phase: "absent", mode: "", arch: "x86_64", installed: null, locked: "0.1.0", bytes: 9437184, sourceBuild: false, percent: null, step: "", failure: "", error: "", message: "", lastLine: "" }
        root.step = 5
      } else if (root.step === 5 && root.ticks > 29) {
        root.out("setup-fresh", { showTabs: p.showTabs, texts: root.texts(p) })
        s.setup = { phase: "fetching", mode: "install", arch: "x86_64", installed: null, locked: "0.1.0", bytes: 9437184, sourceBuild: false, percent: 47, step: "download", failure: "", error: "", message: "", lastLine: "" }
        root.step = 6
      } else if (root.step === 6 && root.ticks > 32) {
        root.out("setup-progress", { texts: root.texts(p) })
        s.setup = { phase: "failed", mode: "install", arch: "x86_64", installed: null, locked: "0.1.0", bytes: 9437184, sourceBuild: false, percent: null, step: "verify", failure: "checksum", error: "CHECKSUM_MISMATCH", message: "", lastLine: "" }
        root.step = 7
      } else if (root.step === 7 && root.ticks > 35) {
        root.out("setup-checksum", { texts: root.texts(p) })
        root.out("bar", { label: root.widget.label, mark: root.widget.mark, service: !!root.widget.service })
        root.out("done", { panelOpened: p.opened })
        Qt.quit()
      }
    }
  }
}
