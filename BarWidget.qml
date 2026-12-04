// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "lib/model.js" as Model
import "panel"

// "⌁ 3": the Twinlet glyph and the number of devices online, plus at most one
// mark by priority: ! approval waiting, ▲ a rule is triggered, ↓ setup or
// update ready, × a problem. With a real board, one more glyph: the most urgent
// board's connection state (lib/model.js CONN_STATES, the studio's top bar; the
// shape says it, the shell's colour only reinforces it). Left click opens the
// panel, right click opens the studio, middle click does nothing. The panel
// never opens by itself.
BarWidget {
  id: root
  moduleName: "io.github.lavart.twinlet"

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // The plugin's own service, through the bar's scoped shell facade (a plugin
  // may look up only its own service).
  property var service: null
  function resolveService() {
    var s = root.bar && root.bar.shell && typeof root.bar.shell.serviceFor === "function"
      ? root.bar.shell.serviceFor("io.github.lavart.twinlet") : null
    if (s !== root.service) root.service = s
    if (!s) resolveTimer.restart()
  }
  Timer { id: resolveTimer; interval: 1500; repeat: false; onTriggered: root.resolveService() }

  readonly property bool showCount: root.setting("showCount", true) !== false
  readonly property var barInput: service ? service.barInput : ({ daemon: "failed", phase: "failed" })
  readonly property var mark: Model.barMark(barInput)
  readonly property string label: Model.barLabel(barInput, showCount)
  readonly property string baseText: root.vertical ? ("⌁" + (root.mark.mark ? "\n" + root.mark.mark : "")) : root.label

  // Real boards, most urgent first (Service.qml boards; simulators count only when there is none).
  readonly property var boards: service && service.daemon === "connected" && Array.isArray(service.boards) ? service.boards : []
  readonly property var topBoard: boards.length ? boards[0] : null
  readonly property bool showBoard: topBoard !== null
  function stateWord(state) { return strings.t("board.state." + state) }
  function boardName(e) {
    var b = Model.boardText(e)
    return b.name || (b.unnamed ? strings.t("boards.unnamed").arg(b.unnamed) : b.port)
  }
  // "Bench board: online (ESP32-C6, ttyACM0)" or "3 boards: 1 silent, 2 online"; with no real board, the simulators.
  readonly property string boardLine: {
    if (!service) return ""
    var b = Model.boardText(boards.length ? boards[0] : null)
    var counts = Model.boardStateCounts(boards).map(function(c) { return strings.t("bar.boardCount").arg(Commons.I18n.formatNumber(c.count)).arg(root.stateWord(c.state)) })
    if (boards.length === 1) {
      return b.detail ? strings.t("bar.board").arg(boardName(boards[0])).arg(stateWord(boards[0].state)).arg(b.detail)
        : strings.t("bar.boardPlain").arg(boardName(boards[0])).arg(stateWord(boards[0].state))
    }
    if (boards.length > 1) {
      return strings.tn("bar.boards", boards.length).arg(Commons.I18n.formatNumber(boards.length)).arg(counts.join(", "))
    }
    var sims = service.boardBar ? service.boardBar.sims : null
    return sims ? strings.tn("bar.sims", sims.count).arg(Commons.I18n.formatNumber(sims.count)) : ""
  }
  // The shell's colour tokens (Commons.Color has foreground, muted, accent and urgent).
  function toneColor(tone) {
    var role = Model.toneRole(tone)
    if (role === "accent") return Commons.Color.accent
    if (role === "urgent") return button.activeColor
    if (role === "muted") return Commons.Color.muted
    return button.foreground
  }
  // Connecting, restarting and uploading breathe, unless the shell reduces motion.
  property bool pulsePhase: false
  Timer {
    id: pulseTimer
    interval: 700
    repeat: true
    running: root.showBoard && root.topBoard.pulse === true && !Style.reduceMotion
    onTriggered: root.pulsePhase = !root.pulsePhase
  }

  // One plain sentence (05-ux.md); the daemon's first attention item adds the why.
  readonly property string tooltipText: {
    if (!service) return strings.t("bar.problem")
    var s = service
    if (s.restartNeeded) return strings.t("bar.restart")
    var parts = []
    if (s.pendingApprovals > 0) parts.push(strings.tn("bar.approvals", s.pendingApprovals).arg(Commons.I18n.formatNumber(s.pendingApprovals)))
    switch (s.setup.phase) {
    case "checking": return strings.t("bar.checking")
    case "absent":
    case "unsupported": return strings.t("bar.setup")
    case "fetching": return strings.t("bar.starting")
    case "failed": if (!s.setup.installed) return strings.t("bar.setup")
    }
    if (s.daemon === "starting") parts.push(strings.t("bar.starting"))
    else if (s.daemon !== "connected") parts.push(strings.t("bar.problem"))
    else {
      parts.push(strings.tn("bar.devicesOnline", s.online).arg(Commons.I18n.formatNumber(s.online)))
      if (root.boardLine) parts.push(root.boardLine)
      if (s.attention.length) parts.push(s.attention[0])
    }
    if (s.setup.phase === "update-ready" && s.setup.locked) parts.push(strings.t("bar.update").arg(s.setup.locked))
    return parts.join(" · ")
  }

  // ---- Panel. Bar.findPanelWidget needs open/close/opened on this root. ----
  readonly property bool opened: panelLoader.item ? panelLoader.item.opened === true : false
  function open() { if (panelLoader.item) panelLoader.item.open() }
  function close() { if (panelLoader.item) panelLoader.item.close() }
  function togglePanel() { if (panelLoader.item) panelLoader.item.toggle() }

  readonly property real openPanelIndicatorWidth: root.showBoard ? boardLabel.implicitWidth : button.labelWidth > 0 ? button.labelWidth : Math.max(Style.space(10), Math.round(Style.bar.iconSlot * 0.55))
  readonly property real openPanelIndicatorHeight: Math.max(Style.space(10), Math.round(Style.bar.iconSlot * 0.55))
  readonly property bool popoutSwitchClosing: panelLoader.item ? panelLoader.item.popoutSwitchClosing === true : false
  function closeForPopoutSwitch() { if (panelLoader.item) panelLoader.item.closeForPopoutSwitch() }

  function injectPanel() {
    var target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onBarChanged: { resolveService(); injectPanel() }
  onSettingsChanged: injectPanel()
  Component.onCompleted: resolveService()

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    // With a board, the button keeps the room (and the click, hover and tooltip) and boardLabel draws the text, so
    // the state glyph can take its own colour.
    text: root.showBoard ? root.baseText + (root.vertical ? "\n" : " ") + root.topBoard.glyph : root.baseText
    labelVisible: !root.showBoard
    tooltipText: root.opened ? "" : root.tooltipText
    onPressed: function(b) {
      if (b === Qt.RightButton) {
        if (root.service) root.service.openStudio("")
      } else if (b === Qt.LeftButton) {
        root.togglePanel()
      }
    }
  }

  FontMetrics { id: barMetrics; font.family: button.fontFamily; font.pixelSize: button.fontSize }

  Grid {
    id: boardLabel
    visible: root.showBoard
    anchors.centerIn: button
    // As WidgetButton centres its own label: the figures, not the line box, sit in the bar's middle.
    anchors.verticalCenterOffset: root.vertical ? 0 : (barMetrics.descent - barMetrics.ascent + barMetrics.tightBoundingRect("0").height) / 2
    columns: root.vertical ? 1 : 2
    columnSpacing: barMetrics.advanceWidth(" ")
    horizontalItemAlignment: Grid.AlignHCenter
    scale: button.pressScale
    PlainText {
      text: root.baseText
      color: button.foreground
      font.family: button.fontFamily
      font.pixelSize: button.fontSize
      renderType: Text.NativeRendering
      horizontalAlignment: Text.AlignHCenter
    }
    PlainText {
      text: root.showBoard ? root.topBoard.glyph : ""
      color: root.toneColor(root.showBoard ? root.topBoard.tone : "idle")
      font.family: button.fontFamily
      font.pixelSize: button.fontSize
      renderType: Text.NativeRendering
      opacity: pulseTimer.running && root.pulsePhase ? 0.35 : 1
      Behavior on opacity { NumberAnimation { duration: Style.duration(600); easing.type: Easing.InOutSine } }
    }
  }

  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    visible: false
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }
}
