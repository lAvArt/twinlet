// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

import QtQuick

// Every string the panel draws is plain text: device names, metric values,
// serial lines, USB product strings and event messages are untrusted, and a
// markup-shaped one (say "<img src=...>") must show literally, never load
// anything. tests/plugin/model-test.js checks every Text in the plugin is
// either this component or sets Text.PlainText itself.
Text {
  textFormat: Text.PlainText
}
