// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// JSON-RPC 2.0 over the daemon's control socket, one message per line
// (contracts/control-api/methods.json "transport"). Pure functions only, so the
// same code runs in the shell (Service.qml) and under node (tests/plugin/).
// The QML side owns the socket; this file only builds and reads lines.

var CONTRACTS_VERSION = 1

// A line longer than this is dropped rather than parsed: a misbehaving peer
// must not make the shell build a huge object.
var MAX_LINE = 1024 * 1024

// What the panel and the bar widget listen to. `logs` is left out on purpose:
// device logs belong to the studio, and the panel never needs them.
var TOPICS = ["devices", "telemetry", "events", "approvals", "jobs", "serial", "sims", "contexts"]

function helloParams(version) {
  return { client: "plugin", version: String(version || "0.0.0"), contracts_version: CONTRACTS_VERSION }
}

function encodeRequest(id, method, params) {
  return JSON.stringify({ jsonrpc: "2.0", id: id, method: String(method), params: params || {} }) + "\n"
}

// Reads one line from the socket. Returns one of
//   { type: "response", id, result } / { type: "response", id, error }
//   { type: "notification", method, params }
//   { type: "invalid", reason }
function parseLine(line) {
  var text = String(line === undefined || line === null ? "" : line)
  if (text.length > MAX_LINE) return { type: "invalid", reason: "too-long" }
  text = text.trim()
  if (text === "") return { type: "invalid", reason: "empty" }
  var msg
  try { msg = JSON.parse(text) } catch (e) { return { type: "invalid", reason: "json" } }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return { type: "invalid", reason: "shape" }
  if (msg.jsonrpc !== "2.0") return { type: "invalid", reason: "version" }
  if (typeof msg.method === "string" && msg.id === undefined) {
    var p = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {}
    return { type: "notification", method: msg.method, params: p }
  }
  if (msg.id !== undefined && msg.id !== null) {
    if (msg.error && typeof msg.error === "object") return { type: "response", id: msg.id, error: msg.error }
    if ("result" in msg) return { type: "response", id: msg.id, result: msg.result }
  }
  return { type: "invalid", reason: "shape" }
}

function clip(s, max) {
  var t = typeof s === "string" ? s : (s === undefined || s === null ? "" : String(s))
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}

// An error as the panel shows it: errors.json `title` is not on the wire, so
// the first sentence of `message` stands in as the bold part. The code stays
// out of the sentence and goes to the details line.
function errorInfo(error) {
  var e = error && typeof error === "object" ? error : {}
  var d = e.data && typeof e.data === "object" ? e.data : {}
  var code = typeof d.code === "string" ? d.code : (e.code === -32601 ? "UNSUPPORTED" : "INTERNAL")
  return {
    code: clip(code, 40),
    message: clip(d.message || e.message || "", 300),
    hint: clip(d.hint || "", 300),
    retryable: d.retryable === true
  }
}

// `approval_required` is a normal answer, not an error (defs ApprovalRequired).
function isApprovalRequired(result) {
  return !!result && typeof result === "object" && result.status === "approval_required"
    && !!result.approval && typeof result.approval.id === "string"
}

if (typeof module !== "undefined") {
  module.exports = {
    CONTRACTS_VERSION: CONTRACTS_VERSION,
    MAX_LINE: MAX_LINE,
    TOPICS: TOPICS,
    helloParams: helloParams,
    encodeRequest: encodeRequest,
    parseLine: parseLine,
    errorInfo: errorInfo,
    isApprovalRequired: isApprovalRequired
  }
}
