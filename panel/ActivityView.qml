// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

pragma ComponentBehavior: Bound

import QtQuick
import qs.Commons
import qs.Ui
import "../lib/model.js" as Model

// The Activity tab: waiting approvals on top, running jobs (compile, flash,
// downloads) as one line each, then events, newest first.
Column {
  id: root
  property var host: null

  readonly property var service: root.host ? root.host.service : null
  readonly property var approvalRows: service ? Model.approvalRows(service.approvals, service.approvalMethods, root.host.now).filter(function(a) { return !a.expired }) : []
  readonly property var eventRows: service ? Model.eventRows(service.events, root.host.now) : []
  readonly property var jobRows: {
    if (!service) return []
    var out = []
    for (var id in service.jobs) {
      var j = service.jobs[id]
      var phase = Model.clean(j.phase || j.kind, 60)
      var pct = typeof j.percent === "number" ? root.host.t("job.percent").arg(root.host.num(Math.round(j.percent))) : ""
      out.push({ id: id, text: [phase, pct, Model.clean(j.line || "", 120)].filter(function(s) { return s !== "" }).join(" · ") })
    }
    return out
  }

  spacing: Style.space(8)

  PlainText {
    visible: root.approvalRows.length > 0
    text: root.host ? root.host.t("activity.waiting") : ""
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.caption
  }

  Repeater {
    model: root.approvalRows
    ApprovalCard {
      required property var modelData
      width: root.width
      host: root.host
      approval: modelData
    }
  }

  Repeater {
    model: root.jobRows
    PlainText {
      required property var modelData
      width: root.width
      elide: Text.ElideRight
      text: "↻ " + modelData.text
      color: root.host.fg
      font.family: root.host.uiFont
      font.pixelSize: Style.font.bodySmall
    }
  }

  PlainText {
    visible: root.eventRows.length > 0
    text: root.host ? root.host.t("activity.recent") : ""
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.caption
  }

  Column {
    width: parent.width
    spacing: Style.space(2)
    Repeater {
      model: root.eventRows.slice(0, 40)
      Item {
        id: ev
        required property var modelData
        width: root.width
        height: Math.max(evText.implicitHeight, evAge.implicitHeight)
        PlainText {
          id: evText
          anchors.left: parent.left
          anchors.right: evAge.left
          anchors.rightMargin: Style.space(8)
          elide: Text.ElideRight
          text: ev.modelData.glyph + "  " + ev.modelData.message
          color: root.host.fg
          font.family: root.host.uiFont
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          id: evAge
          anchors.right: parent.right
          text: root.host.ageText(ev.modelData.age)
          color: root.host.faint
          font.family: root.host.uiFont
          font.pixelSize: Style.font.caption
        }
      }
    }
  }

  PlainText {
    visible: root.eventRows.length === 0 && root.approvalRows.length === 0 && root.jobRows.length === 0
    text: root.host ? root.host.t("activity.empty") : ""
    color: root.host ? root.host.dim : "white"
    font.family: root.host ? root.host.uiFont : Style.font.family
    font.pixelSize: Style.font.body
  }
}
