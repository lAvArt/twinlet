// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! [`ApiError`]: the one error type of every control-API call and service, rendered from the
//! templates in `contracts/errors.json`.

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

pub use crate::errors_gen::{ErrorCode, JSON_RPC_CODE};

/// JSON-RPC code for a request whose params violate the method's schema (`data.code = INVALID_PARAMS`).
pub const JSON_RPC_INVALID_PARAMS: i64 = -32602;
/// JSON-RPC code for an unknown method.
pub const JSON_RPC_METHOD_NOT_FOUND: i64 = -32601;
/// JSON-RPC code for a line that is not valid JSON.
pub const JSON_RPC_PARSE_ERROR: i64 = -32700;
/// JSON-RPC code for a message that is JSON but not a valid request.
pub const JSON_RPC_INVALID_REQUEST: i64 = -32600;

/// A contract error: a stable code plus the values for its message and hint placeholders and any
/// extra machine-readable data. `message()` and `hint()` render the English templates.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    /// Stable code from `errors.json`.
    pub code: ErrorCode,
    /// Placeholder values (`{device}` -> `details["device"]`) and extra data.
    pub details: Map<String, Value>,
}

impl ApiError {
    /// An error with no details yet.
    pub fn new(code: ErrorCode) -> Self {
        ApiError {
            code,
            details: Map::new(),
        }
    }

    /// Add one detail (builder style).
    pub fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.details.insert(key.to_owned(), value.into());
        self
    }

    /// `INVALID_PARAMS` with a plain-language detail.
    pub fn invalid_params(detail: impl Into<String>) -> Self {
        ApiError::new(ErrorCode::InvalidParams).with("detail", detail.into())
    }

    /// `NOT_FOUND` for `kind` (e.g. "device") called `id`.
    pub fn not_found(kind: &str, id: &str) -> Self {
        ApiError::new(ErrorCode::NotFound).with("kind", kind).with("id", id)
    }

    /// `ALREADY_EXISTS` for `kind` called `id`.
    pub fn already_exists(kind: &str, id: &str) -> Self {
        ApiError::new(ErrorCode::AlreadyExists)
            .with("kind", kind)
            .with("id", id)
    }

    /// `UNSUPPORTED` with a plain-language detail.
    pub fn unsupported(detail: impl Into<String>) -> Self {
        ApiError::new(ErrorCode::Unsupported).with("detail", detail.into())
    }

    /// `INTERNAL` with a plain-language detail.
    pub fn internal(detail: impl Into<String>) -> Self {
        ApiError::new(ErrorCode::Internal).with("detail", detail.into())
    }

    /// `NETWORK_DISABLED`.
    pub fn network_disabled() -> Self {
        ApiError::new(ErrorCode::NetworkDisabled)
    }

    /// `DAEMON_UNAVAILABLE` with an optional technical reason kept in `details.reason`.
    pub fn daemon_unavailable(reason: impl Into<String>) -> Self {
        ApiError::new(ErrorCode::DaemonUnavailable).with("reason", reason.into())
    }

    /// The rendered, plain-language message.
    pub fn message(&self) -> String {
        render(self.code.message_template(), &self.details)
    }

    /// The rendered hint (one concrete next step).
    pub fn hint(&self) -> String {
        render(self.code.hint_template(), &self.details)
    }

    /// Whether trying again later can succeed.
    pub fn retryable(&self) -> bool {
        self.code.retryable()
    }

    /// The JSON-RPC error code this error travels with: -32602 for INVALID_PARAMS, else -32000.
    pub fn rpc_code(&self) -> i64 {
        if self.code == ErrorCode::InvalidParams {
            JSON_RPC_INVALID_PARAMS
        } else {
            JSON_RPC_CODE
        }
    }

    /// The error object of `errors.json` (`{code, message, hint, retryable, details}`).
    pub fn to_object(&self) -> Value {
        let mut o = Map::new();
        o.insert("code".into(), Value::from(self.code.as_str()));
        o.insert("message".into(), Value::from(self.message()));
        o.insert("hint".into(), Value::from(self.hint()));
        o.insert("retryable".into(), Value::from(self.retryable()));
        if !self.details.is_empty() {
            o.insert("details".into(), Value::Object(self.details.clone()));
        }
        Value::Object(o)
    }

    /// Rebuild from an error object received from another process. An unknown code (a newer daemon)
    /// becomes INTERNAL with the original message kept in `details.detail`.
    pub fn from_object(v: &Value) -> ApiError {
        let code = v.get("code").and_then(Value::as_str);
        let details = v.get("details").and_then(Value::as_object).cloned().unwrap_or_default();
        match code.and_then(ErrorCode::parse) {
            Some(code) => ApiError { code, details },
            None => {
                let msg = v.get("message").and_then(Value::as_str).unwrap_or("unknown error");
                ApiError::internal(format!("{} ({})", msg, code.unwrap_or("no code")))
            }
        }
    }
}

