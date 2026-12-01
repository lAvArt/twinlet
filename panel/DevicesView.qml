// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui
import "../lib/model.js" as Model

// The Devices tab: one row per device (shape + word, values, age), then the
// contexts. Enter on a device shows its values and commands. With no devices
// yet, the three first-run doors.
Column {
  id: root
  property var host: null

  readonly property var service: root.host ? root.host.service : null
  readonly property var rows: root.host ? root.host.deviceRows : []
  readonly property var detail: {
    if (!root.host || root.host.detailId === "") return null
    for (var i = 0; i < rows.length; i++) if (rows[i].id === root.host.detailId) return rows[i]
    return null
  }
  readonly property bool doorsShown: !!service && service.firstRun && (!root.host || root.host.deviceFilter === "")
  readonly property bool editing: filterField.activeFocus
  readonly property var contextRows: service ? Model.contextRows(service.contexts, service.contextSummaries, { on: root.host.t("value.on"), off: root.host.t("value.off") }) : []
  property bool agentShown: false
  property string sentNote: ""

  function focusFilter() {
    filterField.visible = true
    filterField.forceActiveFocus()
  }
  function stopEditing() {
    if (root.host && root.host.deviceFilter === "") filterField.visible = false
    filterField.focus = false
  }

  // Space: the device's first command without arguments.
  function mainAction(row) {
    if (!row || !service) return
    for (var i = 0; i < row.commands.length; i++) {
      if (!row.commands[i].hasArgs) { run(row, row.commands[i]); return }
    }
  }

  function run(row, cmd) {
    service.sendCommand(row.id, cmd.name, function(r, err) {
      if (r && !err && r.status !== "approval_required") root.sentNote = root.host.t("device.sent").arg(cmd.label)
    })
  }

  spacing: Style.space(6)

  TextField {
    id: filterField
    width: parent.width
    visible: false
    text: root.host ? root.host.deviceFilter : ""
    placeholderText: root.host ? root.host.t("serial.filterPlaceholder") : ""
    foreground: root.host ? root.host.fg : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    onTextChanged: if (root.host) root.host.deviceFilter = text
  }

  // ---- First run: three doors ----
  Column {
    width: parent.width
    spacing: Style.space(8)
    visible: root.doorsShown && root.detail === null

    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.host ? root.host.t("doors.title") : ""
      color: root.host ? root.host.fg : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.title
      font.bold: true
    }
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.host ? root.host.t("doors.body") : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.body
    }
    Flow {
      width: parent.width
      spacing: Style.space(6)
      Button {
        text: root.host ? root.host.t("doors.sim") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        onClicked: root.service.createSimulatedDevice()
        Accessible.name: text
      }
      Button {
        text: root.host ? root.host.t("doors.board") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        onClicked: root.host.setTab(1)
        Accessible.name: text
      }
      Button {
        text: root.host ? root.host.t("doors.agent") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        selected: root.agentShown
        onClicked: root.agentShown = !root.agentShown
        Accessible.name: text
      }
    }
    Column {
      width: parent.width
      spacing: Style.space(4)
      visible: root.agentShown
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("doors.agentHint") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
      Row {
        spacing: Style.space(8)
        PlainText {
          anchors.verticalCenter: parent.verticalCenter
          text: Model.MCP_COMMAND
          color: root.host ? root.host.fg : "white"
          font.family: "monospace"
          font.pixelSize: Style.font.body
        }
        Button {
          text: root.host ? root.host.t("action.copyCommand") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          onClicked: root.host.copy(Model.MCP_COMMAND)
        }
      }
    }
  }

  // ---- Device list ----
  Column {
    width: parent.width
    spacing: Style.space(2)
    visible: root.detail === null

    Repeater {
      model: root.rows

      Rectangle {
        id: row
        required property var modelData
        required property int index
        readonly property bool selected: root.host && index === root.host.deviceIndex
        width: parent.width
        height: rowBody.implicitHeight + Style.space(8)
        radius: Style.cornerRadius
        color: selected ? root.host.tint : (rowMouse.containsMouse ? Qt.rgba(root.host.fg.r, root.host.fg.g, root.host.fg.b, 0.03) : "transparent")
        border.width: selected ? 1 : 0
        border.color: root.host ? root.host.hairline : "transparent"
        Accessible.role: Accessible.ListItem
        Accessible.name: row.modelData.name + ", " + root.host.t(row.modelData.statusKey)

        Row {
          id: rowBody
          anchors.left: parent.left
          anchors.right: ageText.left
          anchors.verticalCenter: parent.verticalCenter
          anchors.leftMargin: Style.space(6)
          anchors.rightMargin: Style.space(6)
          spacing: Style.space(8)

          PlainText {
            text: row.modelData.glyph
            color: row.modelData.status === "online" ? root.host.fg : root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.body
            width: Style.space(14)
            horizontalAlignment: Text.AlignHCenter
          }
          PlainText {
            width: Math.min(implicitWidth, Style.space(150))
            elide: Text.ElideRight
            text: row.modelData.name
            color: root.host.fg
            font.family: root.host.uiFont
            font.pixelSize: Style.font.body
          }
          PlainText {
            width: rowBody.width - Style.space(14) - Math.min(Style.space(150), implicitWidth) - 2 * rowBody.spacing
            elide: Text.ElideRight
            text: row.modelData.status === "online" || row.modelData.values !== ""
              ? (row.modelData.values || root.host.t("devices.noValues"))
              : (row.modelData.age ? root.host.t("devices.lastSeen").arg(root.host.ageText(row.modelData.age)) : root.host.t(row.modelData.statusKey))
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.bodySmall
          }
        }

        PlainText {
          id: ageText
          anchors.right: parent.right
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          visible: row.modelData.status === "online" && !!row.modelData.age
          text: root.host.ageText(row.modelData.age)
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }

        MouseArea {
          id: rowMouse
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: { root.host.deviceIndex = row.index; root.host.detailId = row.modelData.id }
        }
      }
    }

    PlainText {
      visible: root.rows.length === 0 && !root.doorsShown
      text: root.host ? root.host.t("devices.empty") : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.body
    }
  }

  // ---- Contexts ----
  Column {
    width: parent.width
    spacing: Style.space(2)
    visible: root.detail === null && root.contextRows.length > 0
    PanelSeparator { width: parent.width; foreground: root.host ? root.host.fg : "white" }
    Repeater {
      model: root.contextRows
      PlainText {
        required property var modelData
        width: parent.width
        elide: Text.ElideRight
        readonly property string partsText: modelData.parts.map(function(p) {
          return p.kind === "avg" ? root.host.t("context.avg").arg(p.metric).arg(p.value) : root.host.t("context.last").arg(p.metric).arg(p.value)
        }).join(" · ")
        text: "▣ " + modelData.name + " (" + root.host.t("context.kind") + ")   "
          + [partsText, modelData.hasSummary ? root.host.t("context.online").arg(root.host.num(modelData.online)).arg(root.host.num(modelData.total)) : ""].filter(function(s) { return s !== "" }).join(" · ")
        color: root.host.dim
        font.family: root.host.uiFont
        font.pixelSize: Style.font.bodySmall
      }
    }
  }

  // ---- One device ----
  Column {
    width: parent.width
    spacing: Style.space(6)
    visible: root.detail !== null

    Row {
      spacing: Style.space(8)
      PlainText {
        id: detailName
        text: root.detail ? root.detail.glyph + " " + root.detail.name : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.title
        font.bold: true
      }
      PlainText {
        anchors.baseline: detailName.baseline
        text: root.detail ? root.host.t(root.detail.statusKey) + (root.detail.age ? " · " + root.host.ageText(root.detail.age) : "") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
    }
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.detail ? (root.detail.values || root.host.t("devices.noValues")) : ""
      color: root.host ? root.host.fg : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.body
    }
    PlainText {
      visible: !!root.detail && root.detail.board !== ""
      text: root.detail ? root.host.t("device.board").arg(root.detail.board) : ""
      color: root.host ? root.host.faint : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    PlainText {
      text: root.host ? root.host.t("device.commands") : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    Flow {
      width: parent.width
      spacing: Style.space(6)
      Repeater {
        model: root.detail ? root.detail.commands.filter(function(c) { return !c.hasArgs }) : []
        Button {
          required property var modelData
          text: modelData.label
          foreground: root.host.fg
          fontFamily: root.host.uiFont
          bordered: true
          onClicked: root.run(root.detail, modelData)
          Accessible.name: text
        }
      }
    }
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      visible: !!root.detail && root.detail.commands.length === 0
      text: root.host ? root.host.t("device.noCommands") : ""
      color: root.host ? root.host.faint : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      visible: !!root.detail && root.detail.commands.some(function(c) { return c.hasArgs })
      text: root.host ? root.host.t("device.argsHint") : ""
      color: root.host ? root.host.faint : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    PlainText {
      visible: root.sentNote !== ""
      text: root.sentNote
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    Row {
      spacing: Style.space(6)
      Button {
        text: root.host ? root.host.t("device.back") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: { root.host.detailId = ""; root.sentNote = "" }
      }
      Button {
        text: root.host ? root.host.t("device.showOnMap") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        onClicked: root.service.call("studio.open", { view: "map", device_id: root.detail.id }, null, "studio.open")
      }
    }
  }
}
