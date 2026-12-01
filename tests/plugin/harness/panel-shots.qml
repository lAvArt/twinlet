// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick
import Quickshell
import qs.Commons as Commons

// Screenshots of the real Panel.qml (Serial and Devices tabs) for the
// before/after record in docs/qa/out/ui/. Run only by
// tests/plugin/panel-shots.sh, offscreen, in a sandbox whose Omarchy theme
// (colors.toml) the script chooses. The panel's content is drawn into an
// offscreen window (no compositor, nothing on the desktop) and grabbed with
// grabToImage. The scenes from tests/fixtures/ui/scenes.json arrive as the
// daemon's notifications would; no serial port is opened.
ShellRoot {
  id: root

  readonly property string pluginDir: Quickshell.env("TWINLET_TEST_PLUGIN") || ""
  readonly property string outDir: Quickshell.env("TWINLET_SHOT_OUT") || ""
  readonly property string prefix: Quickshell.env("TWINLET_SHOT_PREFIX") || "shot"
  readonly property var scenes: JSON.parse(Quickshell.env("TWINLET_SHOT_SCENES") || "{}")
  property var service: null
  property var panel: null
  property var target: null
  property int ticks: 0
  property int step: 0
  property bool busy: false
  property var queue: []

  function out(tag, obj) { console.log("TWINLET-SHOT " + tag + " " + JSON.stringify(obj)) }
  function feed(method, params) { root.service.onLine(JSON.stringify({ jsonrpc: "2.0", method: method, params: params })) }

  function findShot(item) {
    if (!item) return null
    if (item.objectName === "twinlet-shot-panel") return item
    var kids = item.children || []
    for (var i = 0; i < kids.length; i++) { var f = findShot(kids[i]); if (f) return f }
    return null
  }

  function grab(name) {
    root.busy = true
    var t = root.target
    var h = Math.max(200, Math.min(1700, Math.ceil(t.contentHeight)))
    t.height = h
    Qt.callLater(function() {
      t.grabToImage(function(result) {
        var file = root.outDir + "/" + root.prefix + "-" + name + ".png"
        var ok = result.saveToFile(file)
        root.out("saved", { file: file, ok: ok, height: h })
        root.busy = false
      }, Qt.size(t.width, h))
    })
  }

  Component {
    id: hostComponent
    QtObject { property var service: null }
  }

  FloatingWindow {
    id: win
    implicitWidth: 640
    implicitHeight: 1800
    visible: true
    color: Commons.Color.background
    Item { id: anchor; width: 600; height: 1700 }
  }

  Component.onCompleted: {
    var sc = Qt.createComponent("file://" + root.pluginDir + "/Service.qml", Component.PreferSynchronous)
    if (sc.status !== Component.Ready) { out("load-error", { what: "Service", error: sc.errorString() }); Qt.quit(); return }
    root.service = sc.createObject(null)
    root.service.manifest = { id: "io.github.lavart.twinlet", version: "0.1.0" }
    var host = hostComponent.createObject(root, { service: root.service })
    var pc = Qt.createComponent("file://" + root.pluginDir + "/Panel.qml", Component.PreferSynchronous)
    if (pc.status !== Component.Ready) { out("load-error", { what: "Panel", error: pc.errorString() }); Qt.quit(); return }
    root.panel = pc.createObject(anchor, { hostWidget: host, anchorItem: anchor })
    root.target = root.findShot(anchor)
    out("loaded", { target: !!root.target })
  }

  Timer {
    interval: 100
    repeat: true
    running: true
    onTriggered: {
      root.ticks++
      var s = root.service, p = root.panel
      if (!s || !p || !root.target) return
      if (root.ticks > 400) { root.out("timeout", { daemon: s.daemon, step: root.step }); Qt.quit(); return }
      if (s.daemon !== "connected" || root.busy) return
      if (root.step === 0 && root.ticks > 12) {
        var now = Date.now()
        // The mock's own answers first, then the scene on top of them.
        s.approvals = []
        var devs = root.scenes.devices || []
        for (var i = 0; i < devs.length; i++) {
          var d = JSON.parse(JSON.stringify(devs[i]))
          d.last_seen = now + d.last_seen_dt
          delete d.last_seen_dt
          root.feed("device.changed", { device: d })
        }
        root.feed("telemetry.sample", { samples: (root.scenes.samples || []).map(function(x) { return { device_id: x.device_id, metric: x.metric, ts: now + x.dt, value: x.value } }) })
        s.contexts = root.scenes.contexts || []
        s.contextSummaries = root.scenes.summaries || {}
        if (s.rules !== undefined) s.rules = root.scenes.rules || []
        if (s.status) { var st = JSON.parse(JSON.stringify(s.status)); st.counts = st.counts || {}; st.counts.rules_triggered = 2; s.status = st }
        root.feed("serial.ports_changed", { ports: root.scenes.ports || [] })
        var lines = root.scenes.lines || {}
        for (var port in lines) {
          s.clearSerial(port)
          root.feed("serial.line", { port: port, lines: lines[port].map(function(l, n) { return { seq: n + 1, ts: now + l.dt, dir: l.dir, text: l.text } }) })
        }
        root.step = 1
      } else if (root.step === 1 && root.ticks > 18) {
        p.setTab(1)
        p.selectPort("/dev/ttyACM0")
        if (typeof p.setPortExpanded === "function") p.setPortExpanded("/dev/ttyACM0", false)
        root.step = 2
      } else if (root.step === 2 && root.ticks > 22) {
        root.grab("serial-open"); root.step = 3
      } else if (root.step === 3) {
        p.selectPort("/dev/ttyUSB0")
        if (typeof p.setPortExpanded === "function") p.setPortExpanded("/dev/ttyUSB0", true)
        root.step = 4; root.ticks = 100
      } else if (root.step === 4 && root.ticks > 104) {
        root.grab("serial-no-access"); root.step = 5
      } else if (root.step === 5) {
        if (typeof p.setPortExpanded === "function") p.setPortExpanded("/dev/ttyUSB0", false)
        p.selectPort("/dev/ttyACM1")
        if (typeof p.setPortExpanded === "function") p.setPortExpanded("/dev/ttyACM1", true)
        root.step = 6; root.ticks = 120
      } else if (root.step === 6 && root.ticks > 124) {
        root.grab("serial-which-board"); root.step = 7
      } else if (root.step === 7) {
        root.feed("serial.ports_changed", { ports: [] })
        s.ports = []
        p.selectPort("")
        root.step = 8; root.ticks = 140
      } else if (root.step === 8 && root.ticks > 144) {
        root.grab("serial-empty"); root.step = 9
      } else if (root.step === 9) {
        p.setTab(0)
        root.step = 10; root.ticks = 160
      } else if (root.step === 10 && root.ticks > 164) {
        root.grab("devices"); root.step = 11
      } else if (root.step === 11) {
        if (typeof p.setDeviceExpanded === "function") { p.setDeviceExpanded("bench-board", true); p.setContextExpanded("studio", true) }
        else p.detailId = "bench-board"
        root.step = 12; root.ticks = 180
      } else if (root.step === 12 && root.ticks > 184) {
        root.grab("devices-expanded"); root.step = 13
      } else if (root.step === 13) {
        root.out("done", { panelOpened: p.opened })
        Qt.quit()
      }
    }
  }
}
