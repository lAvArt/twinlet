// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "lib/model.js" as Model
import "panel"

// The Twinlet panel: Devices, Serial and Activity, or the setup screen until
// the runtime is installed and running. It opens only from the bar widget (a
// click or the shell's own summon); data arriving never opens it or moves
// focus. Approve is never the focused control and Enter never approves.
//
// Keys: Tab or 1 2 3 switch tabs · ↑ ↓ move · Enter opens a device · Space
// runs a device's first command · O opens/closes the selected port · / filters
// · S opens the studio · C copies the agent command on the first-run screen ·
// ? shortcuts · Esc steps back, then closes.
Panel {
  id: root
  moduleName: "io.github.lavart.twinlet"
  manageIpc: false

  property var anchorItem: null
  // The bar tracks the widget in its slot, not this nested panel, so the
  // popout identity is that widget.
  property var hostWidget: null
  readonly property var barIdentity: hostWidget || root
  readonly property var service: hostWidget ? hostWidget.service : null

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }
  function t(key) { return strings.t(key) }
  function tn(key, n) { return strings.tn(key, n) }
  function num(v) { return Commons.I18n.formatNumber(v) }
  function ageText(a) { return a ? strings.t("age." + a.unit).arg(num(a.n)) : "" }

  // Theme: the shell's own colours; state is shape and words, colour only reinforces.
  readonly property color fg: bar ? bar.foreground : Commons.Color.foreground
  readonly property color dim: Qt.rgba(fg.r, fg.g, fg.b, 0.68)
  readonly property color faint: Qt.rgba(fg.r, fg.g, fg.b, 0.42)
  readonly property color hairline: Qt.rgba(fg.r, fg.g, fg.b, 0.14)
  readonly property color tint: Qt.rgba(fg.r, fg.g, fg.b, 0.06)
  readonly property color accent: Commons.Color.accent
  readonly property color urgent: Commons.Color.urgent
  readonly property string uiFont: bar ? bar.fontFamily : Style.font.family

  // Ticks only while open: ages and approval countdowns.
  property real now: Date.now()
  Timer { interval: 1000; repeat: true; running: root.opened; triggeredOnStart: true; onTriggered: root.now = Date.now() }

  readonly property var setupView: service ? service.setupView : ({ screen: "checking", titleKey: "setup.checking.title", bodyKey: "" })
  readonly property string daemonState: service ? service.daemon : "stopped"
  readonly property bool showTabs: !!service && setupView === null && daemonState === "connected"

  // 0 Devices · 1 Serial · 2 Activity
  property int tab: 0
  property bool showShortcuts: false
  property string notice: ""

  // Selection, kept here so the keys work whichever view has the pointer.
  property int deviceIndex: 0
  property string detailId: ""
  property int portIndex: 0
  property string selectedPort: ""
  property string deviceFilter: ""
  property string serialFilter: ""

  readonly property var deviceRows: {
    if (!service) return []
    var rows = Model.deviceRows(service.devices, service.latest, now, { on: t("value.on"), off: t("value.off") })
    var f = deviceFilter.toLowerCase()
    return f === "" ? rows : rows.filter(function(r) { return r.name.toLowerCase().indexOf(f) >= 0 || r.id.indexOf(f) >= 0 })
  }
  readonly property var portRows: service ? Model.portRows(service.ports) : []
  readonly property bool editing: (devicesView.editing || serialView.editing)

  function flash(text) {
    notice = text
    noticeTimer.restart()
  }
  Timer { id: noticeTimer; interval: 2500; onTriggered: root.notice = "" }

  function copy(text) {
    if (!service) return
    service.copyText(text)
    flash(t("copied"))
  }

  function setTab(i) {
    tab = Math.max(0, Math.min(2, i))
    if (tab === 1 && selectedPort && service) service.backfill(selectedPort)
  }

  function selectPort(port) {
    if (selectedPort === port) return
    selectedPort = port
    for (var i = 0; i < portRows.length; i++) if (portRows[i].port === port) portIndex = i
    if (service && port) service.backfill(port)
  }

  // ---- Opening and closing ------------------------------------------------

  function open() {
    showShortcuts = false
    root.controller.show()
    Qt.callLater(function() {
      if (root.opened) setCenterHoverRevealSuppressed(true)
      keys.forceActiveFocus()
    })
  }

  function close() {
    setCenterHoverRevealSuppressed(false)
    root.controller.hide()
  }

  function toggle() {
    if (root.opened) root.close()
    else root.open()
  }

  function setCenterHoverRevealSuppressed(value) {
    if (root.bar && typeof root.bar.setCenterHoverRevealSuppressed === "function")
      root.bar.setCenterHoverRevealSuppressed(value)
  }

  // ---- Keys -----------------------------------------------------------------

  function handleKey(event) {
    var k = event.key
    var txt = event.text
    if (k === Qt.Key_Escape) {
      if (showShortcuts) showShortcuts = false
      else if (detailId !== "") detailId = ""
      else if (deviceFilter !== "" || serialFilter !== "") { deviceFilter = ""; serialFilter = "" }
      else close()
    } else if (txt === "?") {
      showShortcuts = !showShortcuts
    } else if (!showTabs) {
      if ((txt === "c" || txt === "C") && setupView && setupView.command) copy(setupView.command)
      else return
    } else if (k === Qt.Key_Tab || k === Qt.Key_Backtab) {
      setTab((tab + ((k === Qt.Key_Backtab || (event.modifiers & Qt.ShiftModifier)) ? 2 : 1)) % 3)
    } else if (txt === "1" || txt === "2" || txt === "3") {
      setTab(Number(txt) - 1)
    } else if (txt === "s" || txt === "S") {
      service.openStudio("")
    } else if (txt === "/") {
      if (tab === 0) devicesView.focusFilter()
      else if (tab === 1) serialView.focusFilter()
      else return
    } else if (k === Qt.Key_Up || k === Qt.Key_Down) {
      var d = k === Qt.Key_Down ? 1 : -1
      if (tab === 0 && deviceRows.length) deviceIndex = Math.max(0, Math.min(deviceRows.length - 1, deviceIndex + d))
      else if (tab === 1 && portRows.length) {
        portIndex = Math.max(0, Math.min(portRows.length - 1, portIndex + d))
        selectPort(portRows[portIndex].port)
      } else return
    } else if (k === Qt.Key_Return || k === Qt.Key_Enter) {
      // Opens a device. Never approves anything.
      if (tab === 0 && deviceRows.length && detailId === "") detailId = deviceRows[Math.min(deviceIndex, deviceRows.length - 1)].id
      else return
    } else if (k === Qt.Key_Space) {
      if (tab === 0 && deviceRows.length) devicesView.mainAction(deviceRows[Math.min(deviceIndex, deviceRows.length - 1)])
      else return
    } else if (txt === "o" || txt === "O") {
      if (tab === 1) serialView.toggleSelected()
      else return
    } else if (txt === "m" || txt === "M") {
      if (tab === 0 && deviceRows.length) service.call("studio.open", { view: "map", device_id: deviceRows[Math.min(deviceIndex, deviceRows.length - 1)].id }, null, "studio.open")
      else return
    } else if (txt === "c" || txt === "C") {
      if (tab === 0 && devicesView.doorsShown) copy(Model.MCP_COMMAND)
      else return
    } else {
      return
    }
    event.accepted = true
  }

  // ---- Layout -----------------------------------------------------------------

  KeyboardPanel {
    id: panel
    anchorItem: root.anchorItem
    owner: root.barIdentity
    bar: root.bar
    open: root.opened
    focusTarget: keys
    contentWidth: panel.fittedContentWidth(Style.space(520))
    contentHeight: panel.fittedContentHeight(column.implicitHeight)

    FocusScope {
      id: keys
      anchors.fill: parent
      focus: true
      // Typing in a field goes to the field; Esc still steps back.
      Keys.priority: Keys.BeforeItem
      Keys.onPressed: function(event) {
        if (root.editing && event.key !== Qt.Key_Escape) return
        if (root.editing) {
          devicesView.stopEditing()
          serialView.stopEditing()
          keys.forceActiveFocus()
          event.accepted = true
          return
        }
        root.handleKey(event)
      }

      Flickable {
        id: scroller
        anchors.fill: parent
        contentWidth: width
        contentHeight: column.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        interactive: contentHeight > height

        Column {
          id: column
          width: scroller.width
          spacing: Style.space(10)

          // ---- Header ----
          Item {
            width: parent.width
            height: Math.max(titleText.implicitHeight, studioButton.implicitHeight)

            PlainText {
              id: titleText
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              text: root.t("panel.title")
              color: root.fg
              font.family: root.uiFont
              font.pixelSize: Style.font.heading
              font.bold: true
              Accessible.role: Accessible.Heading
            }

            Button {
              id: studioButton
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              visible: root.showTabs
              text: root.t("action.openStudio")
              foreground: root.fg
              fontFamily: root.uiFont
              onClicked: root.service.openStudio("")
              Accessible.name: text
            }
          }

          // ---- Tabs ----
          Row {
            visible: root.showTabs
            spacing: Style.space(4)
            Repeater {
              model: ["tab.devices", "tab.serial", "tab.activity"]
              Button {
                required property string modelData
                required property int index
                text: root.t(modelData) + (index === 2 && root.service && root.service.pendingApprovals > 0 ? "  !" : "")
                selected: root.tab === index
                foreground: root.fg
                fontFamily: root.uiFont
                onClicked: root.setTab(index)
                Accessible.name: text
                Accessible.role: Accessible.PageTab
              }
            }
          }

          PanelSeparator { width: parent.width; foreground: root.fg; visible: root.showTabs }

          // ---- The last failed action, in plain words ----
          Notice {
            width: parent.width
            host: root
          }

          SetupView {
            width: parent.width
            visible: !root.showTabs
            host: root
          }

          DevicesView {
            id: devicesView
            width: parent.width
            visible: root.showTabs && root.tab === 0
            host: root
          }

          SerialView {
            id: serialView
            width: parent.width
            visible: root.showTabs && root.tab === 1
            host: root
          }

          ActivityView {
            width: parent.width
            visible: root.showTabs && root.tab === 2
            host: root
          }

          // ---- Shortcuts ----
          Column {
            width: parent.width
            visible: root.showShortcuts
            spacing: Style.space(2)
            PlainText { text: root.t("shortcuts.title"); color: root.fg; font.family: root.uiFont; font.pixelSize: Style.font.subtitle; font.bold: true }
            Repeater {
              model: ["shortcuts.tabs", "shortcuts.move", "shortcuts.space", "shortcuts.port", "shortcuts.filter", "shortcuts.studio", "shortcuts.copy", "shortcuts.close"]
              PlainText {
                required property string modelData
                width: column.width
                wrapMode: Text.Wrap
                text: root.t(modelData)
                color: root.dim
                font.family: root.uiFont
                font.pixelSize: Style.font.bodySmall
              }
            }
          }

          PlainText {
            width: parent.width
            visible: root.notice !== ""
            text: root.notice
            color: root.dim
            font.family: root.uiFont
            font.pixelSize: Style.font.bodySmall
          }

          PanelSeparator { width: parent.width; foreground: root.fg }

          // ---- Footer: the attribution line (muted; opens the studio's About) ----
          Item {
            width: parent.width
            height: poweredText.implicitHeight

            PlainText {
              id: poweredText
              anchors.left: parent.left
              text: root.t("footer.powered")
              color: poweredMouse.containsMouse ? root.dim : root.faint
              font.family: root.uiFont
              font.pixelSize: Style.font.caption
              Accessible.name: root.t("footer.powered") + ". " + root.t("footer.poweredTip")

              MouseArea {
                id: poweredMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: root.showTabs ? Qt.PointingHandCursor : Qt.ArrowCursor
                onClicked: if (root.showTabs) root.service.openStudio("about")
              }

              PanelToolTip {
                visible: poweredMouse.containsMouse
                text: root.t("footer.poweredTip")
              }
            }

            PlainText {
              anchors.right: parent.right
              text: root.t("footer.shortcuts")
              color: shortcutsMouse.containsMouse ? root.dim : root.faint
              font.family: root.uiFont
              font.pixelSize: Style.font.caption
              MouseArea {
                id: shortcutsMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.showShortcuts = !root.showShortcuts
              }
            }
          }
        }
      }
    }
  }
}
