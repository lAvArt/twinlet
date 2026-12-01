// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui

// Cards above the tabs: "Update ready", "the map window needs a browser", and
// the last action that failed, in the daemon's own plain words (errors.json:
// the sentence first, the code only on a details line).
Column {
  id: root
  property var host: null

  readonly property var service: root.host ? root.host.service : null
  readonly property bool updateReady: !!service && service.setup.phase === "update-ready" && !!root.host && root.host.showTabs
  readonly property var err: service ? service.lastError : null
  readonly property bool browserMissing: !!service && service.browserMissing
  // A cancelled USB prompt and a missing browser have their own cards.
  readonly property bool showError: !!err && err.code !== "BROWSER_MISSING"

  spacing: Style.space(8)
  visible: updateReady || browserMissing || showError

  // ---- Update ready ----
  Rectangle {
    width: parent.width
    visible: root.updateReady
    height: updateCol.implicitHeight + Style.space(16)
    radius: Style.cornerRadius
    color: root.host ? root.host.tint : "transparent"
    border.width: 1
    border.color: root.host ? root.host.hairline : "transparent"

    Column {
      id: updateCol
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      anchors.margins: Style.space(8)
      spacing: Style.space(6)

      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host && root.service ? root.host.t("update.title").arg(root.service.setup.locked || "").arg(root.host.num(Math.max(1, Math.round((root.service.setup.bytes || 0) / 1048576)))) : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.body
        font.bold: true
      }
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("update.body") : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
      Button {
        text: root.host ? root.host.t("action.update") : ""
        foreground: root.host ? root.host.fg : "white"
        fontFamily: root.host ? root.host.uiFont : Style.font.family
        bordered: true
        onClicked: root.service.runSetup("update")
        Accessible.name: text
      }
    }
  }

  // ---- No browser for the studio ----
  Rectangle {
    width: parent.width
    visible: root.browserMissing
    height: browserCol.implicitHeight + Style.space(16)
    radius: Style.cornerRadius
    color: root.host ? root.host.tint : "transparent"
    border.width: 1
    border.color: root.host ? root.host.hairline : "transparent"

    Column {
      id: browserCol
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      anchors.margins: Style.space(8)
      spacing: Style.space(6)

      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.host ? root.host.t("browser.title") : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.body
        font.bold: true
      }
      PlainText {
        text: root.host ? root.host.t("browser.command") : ""
        color: root.host ? root.host.fg : "white"
        font.family: "monospace"
        font.pixelSize: Style.font.body
      }
      Row {
        spacing: Style.space(6)
        Button {
          text: root.host ? root.host.t("action.copyCommand") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          onClicked: root.host.copy(root.host.t("browser.command"))
        }
        Button {
          text: root.host ? root.host.t("action.close") : ""
          foreground: root.host ? root.host.fg : "white"
          fontFamily: root.host ? root.host.uiFont : Style.font.family
          onClicked: { root.service.browserMissing = false; root.service.clearError() }
        }
      }
    }
  }

  // ---- The last failed action ----
  Rectangle {
    width: parent.width
    visible: root.showError
    height: errCol.implicitHeight + Style.space(16)
    radius: Style.cornerRadius
    color: root.host ? root.host.tint : "transparent"
    border.width: 1
    border.color: root.host ? Qt.rgba(root.host.urgent.r, root.host.urgent.g, root.host.urgent.b, 0.6) : "transparent"

    Column {
      id: errCol
      anchors.left: parent.left
      anchors.right: closeErr.left
      anchors.verticalCenter: parent.verticalCenter
      anchors.margins: Style.space(8)
      spacing: Style.space(4)

      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        text: root.err ? root.err.message : ""
        color: root.host ? root.host.fg : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.body
        font.bold: true
      }
      PlainText {
        width: parent.width
        wrapMode: Text.Wrap
        visible: text !== ""
        text: root.err ? root.err.hint : ""
        color: root.host ? root.host.dim : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.bodySmall
      }
      PlainText {
        width: parent.width
        text: root.host && root.err ? root.host.t("error.details").arg(root.err.code + " · " + root.err.action) : ""
        color: root.host ? root.host.faint : "white"
        font.family: root.host ? root.host.uiFont : Style.font.family
        font.pixelSize: Style.font.caption
      }
    }

    Button {
      id: closeErr
      anchors.right: parent.right
      anchors.top: parent.top
      anchors.margins: Style.space(4)
      iconText: "×"
      tooltipText: root.host ? root.host.t("action.close") : ""
      foreground: root.host ? root.host.fg : "white"
      onClicked: root.service.clearError()
      Accessible.name: tooltipText
    }
  }
}