/// Fill `{name}` placeholders from `details`. Strings are inserted as-is, arrays are joined with
/// ", ", other values use their JSON text. A placeholder without a value is left visible so a missing
/// detail is noticed rather than silently dropped.
pub fn render(template: &str, details: &Map<String, Value>) -> String {
    let mut out = String::with_capacity(template.len() + 16);
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('}') {
            Some(end) if after[..end].chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && end > 0 => {
                let key = &after[..end];
                match details.get(key) {
                    Some(v) => out.push_str(&value_text(v)),
                    None => {
                        out.push('{');
                        out.push_str(key);
                        out.push('}');
                    }
                }
                rest = &after[end + 1..];
            }
            _ => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(value_text).collect::<Vec<_>>().join(", "),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message())
    }
}

impl std::error::Error for ApiError {}

impl Serialize for ApiError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.to_object().serialize(s)
    }
}

impl<'de> Deserialize<'de> for ApiError {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = Value::deserialize(d)?;
        Ok(ApiError::from_object(&v))
    }
}

impl From<serde_json::Error> for ApiError {
    /// A (de)serialisation failure of params is the caller's fault: INVALID_PARAMS.
    fn from(e: serde_json::Error) -> Self {
        ApiError::invalid_params(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn renders_the_contract_example() {
        let e = ApiError::new(ErrorCode::DeviceOffline)
            .with("device", "Garden Pi")
            .with("ago", "3 hours ago");
        assert_eq!(
            e.message(),
            "\"Garden Pi\" was last seen 3 hours ago. It cannot receive this now."
        );
        assert_eq!(
            e.to_object(),
            json!({
                "code": "DEVICE_OFFLINE",
                "message": "\"Garden Pi\" was last seen 3 hours ago. It cannot receive this now.",
                "hint": "Check its power and network, then run device_show. For a simulated device, call sim_start.",
                "retryable": true,
                "details": {"device": "Garden Pi", "ago": "3 hours ago"}
            })
        );
        assert_eq!(e.rpc_code(), -32000);
    }

    #[test]
    fn arrays_join_and_missing_placeholders_stay_visible() {
        let e = ApiError::new(ErrorCode::BoardAmbiguous)
            .with("port", "/dev/ttyACM0")
            .with("candidates", json!(["esp32s3", "esp32c3"]));
        assert_eq!(
            e.message(),
            "The board on /dev/ttyACM0 could be any of: esp32s3, esp32c3."
        );
        let e = ApiError::new(ErrorCode::NotFound).with("kind", "device");
        assert_eq!(e.message(), "There is no device called \"{id}\".");
    }

    #[test]
    fn object_round_trip_and_unknown_codes() {
        let e = ApiError::not_found("device", "x");
        assert_eq!(ApiError::from_object(&e.to_object()), e);
        let unknown = ApiError::from_object(&json!({"code": "FROM_THE_FUTURE", "message": "m"}));
        assert_eq!(unknown.code, ErrorCode::Internal);
        assert_eq!(ApiError::invalid_params("bad").rpc_code(), -32602);
    }
}
