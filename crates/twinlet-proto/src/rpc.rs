// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! JSON-RPC 2.0 framing of the control API: one message per line on the Unix socket, one message per
//! text frame on the studio WebSocket (`methods.json` `transport`, `handshake`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{ApiError, ErrorCode, JSON_RPC_INVALID_REQUEST, JSON_RPC_METHOD_NOT_FOUND, JSON_RPC_PARSE_ERROR};

/// The handshake method. It is not in `methods.json`; its shape is fixed by `handshake` there.
pub const HELLO: &str = "hello";

/// Who is connecting (`hello.params.client`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientKind {
    /// The omarchy-shell plugin.
    Plugin,
    /// The studio web app.
    Studio,
    /// `twinlet <noun> <verb>`.
    Cli,
    /// `twinlet mcp`.
    Mcp,
    /// Tests.
    Test,
}

/// `hello` params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloParams {
    /// Who is connecting.
    pub client: ClientKind,
    /// The client's version.
    pub version: String,
    /// Must equal [`crate::CONTRACTS_VERSION`].
    pub contracts_version: i64,
}

/// `hello` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloResult {
    /// The daemon's version.
    pub daemon_version: String,
    /// The daemon's contracts version.
    pub contracts_version: i64,
}

/// A request (has an `id`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    /// Always "2.0".
    pub jsonrpc: String,
    /// Number or string chosen by the caller, echoed in the response.
    pub id: Value,
    /// Method name.
    pub method: String,
    /// Params object (an absent `params` is read as `{}`).
    #[serde(default = "empty_object")]
    pub params: Value,
}

fn empty_object() -> Value {
    Value::Object(Map::new())
}

/// The `error` member of a response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    /// -32000 for contract errors, -32602 for INVALID_PARAMS, -32601 unknown method, -32700/-32600 framing.
    pub code: i64,
    /// Rendered message.
    pub message: String,
    /// The `errors.json` error object.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    /// The wire form of a contract error.
    pub fn from_api(e: &ApiError) -> RpcError {
        RpcError {
            code: e.rpc_code(),
            message: e.message(),
            data: Some(e.to_object()),
        }
    }

    /// -32601. `data` carries an UNSUPPORTED error object so clients can always read `data.code`.
    pub fn method_not_found(method: &str) -> RpcError {
        let e = ApiError::unsupported(format!("There is no control-API method called \"{method}\"."));
        RpcError {
            code: JSON_RPC_METHOD_NOT_FOUND,
            message: e.message(),
            data: Some(e.to_object()),
        }
    }

    /// -32700 for a line that is not JSON.
    pub fn parse_error(detail: &str) -> RpcError {
        let e = ApiError::invalid_params(format!("Not valid JSON: {detail}"));
        RpcError {
            code: JSON_RPC_PARSE_ERROR,
            message: e.message(),
            data: Some(e.to_object()),
        }
    }

    /// -32600 for JSON that is not a request.
    pub fn invalid_request(detail: &str) -> RpcError {
        let e = ApiError::invalid_params(detail.to_string());
        RpcError {
            code: JSON_RPC_INVALID_REQUEST,
            message: e.message(),
            data: Some(e.to_object()),
        }
    }

    /// Back to a contract error on the client side.
    pub fn to_api_error(&self) -> ApiError {
        match &self.data {
            Some(d) if d.get("code").is_some() => ApiError::from_object(d),
            _ => match self.code {
                JSON_RPC_METHOD_NOT_FOUND => ApiError::unsupported(self.message.clone()),
                -32602 | JSON_RPC_INVALID_REQUEST | JSON_RPC_PARSE_ERROR => {
                    ApiError::invalid_params(self.message.clone())
                }
                _ => ApiError::new(ErrorCode::Internal).with("detail", self.message.clone()),
            },
        }
    }
}

