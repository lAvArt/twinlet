// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Conveniences for generated model types.

use crate::model::Value;

impl From<f64> for Value {
    fn from(v: f64) -> Self {
        Value::Number(v)
    }
}

impl From<i64> for Value {
    fn from(v: i64) -> Self {
        Value::Number(v as f64)
    }
}

impl From<bool> for Value {
    fn from(v: bool) -> Self {
        Value::Bool(v)
    }
}

impl From<&str> for Value {
    fn from(v: &str) -> Self {
        Value::String(v.to_string())
    }
}

impl From<String> for Value {
    fn from(v: String) -> Self {
        Value::String(v)
    }
}

impl Value {
    /// The number, or 0/1 for booleans (how contexts aggregate booleans), or `None` for strings.
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Number(n) => Some(*n),
            Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
            Value::String(_) => None,
        }
    }

    /// The metric kind this value has.
    pub fn kind(&self) -> crate::model::MetricKind {
        match self {
            Value::Number(_) => crate::model::MetricKind::Number,
            Value::Bool(_) => crate::model::MetricKind::Boolean,
            Value::String(_) => crate::model::MetricKind::String,
        }
    }
}
