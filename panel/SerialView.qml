// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui
import "../lib/model.js" as Model

// The Serial tab: the port list (adapter chip, board guess, who holds a busy
// port), the USB-access fix only when a port really cannot be used, and the
// monitor for the selected port. Every line from a board is untrusted text and
// is drawn as plain text. No port is opened, reset or written to unless the
// person presses the button for it.
Column {
  id: root
  property var host: null

  readonly property var service: root.host ? root.host.service : null
  readonly property var ports: root.host ? root.host.portRows : []
  readonly property var selected: {
    if (!root.host) return null
    for (var i = 0; i < ports.length; i++) if (ports[i].port === root.host.selectedPort) return ports[i]
    return null
  }
  readonly property bool isOpen: !!selected && (selected.state === "monitor" || selected.state === "device")
  readonly property var lines: {
    if (!service || !selected) return []
    var revision = service.serialRevision
    return Model.serialRows(service.serialLines[selected.port] || [], root.host.serialFilter)
  }
  readonly property bool editing: sendField.activeFocus || filterField.activeFocus || nameField.activeFocus

  readonly property var bauds: [115200, 9600, 57600, 230400, 460800, 921600, 74880, 19200, 38400]
  readonly property var endings: ["lf", "crlf", "cr", "none"]
  property int baud: 115200
  property string ending: "lf"
  property bool follow: true
  property bool timestamps: false
  property bool showWhat: false
  property bool adopting: false
  property string adoptedNote: ""

  function focusFilter() {
    filterField.visible = true
    filterField.forceActiveFocus()
  }
  function stopEditing() {
    if (root.host && root.host.serialFilter === "") filterField.visible = false
    sendField.focus = false
    filterField.focus = false
    nameField.focus = false
  }

  function toggleSelected() {
    if (!selected || !service) return
    if (isOpen) service.closePort(selected.port)
    else if (selected.access === "ok" && selected.state === "closed") service.openPort(selected.port, baud, false)
  }

  function stateText(p) {
    if (!root.host || !p) return ""
    if (p.access === "denied") return root.host.t("serial.access.denied")
    if (p.state === "external") return p.holder ? root.host.t("serial.state.external").arg(p.holder) : root.host.t("serial.state.externalUnknown")
    return root.host.t("serial.state." + p.state)
  }

  function boardText(p) {
    if (!root.host || !p) return ""
    if (p.board) return root.host.t("serial.boardChosen").arg(p.boardName)
    if (p.identified) return root.host.t("serial.identifiedAs").arg(p.candidates[0].name).arg(p.candidates[0].why || p.chip)
    if (p.ambiguous) return root.host.t("serial.which").arg(p.candidates.map(function(c) { return c.name }).join(" · "))
    return ""
  }

  function timeText(ts) {
    var d = new Date(ts)
    function two(n) { return (n < 10 ? "0" : "") + n }
    return two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds())
  }

  function send() {
    if (!selected || !service || sendField.text === "") return
    service.sendSerial(selected.port, sendField.text, ending)
    sendField.text = ""
  }

  onSelectedChanged: { adopting = false; adoptedNote = "" }

  spacing: Style.space(8)

  // ---- No permission: only when a port really cannot be used ----
  Rectangle {
    width: parent.width
    visible: !!root.service && root.service.serialAccess === "denied"
    height: accessCol.implicitHeight + Style.space(16)
    radius: Style.cornerRadius
    color: root.host ? root.host.tint : "transparent"
    border.width: 1
    border.color: root.host ? root.host.hairline : "transparent"

    Column {
      id: accessCol
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      anchors.margins: Style.space(8)
      spacing: Style.space(6)

      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("serial.access.title") : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.body
        font.bold: true
      }
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("serial.access.body") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
      Row {
        spacing: Style.space(6)
        Button {
          text: root.host ? root.host.t("serial.access.action") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          bordered: true
          onClicked: root.service.requestUsbAccess("udev")
          Accessible.name: text
        }
        Button {
          text: root.host ? root.host.t("serial.access.what") + (root.showWhat ? " ▴" : " ▾") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          onClicked: root.showWhat = !root.showWhat
        }
      }
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        visible: root.showWhat
        text: root.host ? root.host.t("serial.access.whatBody") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.caption
      }
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        visible: !!root.service && root.service.usbAccessNote === "cancelled"
        text: root.host ? root.host.t("serial.access.cancelled") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.caption
      }
    }
  }

  // ---- Nothing plugged in ----
  Column {
    width: parent.width
    spacing: Style.space(4)
    visible: root.ports.length === 0
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.host ? root.host.t("serial.none.title") : ""
      color: root.host ? root.host.fg : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.body
      font.bold: true
    }
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.host ? root.host.t("serial.none.body") : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.bodySmall
    }
  }

  // ---- Ports ----
  Column {
    width: parent.width
    spacing: Style.space(2)
    visible: root.ports.length > 0

    PlainText {
      text: root.host ? root.host.t("serial.ports") : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }

    Repeater {
      model: root.ports
      Rectangle {
        id: portRow
        required property var modelData
        required property int index
        readonly property bool isSelected: root.host && root.host.selectedPort === modelData.port
        width: parent.width
        height: portCol.implicitHeight + Style.space(8)
        radius: Style.cornerRadius
        color: isSelected ? root.host.tint : "transparent"
        border.width: isSelected ? 1 : 0
        border.color: root.host ? root.host.hairline : "transparent"
        Accessible.role: Accessible.ListItem
        Accessible.name: modelData.port + ", " + root.stateText(modelData)

        Column {
          id: portCol
          anchors.left: parent.left
          anchors.right: portButton.left
          anchors.verticalCenter: parent.verticalCenter
          anchors.leftMargin: Style.space(6)
          anchors.rightMargin: Style.space(6)
          spacing: Style.space(1)

          PlainText {
            width: parent.width
            elide: Text.ElideRight
            text: (portRow.isSelected ? "▸ " : "  ") + portRow.modelData.port + "   "
              + [portRow.modelData.chip || portRow.modelData.product, portRow.modelData.guess].filter(function(s) { return s !== "" }).join(" · ")
            color: root.host.fg
            font.family: root.host.uiFont
            font.pixelSize: Style.font.body
          }
          PlainText {
            width: parent.width
            elide: Text.ElideRight
            text: "  " + [root.stateText(portRow.modelData), root.boardText(portRow.modelData),
              portRow.modelData.deviceId ? root.host.t("serial.isDevice").arg(portRow.modelData.deviceId) : ""].filter(function(s) { return s !== "" }).join(" · ")
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
        }

        MouseArea {
          anchors.fill: parent
          cursorShape: Qt.PointingHandCursor
          onClicked: root.host.selectPort(portRow.modelData.port)
        }

        Button {
          id: portButton
          anchors.right: parent.right
          anchors.rightMargin: Style.space(4)
          anchors.verticalCenter: parent.verticalCenter
          visible: portRow.modelData.access === "ok" && portRow.modelData.state !== "flashing" && portRow.modelData.state !== "external"
          readonly property bool open: portRow.modelData.state === "monitor" || portRow.modelData.state === "device"
          text: open ? root.host.t("serial.close") : root.host.t("serial.open")
          foreground: root.host.fg
          fontFamily: root.host.uiFont
          onClicked: {
            root.host.selectPort(portRow.modelData.port)
            if (open) root.service.closePort(portRow.modelData.port)
            else root.service.openPort(portRow.modelData.port, root.baud, false)
          }
          Accessible.name: text + " " + portRow.modelData.port
        }
      }
    }
  }

  PlainText {
    width: parent.width
    wrapMode: Text.Wrap
    visible: root.ports.length > 0 && !root.selected
    text: root.host ? root.host.t("serial.selectPort") : ""
    color: root.host ? root.host.faint : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.bodySmall
  }

  // ---- The monitor ----
  Column {
    width: parent.width
    spacing: Style.space(6)
    visible: !!root.selected

    PanelSeparator { width: parent.width; foreground: root.host ? root.host.fg : "white" }

    Flow {
      width: parent.width
      spacing: Style.space(4)
      Button {
        text: root.host ? root.host.t("serial.baud").arg(String(root.baud)) + " ▾" : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        // Takes effect the next time the port is opened.
        onClicked: root.baud = root.bauds[(root.bauds.indexOf(root.baud) + 1) % root.bauds.length]
      }
      Button {
        text: root.host ? (root.timestamps ? "☑ " : "☐ ") + root.host.t("serial.timestamps") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.timestamps = !root.timestamps
      }
      Button {
        text: root.host ? (root.follow ? "☑ " : "☐ ") + root.host.t("serial.follow") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: { root.follow = !root.follow; if (root.follow) monitor.positionViewAtEnd() }
      }
      Button {
        visible: root.isOpen
        text: root.host ? root.host.t("serial.reset") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.service.resetPort(root.selected.port, root.baud)
      }
      Button {
        text: root.host ? root.host.t("serial.clear") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.service.clearSerial(root.selected.port)
      }
    }

    TextField {
      id: filterField
      width: parent.width
      visible: false
      text: root.host ? root.host.serialFilter : ""
      placeholderText: root.host ? root.host.t("serial.filterPlaceholder") : ""
      foreground: root.host ? root.host.fg : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      onTextChanged: if (root.host) root.host.serialFilter = text
    }

    Rectangle {
      width: parent.width
      height: Style.space(240)
      radius: Style.cornerRadius
      color: Qt.rgba(0, 0, 0, 0.12)
      border.width: 1
      border.color: root.host ? root.host.hairline : "transparent"

      ListView {
        id: monitor
        anchors.fill: parent
        anchors.margins: Style.space(6)
        clip: true
        model: root.lines
        boundsBehavior: Flickable.StopAtBounds
        Accessible.role: Accessible.List
        // Newest at the bottom; follow sticks to the end until the person scrolls up.
        onCountChanged: if (root.follow) Qt.callLater(positionViewAtEnd)
        onMovementEnded: root.follow = atYEnd

        delegate: PlainText {
          required property var modelData
          width: monitor.width
          wrapMode: Text.WrapAnywhere
          text: (root.timestamps ? root.timeText(modelData.ts) + "  " : "") + modelData.text
          color: modelData.dir === "info" ? root.host.faint : (modelData.dir === "tx" ? root.host.dim : root.host.fg)
          font.family: "monospace"
          font.pixelSize: Style.font.bodySmall
          font.italic: modelData.dir === "info"
        }
      }

      PlainText {
        anchors.centerIn: parent
        visible: root.lines.length === 0
        text: root.host ? root.host.t("serial.empty") : ""
        color: root.host ? root.host.faint : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
    }

    // ---- Send: a person typing here is the approval ----
    Row {
      width: parent.width
      spacing: Style.space(4)
      visible: root.isOpen

      TextField {
        id: sendField
        width: parent.width - endingButton.width - sendButton.width - 2 * parent.spacing
        placeholderText: root.host ? root.host.t("serial.sendPlaceholder") : ""
        foreground: root.host ? root.host.fg : "white"
        font.family: "monospace"
        maximumLength: 1990
        onAccepted: root.send()
      }
      Button {
        id: endingButton
        text: root.host ? root.host.t("serial.ending." + root.ending) + " ▾" : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.ending = root.endings[(root.endings.indexOf(root.ending) + 1) % root.endings.length]
      }
      Button {
        id: sendButton
        text: root.host ? root.host.t("serial.send") + " ⏎" : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.send()
      }
    }

    // ---- Make this a device (the bridge reads its lines; nothing is written) ----
    Row {
      spacing: Style.space(6)
      visible: root.isOpen && !root.adopting
      Button {
        visible: !!root.selected && root.selected.deviceId === ""
        text: root.host ? root.host.t("serial.makeDevice") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        onClicked: { root.adopting = true; root.adoptedNote = "" }
      }
      Button {
        text: root.host ? root.host.t("serial.close") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.service.closePort(root.selected.port)
      }
      Button {
        visible: !!root.selected && root.selected.ambiguous && !root.selected.board
        text: root.host ? root.host.t("serial.identify") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.service.identifyBoard(root.selected.port, null)
      }
    }

    Column {
      width: parent.width
      spacing: Style.space(4)
      visible: root.adopting

      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("serial.adoptTitle") : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.body
        font.bold: true
      }
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("serial.adoptBody") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
      Row {
        width: parent.width
        spacing: Style.space(4)
        TextField {
          id: nameField
          width: parent.width - confirmButton.width - parent.spacing
          placeholderText: root.host ? root.host.t("serial.adoptName") : ""
          foreground: root.host ? root.host.fg : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          maximumLength: 60
        }
        Button {
          id: confirmButton
          text: root.host ? root.host.t("serial.adoptConfirm") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          bordered: true
          onClicked: root.service.adoptPort(root.selected.port, nameField.text, function(r) {
            root.adopting = false
            if (r && r.device) root.adoptedNote = root.host.t("serial.adopted").arg(Model.clean(r.device.name, 60))
          })
        }
      }
    }

    PlainText {
      width: parent.width
      visible: root.adoptedNote !== ""
      text: root.adoptedNote
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.bodySmall
    }
  }
}
