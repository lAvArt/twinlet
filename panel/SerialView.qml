// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "../lib/model.js" as Model

// The Serial tab: one card per port, folded to one line (state shape and word,
// name, board or "Which board?", its one main action); unfolded, the adapter,
// USB id, stable name, the board choice (likely board first) and the port's
// other actions. Below, the monitor of the selected port: line kinds set apart
// (received, sent, Twinlet's notes, errors), follow with "jump to latest",
// pause, filter, times, copy, live values with small charts, a send box with
// history (↑ ↓) and quick-send chips, and a status line. Every line from a
// board is untrusted text and is drawn as plain text. No port is opened, reset
// or written to unless the person presses the button for it. The decisions
// (state, main action, board suggestion, line kind, values) come from
// lib/model.js and match the studio's (tests/plugin/parity-test.mjs).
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
  readonly property bool isOpen: !!selected && selected.status.isOpen && selected.status.key !== "flashing"
  readonly property var allLines: {
    if (!service || !selected) return []
    var revision = service.serialRevision
    return service.serialLines[selected.port] || []
  }
  readonly property var lines: Model.serialRows(paused ? allLines.slice(0, pausedCount) : allLines, root.host ? root.host.serialFilter : "")
  readonly property int matchCount: root.host && root.host.serialFilter !== "" ? Model.serialRows(allLines, root.host.serialFilter).length : 0
  readonly property var series: chart ? Model.metricSeries(allLines, 4, 40) : []
  readonly property var bar: Model.statusBar(selected, allLines, root.host ? root.host.now : 0)
  readonly property var baudHint: isOpen ? Model.baudHint(allLines, (selected && selected.baud) || baud) : null
  readonly property bool editing: sendField.activeFocus || filterField.activeFocus || nameField.activeFocus

  readonly property var bauds: [115200, 9600, 57600, 230400, 460800, 921600, 74880, 19200, 38400]
  readonly property var endings: ["lf", "crlf", "cr", "none"]
  property int baud: 115200
  property string ending: "lf"
  property bool follow: true
  property bool timestamps: true
  property bool paused: false
  property int pausedCount: 0
  property bool chart: true
  property int seenSeq: 0
  readonly property int lastSeq: allLines.length ? allLines[allLines.length - 1].seq : 0
  readonly property int unseen: follow ? 0 : Math.max(0, lastSeq - seenSeq)
  property bool showWhat: false
  property bool showBoot: false
  property bool adopting: false
  property string adoptedNote: ""
  property var changing: ({})
  property int histIndex: -1
  property string draft: ""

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

  // O, and the card's main button: one action per state.
  function primary(p) {
    if (!p || !service) return
    root.host.selectPort(p.port)
    var a = p.status.primary
    if (a === "close") service.closePort(p.port)
    else if (a === "open") service.openPort(p.port, baud, false)
    else if (a === "allow") service.requestUsbAccess("udev")
    else if (a === "retry") service.refresh()
  }
  function toggleSelected() { primary(selected) }

  function togglePause() {
    if (!isOpen) return
    paused = !paused
    if (paused) pausedCount = allLines.length
    else Qt.callLater(monitor.positionViewAtEnd)
  }

  function copyLog() {
    if (!selected || !root.host) return
    var shown = Model.serialRows(allLines, root.host.serialFilter).length
    var text = Model.logText(allLines.filter(function(l) { return Model.lineMatches(l, root.host.serialFilter) }), timestamps)
    // wl-copy takes the text as one argument: keep it well under the kernel's limit.
    root.host.copyQuiet(text.length > 100000 ? text.slice(text.length - 100000) : text)
    root.host.flash(root.host.t("serial.copied").arg(root.host.num(shown)))
  }

  function stateWord(p) {
    if (!root.host || !p) return ""
    var k = p.status.key
    if (k === "busy") return p.holder ? root.host.t("serial.state.external").arg(p.holder) : root.host.t("serial.state.externalUnknown")
    if (k === "away") return p.nativeUsb ? root.host.t("serial.state.awayNative") : root.host.t("serial.state.away")
    return root.host.t("serial.state." + k)
  }

  function stateColor(p) {
    if (!root.host || !p) return "transparent"
    var k = p.status.key
    if (k === "open" || k === "device" || k === "flashing") return root.host.accent
    if (k === "denied") return root.host.urgent
    return root.host.dim
  }

  function boardText(p) {
    if (!root.host || !p) return ""
    var c = p.choice
    if (c.mode === "chosen" || c.mode === "identified") return c.name
    if (c.mode === "ask") return root.host.t("serial.whichShort")
    return c.name || p.chipBadge
  }

  function mainLabel(p) {
    return root.host ? root.host.t("serial.main." + p.status.primary) : ""
  }

  function lineColor(kind) {
    if (!root.host) return "white"
    if (kind === "error") return root.host.urgent
    if (kind === "tx") return root.host.accent
    if (kind === "info") return root.host.faint
    if (kind === "boot") return root.host.dim
    return root.host.fg
  }

  function ageWords(ms) {
    if (!root.host) return ""
    if (ms === null) return root.host.t("serial.sb.noLine")
    return root.host.t("serial.sb.ago").arg(root.host.ageText(Model.age(ms)))
  }

  function send(text) {
    if (!selected || !service || (text === "" && ending === "none")) return
    var line = text
    service.sendSerial(selected.port, line, ending, function(r, err) {
      if (!err) root.host.sendHistory = Model.historyAdd(root.host.sendHistory, line)
    })
    histIndex = -1
    draft = ""
  }

  function historyMove(delta) {
    var h = root.host.sendHistory
    if (histIndex < 0) draft = sendField.text
    var r = Model.historyStep(h, histIndex < 0 ? h.length : histIndex, delta)
    histIndex = r.index >= h.length ? -1 : r.index
    sendField.text = r.index >= h.length ? draft : r.text
    sendField.cursorPosition = sendField.text.length
  }

  function setChanging(port, on) {
    var c = {}
    for (var k in changing) c[k] = changing[k]
    if (on) c[port] = true; else delete c[port]
    changing = c
  }

  onSelectedChanged: { adopting = false; adoptedNote = "" }
  onLinesChanged: if (follow && !paused) Qt.callLater(monitor.positionViewAtEnd)

  spacing: Style.space(6)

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
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.host ? root.host.t("serial.none.hint") : ""
      color: root.host ? root.host.faint : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    Button {
      text: root.host ? root.host.t("serial.lookAgain") : ""
      foreground: root.host ? root.host.fg : "white"
      fontFamily: root.host ? root.host.uiFont : Style.font.family
      bordered: true
      onClicked: root.service.refresh()
    }
  }

  // ---- Port cards ----
  Item {
    width: parent.width
    height: lookAgain.implicitHeight
    visible: root.ports.length > 0
    PlainText {
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      text: root.host ? root.host.t("serial.ports") : ""
      color: root.host ? root.host.dim : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
    Button {
      id: lookAgain
      anchors.right: parent.right
      text: root.host ? root.host.t("serial.lookAgain") : ""
      foreground: root.host ? root.host.fg : "white"
      fontFamily: root.host ? root.host.uiFont : Style.font.family
      fontSize: Style.font.caption
      onClicked: root.service.refresh()
    }
  }

  Repeater {
    model: root.ports
    Rectangle {
      id: card
      required property var modelData
      required property int index
      readonly property bool isSelected: !!root.host && root.host.selectedPort === modelData.port
      readonly property bool expanded: !!root.host && root.host.isPortExpanded(modelData.port)
      readonly property var choice: modelData.choice
      width: root.width
      height: cardHead.height + (expanded ? cardDetail.implicitHeight + Style.space(10) : 0)
      radius: Style.cornerRadius
      color: isSelected ? root.host.tint : "transparent"
      border.width: 1
      border.color: isSelected ? root.host.hairline : Qt.rgba(root.host.fg.r, root.host.fg.g, root.host.fg.b, 0.07)
      Accessible.role: Accessible.ListItem
      Accessible.name: [modelData.port, root.stateWord(modelData), root.boardText(modelData)].filter(function(s) { return s !== "" }).join(", ")

      Rectangle {
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 2
        color: card.modelData.status.key === "denied" ? root.host.urgent : (card.choice.mode === "ask" ? root.host.accent : "transparent")
      }

      Item {
        id: cardHead
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        height: Math.max(mainButton.implicitHeight, nameLabel.implicitHeight) + Style.space(6)

        PlainText {
          id: dot
          anchors.left: parent.left
          anchors.leftMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          width: Style.space(14)
          horizontalAlignment: Text.AlignHCenter
          text: card.modelData.status.glyph
          color: root.stateColor(card.modelData)
          font.family: root.host.uiFont
          font.pixelSize: Style.font.body
        }
        PlainText {
          id: nameLabel
          anchors.left: dot.right
          anchors.leftMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          text: card.modelData.shortName
          color: root.host.fg
          font.family: "monospace"
          font.pixelSize: Style.font.body
        }
        PlainText {
          id: chevron
          anchors.right: parent.right
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          text: card.expanded ? "▾" : "▸"
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        Button {
          id: mainButton
          anchors.right: chevron.left
          anchors.rightMargin: Style.space(6)
          anchors.verticalCenter: parent.verticalCenter
          z: 2
          text: root.mainLabel(card.modelData)
          foreground: root.host.fg
          fontFamily: root.host.uiFont
          fontSize: Style.font.bodySmall
          bordered: card.modelData.status.primary === "open" || card.modelData.status.primary === "allow"
          opacity: card.modelData.status.primary === "wait" ? 0.55 : 1
          onClicked: if (card.modelData.status.primary !== "wait") root.primary(card.modelData)
          Accessible.name: text + " " + card.modelData.port
        }
        PlainText {
          id: stateLabel
          anchors.right: mainButton.left
          anchors.rightMargin: Style.space(8)
          anchors.verticalCenter: parent.verticalCenter
          text: root.stateWord(card.modelData)
          color: card.modelData.status.key === "denied" ? root.host.urgent : root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
        PlainText {
          anchors.left: nameLabel.right
          anchors.leftMargin: Style.space(8)
          anchors.right: stateLabel.left
          anchors.rightMargin: Style.space(8)
          anchors.verticalCenter: parent.verticalCenter
          elide: Text.ElideRight
          text: root.boardText(card.modelData)
          color: card.choice.mode === "ask" ? root.host.accent : root.host.dim
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }
        MouseArea {
          anchors.fill: parent
          anchors.rightMargin: mainButton.width + chevron.width + Style.space(12)
          cursorShape: Qt.PointingHandCursor
          // A click selects the port and unfolds its card; a second click folds it.
          onClicked: {
            var was = root.host.selectedPort === card.modelData.port
            root.host.selectPort(card.modelData.port)
            root.host.setPortExpanded(card.modelData.port, was ? !card.expanded : true)
          }
        }
        MouseArea {
          anchors.right: parent.right
          width: chevron.width + Style.space(12)
          height: parent.height
          cursorShape: Qt.PointingHandCursor
          onClicked: root.host.setPortExpanded(card.modelData.port, !card.expanded)
        }
      }

      Column {
        id: cardDetail
        visible: card.expanded
        anchors.top: cardHead.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: Style.space(26)
        anchors.rightMargin: Style.space(8)
        spacing: Style.space(5)

        Flow {
          width: parent.width
          spacing: Style.space(4)
          Repeater {
            model: card.expanded ? [card.modelData.chipBadge, card.modelData.usbId, card.modelData.nativeUsb ? root.host.t("serial.native") : ""].filter(function(s) { return s !== "" }) : []
            Rectangle {
              required property string modelData
              width: badgeLabel.implicitWidth + Style.space(10)
              height: badgeLabel.implicitHeight + 2
              radius: Style.cornerRadius
              color: "transparent"
              border.width: 1
              border.color: root.host.hairline
              PlainText {
                id: badgeLabel
                anchors.centerIn: parent
                text: parent.modelData
                color: root.host.dim
                font.family: root.host.uiFont
                font.pixelSize: Style.font.caption
              }
            }
          }
        }

        // No access: only for a port that really cannot be used.
        Column {
          width: parent.width
          spacing: Style.space(4)
          visible: card.modelData.status.key === "denied"
          PlainText {
            width: parent.width
            wrapMode: Text.Wrap
            text: root.host.t("serial.access.title")
            color: root.host.fg
            font.family: root.host.uiFont
            font.pixelSize: Style.font.body
            font.bold: true
          }
          PlainText {
            width: parent.width
            wrapMode: Text.Wrap
            text: root.host.t("serial.access.body")
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.bodySmall
          }
          Row {
            spacing: Style.space(6)
            Button {
              text: root.host.t("serial.access.action")
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              bordered: true
              onClicked: root.service.requestUsbAccess("udev")
              Accessible.name: text
            }
            Button {
              text: root.host.t("serial.access.what") + (root.showWhat ? " ▴" : " ▾")
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              onClicked: root.showWhat = !root.showWhat
            }
          }
          PlainText {
            width: parent.width
            wrapMode: Text.Wrap
            visible: root.showWhat
            text: root.host.t("serial.access.whatBody")
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
          PlainText {
            width: parent.width
            wrapMode: Text.Wrap
            visible: !!root.service && root.service.usbAccessNote === "cancelled"
            text: root.host.t("serial.access.cancelled")
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
        }

        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          visible: card.modelData.status.key === "busy" || card.modelData.status.key === "away"
          text: card.modelData.status.key === "busy" ? root.host.t("serial.busy").arg(card.modelData.holder || root.host.t("serial.anotherProgram"))
            : (card.modelData.nativeUsb ? root.host.t("serial.away") : root.host.t("serial.awayPlain"))
          color: root.host.fg
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }

        // The board: asked once, likely board first, the rest under Other.
        Column {
          width: parent.width
          spacing: Style.space(4)
          visible: card.choice.mode === "ask" || !!root.changing[card.modelData.port]
          PlainText {
            width: parent.width
            wrapMode: Text.Wrap
            text: root.host.t("serial.whichTitle")
            color: root.host.fg
            font.family: root.host.uiFont
            font.pixelSize: Style.font.body
            font.bold: true
          }
          PlainText {
            width: parent.width
            wrapMode: Text.Wrap
            text: root.host.t("serial.whichBody")
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
          Row {
            spacing: Style.space(6)
            readonly property var likely: card.choice.likely || card.choice.candidates[0] || null
            visible: !!likely
            Button {
              text: parent.likely ? root.host.t("serial.useBoard").arg(parent.likely.name) : ""
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              bordered: true
              onClicked: { root.service.setBoard(card.modelData.port, parent.likely.fqbn); root.setChanging(card.modelData.port, false) }
              Accessible.name: text
            }
            PlainText {
              anchors.verticalCenter: parent.verticalCenter
              text: root.host.t("serial.likely")
              color: root.host.faint
              font.family: root.host.uiFont
              font.pixelSize: Style.font.caption
            }
          }
          Flow {
            width: parent.width
            spacing: Style.space(4)
            PlainText {
              text: root.host.t("serial.other")
              color: root.host.faint
              font.family: root.host.uiFont
              font.pixelSize: Style.font.caption
              height: otherSomething.height
              verticalAlignment: Text.AlignVCenter
            }
            Repeater {
              model: card.expanded ? card.choice.candidates.filter(function(c) { var l = card.choice.likely || card.choice.candidates[0]; return !l || c.fqbn !== l.fqbn }) : []
              Button {
                required property var modelData
                text: modelData.name
                foreground: root.host.fg
                fontFamily: root.host.uiFont
                fontSize: Style.font.bodySmall
                onClicked: { root.service.setBoard(card.modelData.port, modelData.fqbn); root.setChanging(card.modelData.port, false) }
                Accessible.name: text
              }
            }
            Button {
              id: otherSomething
              text: root.host.t("serial.somethingElse")
              foreground: root.host.fg
              fontFamily: root.host.uiFont
              fontSize: Style.font.bodySmall
              onClicked: { root.service.setBoard(card.modelData.port, null); root.setChanging(card.modelData.port, false) }
            }
          }
          Button {
            text: root.host.t("serial.workItOut")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.bodySmall
            onClicked: root.service.identifyBoard(card.modelData.port, null)
          }
        }
        Row {
          spacing: Style.space(6)
          visible: (card.choice.mode === "chosen" || card.choice.mode === "identified") && !root.changing[card.modelData.port]
          PlainText {
            anchors.verticalCenter: parent.verticalCenter
            text: root.host.t("serial.boardLine").arg(card.choice.name) + " · " + (card.choice.mode === "chosen" ? root.host.t("serial.boardYours") : root.host.t("serial.boardFrom").arg(card.choice.why || card.modelData.usbId))
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
          Button {
            visible: card.choice.mode === "chosen" || card.choice.candidates.length > 1
            text: root.host.t("serial.change")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.caption
            onClicked: root.setChanging(card.modelData.port, true)
          }
          Button {
            visible: card.choice.mode === "chosen"
            text: root.host.t("serial.forget")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.caption
            onClicked: root.service.setBoard(card.modelData.port, null)
          }
        }

        PlainText {
          width: parent.width
          wrapMode: Text.WrapAnywhere
          text: [root.host.t("serial.fact.adapter").arg(card.modelData.chip || card.modelData.product || "—"),
            card.modelData.usbId ? root.host.t("serial.fact.usbId").arg(card.modelData.usbId) : "",
            card.modelData.serialNo ? root.host.t("serial.fact.serial").arg(card.modelData.serialNo) : "",
            card.modelData.byId ? root.host.t("serial.fact.byId").arg(card.modelData.byId) : ""].filter(function(s) { return s !== "" }).join("\n")
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }

        Flow {
          width: parent.width
          spacing: Style.space(4)
          Button {
            visible: card.modelData.deviceId === ""
            text: root.host.t("serial.makeDevice")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.bodySmall
            opacity: card.modelData.status.isOpen ? 1 : 0.55
            onClicked: if (card.modelData.status.isOpen) { root.host.selectPort(card.modelData.port); root.adopting = true; root.adoptedNote = "" }
            Accessible.name: text
          }
          PlainText {
            visible: card.modelData.deviceId !== ""
            text: root.host.t("serial.isDevice").arg(card.modelData.deviceId)
            color: root.host.dim
            font.family: root.host.uiFont
            font.pixelSize: Style.font.caption
          }
          Button {
            visible: card.modelData.status.isOpen && card.modelData.status.key !== "flashing"
            text: root.host.t("serial.restart")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.bodySmall
            onClicked: root.service.resetPort(card.modelData.port, root.baud)
            Accessible.name: text
          }
          Button {
            text: root.host.t("serial.bootTitle") + (root.showBoot ? " ▴" : " ▾")
            foreground: root.host.fg
            fontFamily: root.host.uiFont
            fontSize: Style.font.caption
            onClicked: root.showBoot = !root.showBoot
          }
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          visible: card.modelData.status.isOpen || root.showBoot
          text: [card.modelData.status.isOpen ? root.host.t("serial.restartHint") : "", root.showBoot ? root.host.t("serial.bootBody") : ""].filter(function(s) { return s !== "" }).join("\n")
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
      }
    }
  }

  // ---- The monitor ----
  Column {
    width: parent.width
    spacing: Style.space(5)
    visible: !!root.selected

    PanelSeparator { width: parent.width; foreground: root.host ? root.host.fg : "white" }

    Flow {
      width: parent.width
      spacing: Style.space(4)
      Button {
        text: root.host ? root.host.t("serial.baud").arg(String(root.baud)) + " ▾" : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        // Takes effect the next time the port is opened.
        onClicked: root.baud = root.bauds[(root.bauds.indexOf(root.baud) + 1) % root.bauds.length]
        Accessible.name: text
      }
      Button {
        visible: root.isOpen
        text: root.host ? (root.paused ? root.host.t("serial.resumeN").arg(root.host.num(Math.max(0, root.allLines.length - root.pausedCount))) : root.host.t("serial.pause")) : ""
        selected: root.paused
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.togglePause()
      }
      Button {
        text: root.host ? root.host.t("serial.timestamps") : ""
        selected: root.timestamps
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.timestamps = !root.timestamps
      }
      Button {
        text: root.host ? root.host.t("serial.filterButton") : ""
        selected: filterField.visible
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: { if (filterField.visible && root.host.serialFilter === "") filterField.visible = false; else root.focusFilter() }
      }
      Button {
        text: root.host ? root.host.t("serial.copy") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.copyLog()
      }
      Button {
        text: root.host ? root.host.t("serial.clear") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.service.clearSerial(root.selected.port)
      }
      Button {
        text: root.host ? root.host.t("serial.chart") : ""
        selected: root.chart
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.chart = !root.chart
      }
    }

    Row {
      width: parent.width
      spacing: Style.space(6)
      visible: filterField.visible
      TextField {
        id: filterField
        width: parent.width - matchLabel.implicitWidth - parent.spacing
        visible: false
        text: root.host ? root.host.serialFilter : ""
        placeholderText: root.host ? root.host.t("serial.filterPlaceholder") : ""
        foreground: root.host ? root.host.fg : "white"
        font.family: "monospace"
        onTextChanged: if (root.host) root.host.serialFilter = text
      }
      PlainText {
        id: matchLabel
        anchors.verticalCenter: parent.verticalCenter
        text: root.host && root.host.serialFilter !== "" ? root.host.t("serial.matches").arg(root.host.num(root.matchCount)) : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.caption
      }
    }

    // Garbled text usually means another speed. Trying one only reopens the
    // port (Model.baudHint); nothing is written to the board.
    Flow {
      width: parent.width
      spacing: Style.space(4)
      visible: !!root.baudHint
      PlainText {
        width: parent.width
        wrapMode: Text.WordWrap
        text: root.host && root.baudHint ? root.host.t("serial.garbled").arg(String((root.selected && root.selected.baud) || root.baud)) : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
      Repeater {
        model: root.baudHint ? root.baudHint.suggest : []
        delegate: Button {
          required property var modelData
          text: root.host ? root.host.t("serial.tryBaud").arg(String(modelData)) : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          fontSize: Style.font.bodySmall
          onClicked: { root.baud = modelData; if (root.selected) root.service.openPort(root.selected.port, modelData, false) }
          Accessible.name: text
        }
      }
    }

    Rectangle {
      width: parent.width
      height: Style.space(230)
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
        Accessible.name: root.selected && root.host ? root.host.t("serial.logLabel").arg(root.selected.port) : ""
        // Newest at the bottom; follow sticks to the end until the person scrolls up.
        onMovementEnded: {
          if (!atYEnd && root.follow) root.seenSeq = root.lastSeq
          root.follow = atYEnd
        }

        delegate: Item {
          id: lineItem
          required property var modelData
          width: monitor.width
          height: lineText.implicitHeight
          Rectangle {
            anchors.fill: parent
            visible: lineItem.modelData.kind === "error" || (!!root.host && root.host.serialFilter !== "")
            color: lineItem.modelData.kind === "error" ? Qt.rgba(root.host.urgent.r, root.host.urgent.g, root.host.urgent.b, 0.10) : Qt.rgba(root.host.accent.r, root.host.accent.g, root.host.accent.b, 0.10)
          }
          PlainText {
            id: gutter
            width: Style.space(12)
            text: lineItem.modelData.glyph
            color: root.lineColor(lineItem.modelData.kind)
            font.family: "monospace"
            font.pixelSize: Style.font.bodySmall
            font.bold: lineItem.modelData.kind === "error"
          }
          PlainText {
            id: lineText
            anchors.left: gutter.right
            anchors.right: parent.right
            wrapMode: Text.WrapAnywhere
            text: (root.timestamps ? Model.clockText(lineItem.modelData.ts).slice(0, 8) + "  " : "") + lineItem.modelData.text
            color: root.lineColor(lineItem.modelData.kind)
            font.family: "monospace"
            font.pixelSize: Style.font.bodySmall
            font.italic: lineItem.modelData.kind === "info"
          }
        }
      }

      Column {
        anchors.centerIn: parent
        width: parent.width - Style.space(40)
        spacing: Style.space(4)
        visible: root.lines.length === 0 && !!root.selected
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          horizontalAlignment: Text.AlignHCenter
          text: !root.selected || !root.host ? "" : root.host.serialFilter !== "" && root.allLines.length ? root.host.t("serial.noMatch")
            : root.selected.status.key === "closed" ? root.host.t("serial.closedTitle")
            : root.selected.status.key === "denied" ? root.host.t("serial.access.title")
            : root.selected.status.key === "busy" ? root.host.t("serial.busy").arg(root.selected.holder || root.host.t("serial.anotherProgram"))
            : root.selected.status.key === "away" ? root.host.t("serial.away")
            : root.host.t("serial.listening").arg(root.host.num(root.selected.baud || root.baud))
          color: root.host ? root.host.fg : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          font.pixelSize: Style.font.bodySmall
          font.bold: true
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          horizontalAlignment: Text.AlignHCenter
          text: !root.selected || !root.host || root.host.serialFilter !== "" ? "" : root.selected.status.key === "closed" ? root.host.t("serial.closedBody")
            : root.selected.status.isOpen ? root.host.t("serial.listeningHint") : ""
          color: root.host ? root.host.dim : "white"
          font.family: root.host ? root.host.uiFont : Style.font.family
          font.pixelSize: Style.font.caption
        }
        Button {
          anchors.horizontalCenter: parent.horizontalCenter
          visible: !!root.selected && root.selected.status.key === "closed"
          text: root.host && root.selected ? root.host.t("serial.openAt").arg(String(root.baud)) : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          bordered: true
          onClicked: root.primary(root.selected)
        }
      }

      Button {
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.margins: Style.space(8)
        visible: root.lines.length > 0 && (!root.follow || root.paused)
        text: root.host ? (root.unseen > 0 || root.paused ? root.host.t("serial.jumpN").arg(root.host.num(root.paused ? Math.max(0, root.allLines.length - root.pausedCount) : root.unseen)) : root.host.t("serial.jump")) : ""
        foreground: root.host ? root.host.fg : "white"
        background: root.host ? Commons.Color.background : "transparent"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.caption
        bordered: true
        onClicked: { root.paused = false; root.follow = true; monitor.positionViewAtEnd() }
      }
    }

    // ---- Live values: the numbers the board prints, as small charts ----
    Flow {
      width: parent.width
      spacing: Style.space(10)
      visible: root.chart && root.series.length > 0
      Repeater {
        model: root.series
        Column {
          id: metricBox
          required property var modelData
          spacing: 1
          PlainText {
            text: metricBox.modelData.key + "  " + String(metricBox.modelData.last)
            color: root.host.fg
            font.family: "monospace"
            font.pixelSize: Style.font.caption
          }
          Canvas {
            id: spark
            width: Style.space(96)
            height: Style.space(20)
            readonly property var pts: metricBox.modelData.points
            readonly property color ink: root.host.accent
            onPtsChanged: requestPaint()
            onInkChanged: requestPaint()
            Accessible.role: Accessible.Graphic
            Accessible.name: root.host.t("serial.liveSpark").arg(metricBox.modelData.key).arg(root.host.num(pts.length))
            onPaint: {
              var ctx = getContext("2d")
              ctx.reset()
              var p = spark.pts
              if (!p || p.length < 2) return
              var lo = p[0].value, hi = p[0].value
              for (var i = 1; i < p.length; i++) { lo = Math.min(lo, p[i].value); hi = Math.max(hi, p[i].value) }
              if (hi === lo) { hi += 1; lo -= 1 }
              var t0 = p[0].ts, span = (p[p.length - 1].ts - t0) || 1
              ctx.strokeStyle = spark.ink
              ctx.lineWidth = 1.5
              ctx.beginPath()
              for (var j = 0; j < p.length; j++) {
                var x = (p[j].ts - t0) / span * (width - 2) + 1
                var y = height - 2 - (p[j].value - lo) / (hi - lo) * (height - 4)
                if (j === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
              }
              ctx.stroke()
            }
          }
        }
      }
    }

    // ---- Send: a person typing here is the approval ----
    // Shown while the port is open (closed, the log says how to open it). The
    // placeholder is drawn by the kit's text field, so only fixed words go there.
    Row {
      width: parent.width
      spacing: Style.space(4)
      visible: root.isOpen
      TextField {
        id: sendField
        width: parent.width - endingButton.width - sendButton.width - 2 * parent.spacing
        enabled: root.isOpen
        placeholderText: root.host ? root.host.t("serial.sendPlaceholder") : ""
        foreground: root.host ? root.host.fg : "white"
        font.family: "monospace"
        maximumLength: 1990
        onAccepted: { var t = text; root.send(t); text = "" }
        Keys.onUpPressed: root.historyMove(-1)
        Keys.onDownPressed: root.historyMove(1)
      }
      Button {
        id: endingButton
        text: root.host ? root.host.t("serial.ending." + root.ending) + " ▾" : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        fontSize: Style.font.bodySmall
        onClicked: root.ending = root.endings[(root.endings.indexOf(root.ending) + 1) % root.endings.length]
        Accessible.name: (root.host ? root.host.t("serial.endingName") + ": " : "") + text
      }
      Button {
        id: sendButton
        text: root.host ? root.host.t("serial.send") + " ⏎" : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        opacity: root.isOpen ? 1 : 0.55
        onClicked: if (root.isOpen) { var t = sendField.text; root.send(t); sendField.text = "" }
      }
    }
    Flow {
      width: parent.width
      spacing: Style.space(4)
      visible: root.isOpen && !!root.host && root.host.sendHistory.length > 0
      PlainText {
        text: root.host ? root.host.t("serial.quick") : ""
        color: root.host ? root.host.faint : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.caption
        height: Style.space(22)
        verticalAlignment: Text.AlignVCenter
      }
      Repeater {
        model: root.host ? Model.quickSends(root.host.sendHistory) : []
        Button {
          required property string modelData
          text: modelData
          foreground: root.host.fg
          fontFamily: "monospace"
          fontSize: Style.font.caption
          bordered: true
          onClicked: root.send(modelData)
          Accessible.name: root.host.t("serial.quickName").arg(modelData)
        }
      }
    }

    // ---- Make this a device (the bridge reads its lines; nothing is written) ----
    Column {
      width: parent.width
      spacing: Style.space(4)
      visible: root.adopting && root.isOpen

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
          width: parent.width - confirmButton.width - cancelAdopt.width - 2 * parent.spacing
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
        Button {
          id: cancelAdopt
          text: root.host ? root.host.t("action.cancel") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          onClicked: root.adopting = false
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

    // ---- Status line ----
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: !root.selected || !root.host ? "" : [root.bar.glyph + " " + root.stateWord(root.selected),
        root.host.t("serial.baud").arg(String(root.bar.baud || root.baud)),
        root.host.t("serial.sb.lines").arg(root.host.num(root.bar.lines)),
        root.selected.status.isOpen ? root.host.t("serial.sb.rate").arg(root.host.num(root.bar.rate)) : "",
        root.selected.status.isOpen ? root.host.t("serial.sb.last").arg(root.ageWords(root.bar.lastAgeMs)) : "",
        root.paused ? root.host.t("serial.sb.paused") : ""].filter(function(s) { return s !== "" }).join("  ·  ")
      color: root.host ? root.host.faint : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
  }
}
