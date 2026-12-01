// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui

// One waiting approval: what the agent wants, what it changes, Deny and
// Approve. Neither button takes focus, and no key approves: only a click on
// Approve does (05-ux.md: Approve is never the focused control; Enter does not
// approve). "Always allow" exists only for device commands.
Rectangle {
  id: root
  property var host: null
  property var approval: null

  property bool always: false

  width: parent ? parent.width : 0
  height: col.implicitHeight + Style.space(16)
  radius: Style.cornerRadius
  color: root.host ? root.host.tint : "transparent"
  border.width: 1
  border.color: root.host ? Qt.rgba(root.host.accent.r, root.host.accent.g, root.host.accent.b, 0.7) : "transparent"
  Accessible.role: Accessible.Grouping
  Accessible.name: root.host && approval ? root.host.t(approval.kindKey) + ". " + approval.summary : ""

  Column {
    id: col
    anchors.left: parent.left
    anchors.right: parent.right
    anchors.verticalCenter: parent.verticalCenter
    anchors.margins: Style.space(8)
    spacing: Style.space(5)

    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.host && root.approval ? "! " + root.host.t(root.approval.kindKey) : ""
      color: root.host ? root.host.fg : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.body
      font.bold: true
    }
    PlainText {
      width: parent.width
      wrapMode: Text.Wrap
      text: root.approval ? root.approval.summary : ""
      color: root.host ? root.host.fg : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.body
    }
    Repeater {
      model: root.approval ? root.approval.effects : []
      PlainText {
        required property string modelData
        width: col.width
        wrapMode: Text.Wrap
        text: "· " + modelData
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
    }

    Flow {
      width: parent.width
      spacing: Style.space(6)
      Button {
        text: root.host ? root.host.t("approval.deny") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        focusable: false
        onClicked: root.host.service.decide(root.approval.id, "deny", false)
        Accessible.name: text
      }
      Button {
        text: root.host ? root.host.t("approval.approve") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        focusable: false
        onClicked: root.host.service.decide(root.approval.id, "approve", root.always)
        Accessible.name: text
      }
      Button {
        visible: !!root.approval && root.approval.canAlways
        text: root.host ? (root.always ? "☑ " : "☐ ") + root.host.t("approval.always") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        focusable: false
        onClicked: root.always = !root.always
      }
    }

    PlainText {
      text: root.host && root.approval ? root.host.t("approval.expires").arg(root.approval.remaining) : ""
      color: root.host ? root.host.faint : "white"
      font.family: root.host ? root.host.uiFont : Style.font.family
      font.pixelSize: Style.font.caption
    }
  }
}