/// A response: exactly one of `result` and `error`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    /// Always "2.0".
    pub jsonrpc: String,
    /// The request's id (`null` when the request could not be read).
    pub id: Value,
    /// Success value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// Failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    /// A success response.
    pub fn ok(id: Value, result: Value) -> Response {
        Response {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    /// A failure response.
    pub fn err(id: Value, error: RpcError) -> Response {
        Response {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(error),
        }
    }

    /// `Ok(result)` or the contract error.
    pub fn into_result(self) -> Result<Value, ApiError> {
        match (self.result, self.error) {
            (_, Some(e)) => Err(e.to_api_error()),
            (Some(r), None) => Ok(r),
            (None, None) => Err(ApiError::internal("response has neither result nor error")),
        }
    }
}

/// Any message read from a connection.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    /// A request (has `id` and `method`).
    Request(Request),
    /// A notification (`method`, no `id`).
    Notification {
        /// Method name.
        method: String,
        /// Params.
        params: Value,
    },
    /// A response (has `id`, no `method`).
    Response(Response),
}

/// Classify one message. On failure returns the error response to send back (id `null`).
pub fn parse_incoming(text: &str) -> Result<Incoming, RpcError> {
    let v: Value =
        serde_json::from_str(text.trim_end_matches(['\r', '\n'])).map_err(|e| RpcError::parse_error(&e.to_string()))?;
    let obj = v
        .as_object()
        .ok_or_else(|| RpcError::invalid_request("A message must be a JSON object."))?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(RpcError::invalid_request("\"jsonrpc\" must be \"2.0\"."));
    }
    let has_id = obj.contains_key("id");
    match (obj.get("method"), has_id) {
        (Some(Value::String(_)), true) => serde_json::from_value(v)
            .map(Incoming::Request)
            .map_err(|e| RpcError::invalid_request(&e.to_string())),
        (Some(Value::String(m)), false) => Ok(Incoming::Notification {
            method: m.clone(),
            params: obj.get("params").cloned().unwrap_or_else(empty_object),
        }),
        (None, true) => serde_json::from_value(v)
            .map(Incoming::Response)
            .map_err(|e| RpcError::invalid_request(&e.to_string())),
        _ => Err(RpcError::invalid_request(
            "A message needs a string \"method\" or an \"id\".",
        )),
    }
}

/// One request as a line (with trailing newline).
pub fn request_line(id: impl Into<Value>, method: &str, params: Value) -> String {
    line(&serde_json::json!({"jsonrpc": "2.0", "id": id.into(), "method": method, "params": params}))
}

/// One notification as a line.
pub fn notification_line(method: &str, params: Value) -> String {
    line(&serde_json::json!({"jsonrpc": "2.0", "method": method, "params": params}))
}

/// One response as a line.
pub fn response_line(r: &Response) -> String {
    line(&serde_json::to_value(r).expect("responses always serialise"))
}

/// Serialise `v` compactly and append `\n`. Compact JSON never contains a raw newline.
pub fn line(v: &Value) -> String {
    let mut s = serde_json::to_string(v).expect("JSON values always serialise");
    s.push('\n');
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_messages() {
        let r = parse_incoming(r#"{"jsonrpc":"2.0","id":1,"method":"device.list","params":{}}"#).unwrap();
        assert!(matches!(r, Incoming::Request(ref q) if q.method == "device.list"));
        let n = parse_incoming(r#"{"jsonrpc":"2.0","method":"map.changed","params":{"what":"home"}}"#).unwrap();
        assert!(matches!(n, Incoming::Notification { ref method, .. } if method == "map.changed"));
        let s = parse_incoming(r#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#).unwrap();
        assert!(matches!(s, Incoming::Response(_)));
        assert_eq!(parse_incoming("nope").unwrap_err().code, -32700);
        assert_eq!(parse_incoming("[]").unwrap_err().code, -32600);
    }

    #[test]
    fn error_round_trip() {
        let e = ApiError::not_found("device", "x");
        let r = Response::err(json!(3), RpcError::from_api(&e));
        let back: Response = serde_json::from_str(&response_line(&r)).unwrap();
        assert_eq!(back.into_result().unwrap_err(), e);
    }
}
