// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "lib/model.js" as Model

// "⌁ 3": the Twinlet glyph and the number of devices online, plus at most one
// mark by priority: ! approval waiting, ▲ a rule is triggered, ↓ setup or
// update ready, × a problem. Left click opens the panel, right click opens the
// studio, middle click does nothing. The panel never opens by itself.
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

  readonly property real openPanelIndicatorWidth: button.labelWidth > 0 ? button.labelWidth : Math.max(Style.space(10), Math.round(Style.bar.iconSlot * 0.55))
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
    text: root.vertical ? ("⌁" + (root.mark.mark ? "\n" + root.mark.mark : "")) : root.label
    tooltipText: root.opened ? "" : root.tooltipText
    onPressed: function(b) {
      if (b === Qt.RightButton) {
        if (root.service) root.service.openStudio("")
      } else if (b === Qt.LeftButton) {
        root.togglePanel()
      }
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
