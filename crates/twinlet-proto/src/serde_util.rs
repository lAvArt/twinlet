// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Small serde helpers the generated contract types rely on.

use std::fmt;

use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize, Serializer};

/// A free-form JSON object (`{"type": "object"}` without named properties).
pub type JsonObject = serde_json::Map<String, serde_json::Value>;

/// A boolean that must have one exact value (`"const": true` in a schema). Deserialising any other
/// value fails, which keeps untagged unions unambiguous.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConstBool<const B: bool>;

impl<const B: bool> Default for ConstBool<B> {
    fn default() -> Self {
        ConstBool
    }
}

impl<const B: bool> Serialize for ConstBool<B> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bool(B)
    }
}

impl<'de, const B: bool> Deserialize<'de> for ConstBool<B> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let v = bool::deserialize(d)?;
        if v == B {
            Ok(ConstBool)
        } else {
            Err(de::Error::custom(format!("expected the constant {B}")))
        }
    }
}

/// An integer that must have one exact value (`"const": 1` in a schema).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ConstInt<const N: i64>;

impl<const N: i64> Default for ConstInt<N> {
    fn default() -> Self {
        ConstInt
    }
}

impl<const N: i64> Serialize for ConstInt<N> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_i64(N)
    }
}

impl<'de, const N: i64> Deserialize<'de> for ConstInt<N> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V<const N: i64>;
        impl<const N: i64> Visitor<'_> for V<N> {
            type Value = ConstInt<N>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "the constant {N}")
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                if v == N {
                    Ok(ConstInt)
                } else {
                    Err(E::custom(format!("expected the constant {N}, got {v}")))
                }
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                if i64::try_from(v).ok() == Some(N) {
                    Ok(ConstInt)
                } else {
                    Err(E::custom(format!("expected the constant {N}, got {v}")))
                }
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                // JSON Schema treats 1.0 as equal to 1.
                if v == N as f64 {
                    Ok(ConstInt)
                } else {
                    Err(E::custom(format!("expected the constant {N}, got {v}")))
                }
            }
        }
        d.deserialize_any(V::<N>)
    }
}

/// `Option<Option<T>>` for optional *and* nullable params: absent = `None`, `null` = `Some(None)`,
/// a value = `Some(Some(v))`. Use with `#[serde(default, skip_serializing_if = "Option::is_none")]`.
pub mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    /// Serialise the inner option (`null` or the value). The outer `None` is skipped by the field
    /// attribute and never reaches this function.
    pub fn serialize<S: Serializer, T: Serialize>(v: &Option<Option<T>>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(inner) => inner.serialize(s),
            None => s.serialize_none(),
        }
    }

    /// A present field (even `null`) becomes `Some(..)`; an absent one is filled by `#[serde(default)]`.
    pub fn deserialize<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(d).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn const_types_reject_other_values() {
        assert!(serde_json::from_str::<ConstInt<1>>("1").is_ok());
        assert!(serde_json::from_str::<ConstInt<1>>("2").is_err());
        assert!(serde_json::from_str::<ConstBool<true>>("true").is_ok());
        assert!(serde_json::from_str::<ConstBool<true>>("false").is_err());
        assert_eq!(serde_json::to_string(&ConstInt::<1>).unwrap(), "1");
    }
}
