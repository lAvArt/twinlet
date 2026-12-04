// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui
import "../lib/model.js" as Model

// The Devices tab, built like the studio's rail (docs/design/11-studio-ia.md):
// one list at a time, Devices | Contexts with counts (L switches), filter chips
// (All, Online, Alerts, Real, Simulated), one dense line per device (state,
// name, connection, the first live value, age) or per context (state mark,
// members). The panel has no inspector, so a click, Enter or → unfolds a row,
// in the inspector's order: the needs-a-look line, the values, the primary
// actions (lib/model.js primaryActions, the studio's rule), the other commands,
// details, rules, recent log lines and the map. ← or Esc folds it. With no
// devices yet, the three first-run doors.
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
  property string sentNoteFor: ""

  // Keyed lists: a ListModel of {key} kept in step with the rows (lib/model.js keyedOps), so a value change keeps
  // every delegate and the panel's scroll position; a Repeater over a fresh array rebuilt all rows each second.
  ListModel { id: deviceKeys }
  ListModel { id: contextKeys }
  readonly property var deviceById: {
    var m = {}
    for (var i = 0; i < root.rows.length; i++) m[root.rows[i].id] = root.rows[i]
    return m
  }
  readonly property var contextById: {
    var m = {}
    for (var i = 0; i < root.contextRows.length; i++) m[root.contextRows[i].id] = root.contextRows[i]
    return m
  }
  readonly property var blankDevice: ({ id: "", name: "", glyph: "", statusKey: "status.offline", status: "offline", simulated: false, values: "", firstValue: "", lastSeen: 0, age: null,
    commands: [], metrics: [], board: "", transport: "", where: "", firmware: "", placed: false, badge: "", attention: { flag: false, reasons: [], mark: "" }, primary: [], chips: {} })
  readonly property bool onDevices: !root.host || root.host.listTab === "devices"
  readonly property var chipCounts: {
    var c = { all: 0, online: 0, alerts: 0, real: 0, simulated: 0 }
    var all = root.service ? Model.deviceRows(root.service.devices, {}, 0, null, root.service.rules) : []
    for (var i = 0; i < all.length; i++) for (var k in c) if (all[i].chips[k]) c[k]++
    return c
  }

  // A primary action from the row: a button sends at once, a toggle sends what it says; a chooser needs the
  // studio's list of values, so it opens the studio on this device.
  function runPrimary(row, a) {
    var cmd = null
    for (var i = 0; i < row.commands.length; i++) if (row.commands[i].name === a.name) cmd = row.commands[i]
    if (!cmd) return
    if (a.kind === "button") run(row, cmd, null)
    else if (a.kind === "toggle") { var args = {}; args[a.arg] = a.next; run(row, cmd, args) }
    else root.service.call("studio.open", { view: "map", device_id: row.id }, null, "studio.open")
  }
  function primaryText(a) {
    if (!root.host) return ""
    if (a.kind === "toggle") return root.host.t(a.next ? "device.turnOn" : "device.turnOff").arg(a.title)
    if (a.kind === "choose") return root.host.t("device.choose").arg(a.title).arg(a.current || "")
    return a.title
  }
  readonly property var blankContext: ({ id: "", name: "", parts: [], total: 0, online: 0, hasSummary: false, triggered: false, mark: "", memberCount: 0, members: [], candidates: [], details: [], rules: [] })
  function syncKeys(model, keys) {
    var before = []
    for (var i = 0; i < model.count; i++) before.push(model.get(i).key)
    var ops = Model.keyedOps(before, keys)
    for (var j = 0; j < ops.length; j++) {
      var o = ops[j]
      if (o.op === "remove") model.remove(o.index, 1)
      else if (o.op === "insert") model.insert(o.index, { key: o.key })
      else model.move(o.from, o.to, 1)
    }
  }
  onRowsChanged: syncKeys(deviceKeys, root.rows.map(function(r) { return r.id }))
  onContextRowsChanged: syncKeys(contextKeys, root.contextRows.map(function(r) { return r.id }))
  Component.onCompleted: {
    syncKeys(deviceKeys, root.rows.map(function(r) { return r.id }))
    syncKeys(contextKeys, root.contextRows.map(function(r) { return r.id }))
  }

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

  function run(row, cmd, args) {
    root.sentNoteFor = row.id
    root.sentNote = root.host.t("command.sending").arg(cmd.label)
    var done = function(r, err) {
      if (err) {
        // Plain words and a next step (the same rules as the studio's inspector), never the raw error.
        var p = Model.commandProblem(err)
        root.sentNote = root.host.t("command.err." + p.kind).arg(cmd.label).arg(row.name).arg(p.said) + " " + root.host.t("command.next." + p.kind).arg(cmd.label).arg(row.name)
          + (p.suggestions.length ? " " + root.host.t("command.try").arg(p.suggestions.join(", ")) : "")
      } else if (r && r.status === "approval_required") {
        root.sentNote = root.host.t("command.waiting")
      } else if (r) {
        root.sentNote = root.host.t("device.sent").arg(cmd.label)
      }
    }
    if (args) service.sendCommandArgs(row.id, cmd.name, args, done)
    else service.sendCommand(row.id, cmd.name, done)
  }

  // A context member was clicked: select that device's row and unfold it.
  function selectDevice(id) {
    root.host.listTab = "devices"
    for (var i = 0; i < root.rows.length; i++) {
      if (root.rows[i].id === id) { root.host.deviceIndex = i; root.host.setDeviceExpanded(id, true); return }
    }
  }

  function attnText(row) {
    if (!root.host || !row.attention.flag) return ""
    return row.attention.reasons.map(function(r) {
      return r === "offline" ? root.host.t("device.attn.offline").arg(row.age ? root.host.ageText(row.age) : root.host.t("status.neverSeen")) : root.host.t("device.attn." + r)
    }).join(" ")
  }

  // ---- Boards: each real board's connection state, as the studio's top bar shows it (lib/model.js
  // boardConnections and barModel). More than two boards fold into "3 boards" and their glyphs; a click unfolds.
  readonly property var boards: root.service && root.service.daemon === "connected" && Array.isArray(root.service.boards) ? root.service.boards : []
  readonly property var boardBar: Model.barModel(root.boards, null, 2)
  property bool boardsUnfolded: false
  readonly property var boardRows: root.boardBar.mode === "chips" || root.boardsUnfolded ? root.boards : []
  // Folded, a silent board still says what to do.
  readonly property var silentBoards: root.boardBar.mode === "group" && !root.boardsUnfolded ? root.boards.filter(function(e) { return e.state === "silent" }) : []
  function boardName(e) {
    if (!root.host) return ""
    var b = Model.boardText(e)
    return b.name || (b.unnamed ? root.host.t("boards.unnamed").arg(b.unnamed) : b.port)
  }
  // A board with a device opens on the studio's map; a bare port in the studio's serial view. Nothing touches it.
  function openBoard(e) {
    if (!root.service || !e) return
    if (e.device_id) root.service.call("studio.open", { view: "map", device_id: e.device_id }, null, "studio.open")
    else root.service.openStudio("serial")
  }
  property bool pulsePhase: false
  readonly property bool anyPulse: {
    for (var i = 0; i < root.boards.length; i++) if (root.boards[i].pulse) return true
    return false
  }
  Timer {
    id: pulseTimer
    interval: 700
    repeat: true
    running: root.anyPulse && !Style.reduceMotion && !!root.host && root.host.opened
    onTriggered: root.pulsePhase = !root.pulsePhase
  }

  // The device's settings in one line (port and baud, LAN address, SSH target, board, report interval): the same
  // parts as the studio's device manager (lib/model.js settingsSummary, parity-tested with studio/lib/devsummary.js).
  function settingsLine(id) {
    if (!root.host || !root.service) return ""
    var d = null
    for (var i = 0; i < root.service.devices.length; i++) if (root.service.devices[i] && root.service.devices[i].id === id) { d = root.service.devices[i]; break }
    var parts = Model.settingsSummary(d, root.service.ports)
    return parts.map(function(p) { return root.host.t("dev.sum." + p.k).arg(p.v) }).join("  ·  ")
  }
  readonly property int pendingCount: root.service ? Model.pendingQueue(root.service.devices, []).length : 0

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

  // ---- Boards ----
  Column {
    width: parent.width
    spacing: Style.space(2)
    visible: root.boards.length > 0

    Item {
      width: parent.width
      height: boardsHead.implicitHeight + Style.space(4)
      Row {
        id: boardsHead
        anchors.left: parent.left
        anchors.verticalCenter: parent.verticalCenter
        spacing: Style.space(8)
        PlainText {
          anchors.verticalCenter: parent.verticalCenter
          text: root.host ? root.host.t("boards.title") : ""
          color: root.host ? root.host.dim : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          font.pixelSize: Style.font.caption
          font.bold: true
        }
        PlainText {
          anchors.verticalCenter: parent.verticalCenter
          visible: root.boardBar.mode === "group"
          text: root.host && root.boardBar.group ? root.host.t("boards.group").arg(root.host.num(root.boardBar.group.count)) : ""
          color: root.host ? root.host.fg : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          font.pixelSize: Style.font.bodySmall
        }
        Row {
          anchors.verticalCenter: parent.verticalCenter
          visible: root.boardBar.mode === "group"
          spacing: Style.space(3)
          Repeater {
            model: root.boardBar.group ? root.boardBar.group.dots : []
            PlainText {
              required property var modelData
              text: modelData.glyph
              color: root.host ? root.host.toneColor(modelData.tone) : "white"
              font.family: root.host ? root.host.uiFont : Style.font.family
              font.pixelSize: Style.font.bodySmall
            }
          }
        }
        PlainText {
          anchors.verticalCenter: parent.verticalCenter
          visible: root.boardBar.mode === "group"
          text: root.host ? (root.boardsUnfolded ? "▴" : "▾") : ""
          color: root.host ? root.host.faint : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          font.pixelSize: Style.font.caption
        }
      }
      MouseArea {
        anchors.fill: parent
        enabled: root.boardBar.mode === "group"
        cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
        onClicked: root.boardsUnfolded = !root.boardsUnfolded
        Accessible.role: Accessible.Button
        Accessible.name: root.host ? root.host.t(root.boardsUnfolded ? "boards.fold" : "boards.showAll") : ""
      }
    }

    Repeater {
      model: root.boardRows
      Rectangle {
        id: boardRow
        required property var modelData
        readonly property var words: Model.boardText(modelData)
        width: root.width
        height: boardLine.implicitHeight + (boardWhy.visible ? boardWhy.implicitHeight + Style.space(2) : 0) + Style.space(6)
        radius: Style.space(4)
        color: boardMouse.containsMouse && root.host ? root.host.tint : "transparent"
        MouseArea {
          id: boardMouse
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: root.openBoard(boardRow.modelData)
          Accessible.role: Accessible.Button
          Accessible.name: root.host ? root.boardName(boardRow.modelData) + ", " + root.host.t("board.state." + boardRow.modelData.state) + ". " + root.host.t("boards.open") : ""
        }
        Row {
          id: boardLine
          x: Style.space(4)
          y: Style.space(3)
          width: parent.width - Style.space(8)
          spacing: Style.space(6)
          PlainText {
            id: boardGlyph
            text: boardRow.modelData.glyph
            color: root.host ? root.host.toneColor(boardRow.modelData.tone) : "white"
            font.family: root.host ? root.host.uiFont : Style.font.family
            font.pixelSize: Style.font.body
            opacity: boardRow.modelData.pulse && pulseTimer.running && root.pulsePhase ? 0.35 : 1
            Behavior on opacity { NumberAnimation { duration: Style.duration(600); easing.type: Easing.InOutSine } }
          }
          PlainText {
            id: boardNameText
            text: root.boardName(boardRow.modelData)
            color: root.host ? root.host.fg : "white"
            font.family: root.host ? root.host.uiFont : Style.font.family
            font.pixelSize: Style.font.body
            elide: Text.ElideRight
            width: Math.min(implicitWidth, boardLine.width * 0.45)
          }
          PlainText {
            text: root.host ? root.host.t("board.state." + boardRow.modelData.state) : ""
            color: root.host ? (boardRow.modelData.tone === "alert" || boardRow.modelData.tone === "bad" ? root.host.urgent : root.host.dim) : "white"
            font.family: root.host ? root.host.uiFont : Style.font.family
            font.pixelSize: Style.font.bodySmall
            anchors.baseline: boardNameText.baseline
          }
          PlainText {
            text: boardRow.words.detail
            visible: text !== ""
            color: root.host ? root.host.faint : "white"
            font.family: root.host ? root.host.uiFont : Style.font.family
            font.pixelSize: Style.font.caption
            elide: Text.ElideRight
            anchors.baseline: boardNameText.baseline
          }
        }
        PlainText {
          id: boardWhy
          visible: boardRow.modelData.state === "silent"
          x: Style.space(4) + boardGlyph.width + Style.space(6)
          y: boardLine.y + boardLine.implicitHeight + Style.space(2)
          width: parent.width - x - Style.space(4)
          wrapMode: Text.Wrap
          text: root.host && visible ? root.host.t("board.why.silent") : ""
          color: root.host ? root.host.dim : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          font.pixelSize: Style.font.caption
        }
      }
    }

    // Folded group: the help for each silent board, by name.
    Repeater {
      model: root.silentBoards
      PlainText {
        required property var modelData
        width: root.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("boards.named").arg(root.boardName(modelData)).arg(root.host.t("board.why.silent")) : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.caption
      }
    }
    Item { width: 1; height: Style.space(4) }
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

  // ---- Heading: Devices | Contexts (one list at a time) and expand all / collapse all ----
  Item {
    width: parent.width
    height: allButton.implicitHeight
    visible: !!root.service && (root.service.devices.length > 0 || root.contextRows.length > 0)
    Row {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      spacing: Style.space(2)
      Button {
        text: root.host ? root.host.t("tab.devices") + "  " + root.host.num(root.service ? root.service.devices.length : 0) : ""
        selected: root.onDevices
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.host.setListTab("devices")
        Accessible.role: Accessible.PageTab
        Accessible.name: text
      }
      Button {
        text: root.host ? root.host.t("list.contexts") + "  " + root.host.num(root.contextRows.length) : ""
        selected: !root.onDevices
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.host.setListTab("contexts")
        Accessible.role: Accessible.PageTab
        Accessible.name: text
      }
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

  // ---- Filter chips (the studio's rail has the same; lib/model.js chipMatches) ----
  Flow {
    width: parent.width
    spacing: Style.space(4)
    visible: root.onDevices && !!root.service && root.service.devices.length > 0
    Repeater {
      model: Model.FILTER_CHIPS
      Button {
        required property string modelData
        readonly property bool on: !!root.host && root.host.deviceChip === modelData
        text: root.host ? root.host.t("chip." + modelData) + (modelData !== "all" && root.chipCounts[modelData] ? "  " + root.host.num(root.chipCounts[modelData]) : "") : ""
        selected: on
        bordered: true
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.caption
        onClicked: { root.host.deviceChip = on && modelData !== "all" ? "all" : modelData; root.host.deviceIndex = 0 }
        Accessible.role: Accessible.RadioButton
        Accessible.checked: on
        Accessible.name: text
      }
    }
  }

  // ---- Waiting for approval (LAN boards without a key): approved in the studio's Devices view ----
  PlainText {
    width: parent.width
    visible: root.onDevices && root.pendingCount > 0
    wrapMode: Text.Wrap
    text: root.host ? root.host.t("dev.pending").arg(root.host.num(root.pendingCount)) : ""
    color: root.host ? root.host.accent : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.bodySmall
    Accessible.role: Accessible.StaticText
    Accessible.name: text
  }

  // ---- Devices ----
  Repeater {
    model: deviceKeys

    Rectangle {
      id: row
      required property string key
      required property int index
      readonly property var modelData: root.deviceById[key] || root.blankDevice
      readonly property bool selected: !!root.host && index === root.host.deviceIndex
      readonly property bool expanded: !!root.host && root.host.isDeviceExpanded(modelData.id)
      visible: root.onDevices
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
          visible: row.expanded && text !== ""
          wrapMode: Text.Wrap
          text: row.expanded ? root.settingsLine(row.modelData.id) : ""
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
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
        // The primary actions first (at most three), as in the studio's inspector.
        Flow {
          width: parent.width
          spacing: Style.space(4)
          visible: row.modelData.primary.length > 0
          Repeater {
            model: row.expanded ? row.modelData.primary : []
            Button {
              required property var modelData
              required property int index
              text: root.primaryText(modelData)
              selected: index === 0 && modelData.kind === "button"
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              bordered: true
              onClicked: root.runPrimary(row.modelData, modelData)
              Accessible.name: text
            }
          }
        }
        // The other commands without a form.
        Flow {
          width: parent.width
          spacing: Style.space(4)
          visible: row.modelData.commands.length > row.modelData.primary.length
          Repeater {
            model: row.expanded ? row.modelData.commands.filter(function(c) { return c.kind === "button" && !row.modelData.primary.some(function(p) { return p.name === c.name }) }) : []
            Button {
              required property var modelData
              text: modelData.label
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              bordered: true
              onClicked: root.run(row.modelData, modelData, null)
              Accessible.name: text
            }
          }
          // One on/off argument: two buttons, "led on" and "led off".
          Repeater {
            model: row.expanded ? row.modelData.commands.filter(function(c) { return c.kind === "switch" && !row.modelData.primary.some(function(p) { return p.name === c.name }) }).reduce(function(a, c) { return a.concat([{ cmd: c, on: true }, { cmd: c, on: false }]) }, []) : []
            Button {
              required property var modelData
              text: modelData.cmd.label + " " + (modelData.on ? root.host.t("value.on") : root.host.t("value.off"))
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              bordered: true
              onClicked: { var a = {}; a[modelData.cmd.arg] = modelData.on; root.run(row.modelData, modelData.cmd, a) }
              Accessible.name: text
            }
          }
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          visible: row.modelData.commands.some(function(c) { return c.kind === "form" })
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
          width: parent.width
          wrapMode: Text.Wrap
          visible: root.sentNote !== "" && root.sentNoteFor === row.modelData.id
          text: root.sentNote
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
      }
    }
  }

  PlainText {
    visible: root.onDevices && root.rows.length === 0 && !root.doorsShown
    text: root.host ? (root.host.deviceFilter !== "" || root.host.deviceChip !== "all" ? root.host.t("devices.noMatch") : root.host.t("devices.empty")) : ""
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.body
  }

  // ---- Contexts ----
  PlainText {
    width: parent.width
    wrapMode: Text.Wrap
    visible: !root.onDevices && root.contextRows.length === 0
    text: root.host ? root.host.t("contexts.empty") : ""
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.body
  }

  Repeater {
    model: contextKeys

    Rectangle {
      id: crow
      required property string key
      required property int index
      readonly property var modelData: root.contextById[key] || root.blankContext
      readonly property int listIndex: index
      readonly property bool selected: !!root.host && listIndex === root.host.deviceIndex
      readonly property bool expanded: !!root.host && root.host.isContextExpanded(modelData.id)
      visible: !root.onDevices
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
          text: root.host.t("context.membersTitle") + (crow.modelData.members.length ? " (" + root.host.num(crow.modelData.members.length) + ")" : ": " + root.host.t("context.noMembers"))
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        // Each member: state, name and first value (a click selects that device); × takes out one added by hand.
        Repeater {
          model: crow.expanded ? crow.modelData.members : []
          Item {
            id: mrow
            required property var modelData
            width: cdetail.width
            height: Math.max(mname.implicitHeight, mx.implicitHeight) + Style.space(2)
            PlainText {
              id: mname
              anchors.left: parent.left
              anchors.right: mx.left
              anchors.verticalCenter: parent.verticalCenter
              elide: Text.ElideRight
              text: mrow.modelData.glyph + " " + mrow.modelData.name + (mrow.modelData.value ? " · " + mrow.modelData.value : "") + " · " + root.host.t("context.via." + mrow.modelData.via)
              color: root.host.fg
              font.family: root.host.uiFont
              font.pixelSize: Style.font.bodySmall
              MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: root.selectDevice(mrow.modelData.id) }
            }
            Button {
              id: mx
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              visible: mrow.modelData.via === "assigned"
              width: visible ? implicitWidth : 0
              text: "×"
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              onClicked: root.service.unassignMember(crow.modelData.id, mrow.modelData.id, null)
              Accessible.name: root.host.t("context.remove").arg(mrow.modelData.name)
            }
          }
        }
        PlainText {
          width: parent.width
          visible: crow.expanded && crow.modelData.candidates.length > 0
          text: root.host.t("context.addTitle")
          color: root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        Flow {
          width: parent.width
          spacing: Style.space(4)
          visible: crow.expanded && crow.modelData.candidates.length > 0
          Repeater {
            model: crow.expanded ? crow.modelData.candidates : []
            Button {
              required property var modelData
              text: "+ " + modelData.name
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              bordered: true
              onClicked: root.service.assignMembers(crow.modelData.id, [modelData.id], null)
              Accessible.name: root.host.t("context.add").arg(modelData.name)
            }
          }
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
