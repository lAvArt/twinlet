// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui

// Shown instead of the tabs until Twinlet is installed and running
// (05-ux.md "Setup states"): set up, progress, failures, no ready-made build,
// shell restart, and a daemon that is starting, stopped or mismatched.
Column {
  id: root
  property var host: null

  readonly property var service: root.host ? root.host.service : null
  readonly property var view: root.host ? root.host.setupView : null
  readonly property string daemonState: root.host ? root.host.daemonState : "stopped"

  // When setup is done but the daemon is not connected, the screen is about the daemon.
  readonly property string screen: view ? view.screen
    : (daemonState === "failed" ? "daemon-failed" : (daemonState === "incompatible" ? "daemon-incompatible" : "daemon-starting"))

  readonly property string titleText: {
    if (!root.host) return ""
    switch (screen) {
    case "daemon-failed": return root.host.t("daemon.failed.title")
    case "daemon-incompatible": return root.host.t("daemon.incompatible.title")
    case "daemon-starting": return root.host.t("daemon.starting")
    default: return view && view.titleKey ? root.host.t(view.titleKey) : ""
    }
  }

  readonly property string bodyText: {
    if (!root.host) return ""
    switch (screen) {
    case "daemon-failed": return root.host.t("daemon.failed.body")
    case "daemon-incompatible": return root.host.t("daemon.incompatible.body")
    case "daemon-starting": return ""
    case "fresh": return root.host.t("setup.fresh.body").arg(root.host.num(view.megabytes || 9))
    default: return view && view.bodyKey ? root.host.t(view.bodyKey) : ""
    }
  }

  readonly property string actionText: {
    if (!root.host) return ""
    if (screen === "daemon-failed") return root.host.t("action.startIt")
    if (screen === "daemon-incompatible") return root.host.t("action.setUp")
    return view && view.actionKey ? root.host.t(view.actionKey) : ""
  }

  function act() {
    if (!service) return
    if (screen === "daemon-failed") { service.startManually(); return }
    if (screen === "daemon-incompatible") { service.runSetup(service.setup.phase === "update-ready" ? "update" : "install"); return }
    if (!view) return
    if (view.action === "copyRestart") root.host.copy(view.command)
    else if (view.action) service.runSetup(view.action)
  }

  spacing: Style.space(8)

  PlainText {
    width: parent.width
    wrapMode: Text.Wrap
    text: root.titleText
    color: root.host ? root.host.fg : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.title
    font.bold: true
  }

  PlainText {
    width: parent.width
    wrapMode: Text.Wrap
    visible: text !== ""
    text: root.bodyText
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.body
  }

  // The restart command, as the user would type it.
  PlainText {
    visible: root.screen === "restart"
    text: root.view && root.view.command ? root.view.command : ""
    color: root.host ? root.host.fg : "white"
    font.family: "monospace"
    font.pixelSize: Style.font.body
  }

  // ---- Progress: a bar with the step in words ----
  Column {
    width: parent.width
    spacing: Style.space(4)
    visible: root.screen === "progress"

    Rectangle {
      id: track
      width: parent.width
      height: Style.space(6)
      radius: Style.cornerRadius > 0 ? height / 2 : 0
      color: root.host ? root.host.hairline : "transparent"
      clip: true

      readonly property bool determinate: root.view && typeof root.view.percent === "number"

      Rectangle {
        visible: track.determinate
        height: parent.height
        radius: parent.radius
        width: track.determinate ? parent.width * root.view.percent / 100 : 0
        color: root.host ? root.host.accent : "white"
        Behavior on width { NumberAnimation { duration: Style.duration(200); easing.type: Easing.OutCubic } }
      }

      // Unknown length (a source build): a constant sweep, still when
      // animations are off.
      Rectangle {
        id: sweep
        visible: !track.determinate
        height: parent.height
        width: parent.width * 0.25
        radius: parent.radius
        color: root.host ? root.host.accent : "white"
        NumberAnimation on x {
          running: sweep.visible && root.visible && Style.duration(1000) > 0
          loops: Animation.Infinite
          from: -sweep.width
          to: track.width
          duration: 1400
          easing.type: Easing.Linear
        }
      }
    }

    PlainText {
      width: parent.width
      elide: Text.ElideRight
      visible: text !== ""
      text: root.view && root.view.lastLine ? root.view.lastLine : ""
      color: root.host ? root.host.faint : "white"
      font.family: "monospace"
      font.pixelSize: Style.font.caption
    }
  }

  PlainText {
    width: parent.width
    wrapMode: Text.Wrap
    visible: root.screen === "failed" && !!root.view && !!root.view.detail
    text: root.host && root.view && root.view.detail ? root.host.t("setup.details").arg(root.view.detail) : ""
    color: root.host ? root.host.faint : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.caption
  }

  Button {
    visible: root.actionText !== ""
    text: root.actionText
    foreground: root.host ? root.host.fg : "white"
    fontFamily: root.host ? root.host.uiFont : Style.font.family
    bordered: true
    onClicked: root.act()
    Accessible.name: text
  }

  // The first-run screen and the footer carry the attribution (06-branding-marketing.md).
  PlainText {
    visible: root.screen === "fresh"
    width: parent.width
    wrapMode: Text.Wrap
    text: root.host ? root.host.t("footer.poweredTip") : ""
    color: root.host ? root.host.faint : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.caption
  }
}
