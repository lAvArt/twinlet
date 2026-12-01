// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui
import "../lib/model.js" as Model

// The Devices tab: one dense line per device (state, name, connection, the
// first live value, age) and per context (state mark, members). A click, Enter
// or → unfolds a row: every value, board, connection, firmware, commands,
// rules, recent log lines and the map. ← or Esc folds it. A device that needs a
// look (a triggered rule, waiting for approval, offline) keeps its mark and its
// edge while folded. With no devices yet, the three first-run doors.
Column {
  id: root
  property var host: null

  readonly property var service: root.host ? root.host.service : null
  readonly property var rows: root.host ? root.host.deviceRows : []
  readonly property var contextRows: root.host ? root.host.contextRows : []
  readonly property bool doorsShown: !!service && service.firstRun && (!root.host || root.host.deviceFilter === "")
  readonly property bool editing: filterField.activeFocus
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

  function attnText(row) {
    if (!root.host || !row.attention.flag) return ""
    return row.attention.reasons.map(function(r) {
      return r === "offline" ? root.host.t("device.attn.offline").arg(row.age ? root.host.ageText(row.age) : root.host.t("status.neverSeen")) : root.host.t("device.attn." + r)
    }).join(" ")
  }

  function edgeColor(row) {
    if (!root.host || !row.attention.flag) return "transparent"
    if (row.attention.reasons[0] === "rule") return root.host.urgent
    if (row.attention.reasons[0] === "pending") return root.host.accent
    return root.host.hairline
  }

  spacing: Style.space(4)

  Item {
    width: parent.width
    height: filterField.visible ? filterField.height : 0
    visible: filterField.visible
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
  }

  // ---- First run: three doors ----
  Column {
    width: parent.width
    spacing: Style.space(8)
    visible: root.doorsShown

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

  // ---- Heading: count and expand all / collapse all ----
  Item {
    width: parent.width
    height: allButton.implicitHeight
    visible: root.rows.length > 0 || root.contextRows.length > 0
    PlainText {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      text: root.host ? root.host.t("tab.devices") + "  " + root.host.num(root.rows.length) : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    Button {
      id: allButton
      anchors.right: parent.right
      text: root.host ? (root.host.allExpanded ? root.host.t("devices.collapseAll") : root.host.t("devices.expandAll")) : ""
      foreground: root.host ? root.host.fg : "white"
      fontFamily: root.host ? root.host.uiFont : Style.font.family
      fontSize: Style.font.caption
      onClicked: root.host.toggleAllExpanded()
      Accessible.name: text
    }
  }

  // ---- Devices ----
  Repeater {
    model: root.rows

    Rectangle {
      id: row
      required property var modelData
      required property int index
      readonly property bool selected: !!root.host && index === root.host.deviceIndex
      readonly property bool expanded: !!root.host && root.host.isDeviceExpanded(modelData.id)
      width: root.width
      height: head.height + (expanded ? detail.implicitHeight + Style.space(8) : 0)
      radius: Style.cornerRadius
      color: selected ? root.host.tint : (headMouse.containsMouse ? Qt.rgba(root.host.fg.r, root.host.fg.g, root.host.fg.b, 0.03) : "transparent")
      border.width: selected ? 1 : 0
      border.color: root.host ? root.host.hairline : "transparent"
      Accessible.role: Accessible.ListItem
      Accessible.name: [row.modelData.name, root.host.t(row.modelData.statusKey), root.attnText(row.modelData), row.modelData.values].filter(function(s) { return s !== "" }).join(", ")

      // The edge that keeps "needs a look" visible while folded.
      Rectangle {
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 2
        color: root.edgeColor(row.modelData)
      }

      Item {
        id: head
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        height: Math.max(nameText.implicitHeight, valText.implicitHeight) + Style.space(8)

        PlainText {
          id: glyph
          anchors.left: parent.left
          anchors.leftMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          width: Style.space(14)
          horizontalAlignment: Text.AlignHCenter
          text: row.modelData.glyph
          color: row.modelData.status === "online" ? root.host.fg : (row.modelData.status === "pending" ? root.host.accent : root.host.dim)
          font.family: root.host.uiFont
          font.pixelSize: Style.font.body
        }
        PlainText {
          id: chev
          anchors.right: parent.right
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          text: row.expanded ? "▾" : "▸"
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          id: markText
          anchors.right: chev.left
          anchors.rightMargin: Style.space(4)
          anchors.verticalCenter: parent.verticalCenter
          width: Style.space(12)
          horizontalAlignment: Text.AlignHCenter
          text: row.modelData.attention.reasons[0] === "rule" ? "▲" : ""
          color: root.host.urgent
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          id: ageLabel
          anchors.right: markText.left
          anchors.rightMargin: Style.space(4)
          anchors.verticalCenter: parent.verticalCenter
          text: row.modelData.age ? root.host.ageText(row.modelData.age) : ""
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          id: valText
          anchors.right: ageLabel.left
          anchors.rightMargin: Style.space(8)
          anchors.verticalCenter: parent.verticalCenter
          width: Math.min(implicitWidth, head.width * 0.36)
          elide: Text.ElideRight
          text: row.modelData.status === "offline" || row.modelData.status === "never_seen"
            ? root.host.t(row.modelData.statusKey)
            : (row.modelData.firstValue || root.host.t(row.modelData.statusKey))
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }
        Rectangle {
          id: badge
          visible: row.modelData.badge !== ""
          anchors.right: valText.left
          anchors.rightMargin: Style.space(8)
          anchors.verticalCenter: parent.verticalCenter
          width: visible ? badgeText.implicitWidth + Style.space(8) : 0
          height: badgeText.implicitHeight + 2
          radius: Style.cornerRadius
          color: "transparent"
          border.width: 1
          border.color: root.host.hairline
          PlainText {
            id: badgeText
            anchors.centerIn: parent
            text: row.modelData.badge !== "" ? root.host.t("device.badge." + row.modelData.badge) : ""
            color: root.host.faint
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
        }
        PlainText {
          id: nameText
          anchors.left: glyph.right
          anchors.leftMargin: Style.space(6)
          anchors.right: badge.left
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          elide: Text.ElideRight
          text: row.modelData.name
          color: row.modelData.status === "offline" ? root.host.dim : root.host.fg
          font.family: root.host.uiFont
          font.pixelSize: Style.font.body
        }
        MouseArea {
          id: headMouse
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          // A click selects the row and unfolds it; a second click folds it.
          onClicked: {
            var was = root.host.deviceIndex === row.index
            root.host.deviceIndex = row.index
            root.host.setDeviceExpanded(row.modelData.id, was ? !row.expanded : true)
          }
        }
      }

      Column {
        id: detail
        visible: row.expanded
        anchors.top: head.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: Style.space(26)
        anchors.rightMargin: Style.space(8)
        spacing: Style.space(4)

        PlainText {
          width: parent.width
          visible: row.modelData.attention.flag
          wrapMode: Text.Wrap
          text: root.attnText(row.modelData)
          color: row.modelData.attention.reasons[0] === "rule" ? root.host.urgent : root.host.fg
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }
        Flow {
          width: parent.width
          spacing: Style.space(10)
          Repeater {
            model: row.expanded ? row.modelData.metrics : []
            PlainText {
              required property var modelData
              text: modelData.key + " " + (modelData.value || "—")
              color: root.host.fg
              font.family: root.host.uiFont
              font.pixelSize: Style.font.bodySmall
            }
          }
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          text: [row.modelData.board ? root.host.t("device.board").arg(row.modelData.board) : "",
            root.host.t("device.connection").arg(row.modelData.badge !== "" ? root.host.t("device.transport." + row.modelData.badge) + (row.modelData.where ? " · " + row.modelData.where : "") : "—"),
            row.modelData.firmware ? root.host.t("device.firmware").arg(row.modelData.firmware) : ""].filter(function(s) { return s !== "" }).join("\n")
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        Flow {
          width: parent.width
          spacing: Style.space(4)
          visible: row.modelData.commands.length > 0
          Repeater {
            model: row.expanded ? row.modelData.commands.filter(function(c) { return !c.hasArgs }) : []
            Button {
              required property var modelData
              text: modelData.label
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              bordered: true
              onClicked: root.run(row.modelData, modelData)
              Accessible.name: text
            }
          }
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          visible: row.modelData.commands.some(function(c) { return c.hasArgs })
          text: root.host.t("device.argsHint")
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          readonly property var ruleList: row.expanded && root.service ? root.service.rules.filter(function(r) { return r && r.scope && r.scope.device_id === row.modelData.id }) : []
          text: root.host.t("device.rules") + ": " + (ruleList.length ? ruleList.map(function(r) {
            return (r.state === "triggered" ? "▲ " : "✓ ") + Model.clean(r.name || r.id, 60) + " · " + root.host.t("device.rule." + (r.state === "triggered" || r.state === "ok" ? r.state : "unknown"))
          }).join("\n") : root.host.t("device.noRules"))
          color: ruleList.some(function(r) { return r.state === "triggered" }) ? root.host.urgent : root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          readonly property var logs: row.expanded && root.host.deviceLogs[row.modelData.id] ? root.host.deviceLogs[row.modelData.id] : []
          visible: logs.length > 0
          text: root.host.t("device.logs") + "\n" + logs.map(function(l) { return Model.clean(l.level, 8) + " · " + Model.clean(l.msg, 160) }).join("\n")
          color: root.host.faint
          font.family: "monospace"
          font.pixelSize: Style.font.caption
        }
        Flow {
          width: parent.width
          spacing: Style.space(4)
          Button {
            text: root.host.t("device.showOnMap")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.bodySmall
            onClicked: root.service.call("studio.open", { view: "map", device_id: row.modelData.id }, null, "studio.open")
          }
          Button {
            visible: row.modelData.transport === "serial"
            text: root.host.t("device.openSerial")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.bodySmall
            onClicked: { root.host.setTab(1); root.host.selectPort(row.modelData.where) }
          }
        }
        PlainText {
          visible: root.sentNote !== ""
          text: root.sentNote
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
      }
    }
  }

  PlainText {
    visible: root.rows.length === 0 && !root.doorsShown
    text: root.host ? (root.host.deviceFilter !== "" ? root.host.t("devices.noMatch") : root.host.t("devices.empty")) : ""
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.body
  }

  // ---- Contexts ----
  PanelSeparator { width: parent.width; foreground: root.host ? root.host.fg : "white"; visible: root.contextRows.length > 0 }

  Repeater {
    model: root.contextRows

    Rectangle {
      id: crow
      required property var modelData
      required property int index
      readonly property int listIndex: root.rows.length + index
      readonly property bool selected: !!root.host && listIndex === root.host.deviceIndex
      readonly property bool expanded: !!root.host && root.host.isContextExpanded(modelData.id)
      readonly property string partsText: modelData.parts.map(function(p) {
        return p.kind === "avg" ? root.host.t("context.avg").arg(p.metric).arg(p.value) : root.host.t("context.last").arg(p.metric).arg(p.value)
      }).join(" · ")
      width: root.width
      height: chead.height + (expanded ? cdetail.implicitHeight + Style.space(8) : 0)
      radius: Style.cornerRadius
      color: selected ? root.host.tint : "transparent"
      border.width: selected ? 1 : 0
      border.color: root.host.hairline
      Accessible.role: Accessible.ListItem
      Accessible.name: [modelData.name, root.host.t("context.kind"), modelData.triggered ? root.host.t("context.triggered") : "", partsText].filter(function(s) { return s !== "" }).join(", ")

      Rectangle {
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 2
        color: crow.modelData.triggered ? root.host.urgent : "transparent"
      }

      Item {
        id: chead
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        height: cname.implicitHeight + Style.space(8)

        PlainText {
          id: cglyph
          anchors.left: parent.left
          anchors.leftMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          width: Style.space(14)
          horizontalAlignment: Text.AlignHCenter
          text: crow.modelData.mark
          color: crow.modelData.triggered ? root.host.urgent : root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.body
        }
        PlainText {
          id: cchev
          anchors.right: parent.right
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          text: crow.expanded ? "▾" : "▸"
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          id: cinfo
          anchors.right: cchev.left
          anchors.rightMargin: Style.space(8)
          anchors.verticalCenter: parent.verticalCenter
          text: [crow.modelData.triggered ? root.host.t("context.triggered") : "",
            crow.modelData.hasSummary ? root.host.t("context.online").arg(root.host.num(crow.modelData.online)).arg(root.host.num(crow.modelData.total))
              : root.host.t("context.members").arg(root.host.num(crow.modelData.memberCount))].filter(function(s) { return s !== "" }).join(" · ")
          color: crow.modelData.triggered ? root.host.urgent : root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          id: cname
          anchors.left: cglyph.right
          anchors.leftMargin: Style.space(6)
          anchors.right: cinfo.left
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          elide: Text.ElideRight
          text: crow.modelData.name
          color: root.host.fg
          font.family: root.host.uiFont
          font.pixelSize: Style.font.body
        }
        MouseArea {
          anchors.fill: parent
          cursorShape: Qt.PointingHandCursor
          onClicked: {
            var was = root.host.deviceIndex === crow.listIndex
            root.host.deviceIndex = crow.listIndex
            root.host.setContextExpanded(crow.modelData.id, was ? !crow.expanded : true)
          }
        }
      }

      Column {
        id: cdetail
        visible: crow.expanded
        anchors.top: chead.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: Style.space(26)
        anchors.rightMargin: Style.space(8)
        spacing: Style.space(3)

        Repeater {
          model: crow.expanded ? crow.modelData.details : []
          PlainText {
            required property var modelData
            width: cdetail.width
            wrapMode: Text.Wrap
            text: root.host.t("context.metric").arg(modelData.metric).arg([
              modelData.avg ? root.host.t("context.avgShort").arg(modelData.avg) : "",
              modelData.min ? root.host.t("context.minShort").arg(modelData.min) : "",
              modelData.max ? root.host.t("context.maxShort").arg(modelData.max) : "",
              !modelData.avg && modelData.last ? modelData.last : ""].filter(function(s) { return s !== "" }).join(" · ") || "—")
            color: root.host.fg
            font.family: root.host.uiFont
            font.pixelSize: Style.font.bodySmall
          }
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          text: root.host.t("context.membersTitle") + ": " + (crow.modelData.members.length
            ? crow.modelData.members.map(function(m) { return m.glyph + " " + m.name }).join("  ")
            : root.host.t("context.noMembers"))
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          visible: crow.modelData.rules.length > 0
          text: root.host.t("device.rules") + ": " + crow.modelData.rules.map(function(r) {
            return (r.state === "triggered" ? "▲ " : "✓ ") + r.name + " · " + root.host.t("device.rule." + (r.state === "triggered" || r.state === "ok" ? r.state : "unknown"))
          }).join("\n")
          color: crow.modelData.triggered ? root.host.urgent : root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
      }
    }
  }
}
