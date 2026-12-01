// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Mock-host scripts: what `twinlet sim host --script FILE` does after (or as part of) the handshake.
//!
//! One step per line; `#` starts a comment.
//!
//! ```text
//! handshake [interval=MS] [time=MS] [state=approved|pending] [id=ID]   challenge -> hello -> welcome (implicit first step)
//! expect TYPE [JSON-SUBSET] [within MS]   wait for a device message of TYPE whose fields contain JSON-SUBSET
//! send JSON                                send one host message (any TLP line)
//! sleep MS                                 wait, answering pings
//! ```
//!
//! While waiting, `tel`, `log` and `pong` from the device are allowed in between (they are recorded),
//! and a device `ping` is answered with `pong`. Any other message, or any line that is not valid TLP,
//! fails the step. `within` defaults to 5000 ms. When the script ends the host sends
//! `bye{reason:"other", msg:"PASS ..."}` (or `"FAIL ..."` at the first failing step), unless the
//! device already said `bye`.

use serde_json::Value as Json;
use twinlet_proto::tlp::WelcomeState;

/// One parsed step.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// Run the handshake with these welcome settings.
    Handshake {
        /// `welcome.interval_ms`.
        interval_ms: Option<i64>,
        /// `welcome.time`.
        time: Option<i64>,
        /// `welcome.state`.
        state: WelcomeState,
        /// `welcome.id`.
        id: Option<String>,
    },
    /// Wait for a device message.
    Expect {
        /// Message type.
        t: String,
        /// Fields that must be present with these values (objects compared recursively as subsets).
        subset: Option<Json>,
        /// Time limit in milliseconds.
        within_ms: u64,
    },
    /// Send one line.
    Send(Json),
    /// Wait.
    Sleep(u64),
}

/// A step with the line it came from.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    /// 1-based line number in the file.
    pub line: usize,
    /// The step.
    pub step: Step,
}

/// A parsed script.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Script {
    /// Name for reports (the file name).
    pub name: String,
    /// Steps, starting with a handshake (added when the file does not start with one).
    pub steps: Vec<Line>,
}

impl Script {
    /// Parse script text.
    pub fn parse(name: &str, text: &str) -> Result<Script, String> {
        let mut steps = Vec::new();
        for (i, raw) in text.lines().enumerate() {
            let n = i + 1;
            let line = strip_comment(raw).trim();
            if line.is_empty() {
                continue;
            }
            let (word, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
            let rest = rest.trim();
            let err = |m: String| format!("{name}:{n}: {m}");
            let step = match word {
                "handshake" => {
                    let (mut interval_ms, mut time, mut state, mut id) = (None, None, WelcomeState::Approved, None);
                    for kv in rest.split_whitespace() {
                        let (k, v) = kv
                            .split_once('=')
                            .ok_or_else(|| err(format!("expected key=value, got {kv:?}")))?;
                        match k {
                            "interval" | "interval_ms" => {
                                interval_ms = Some(v.parse().map_err(|_| err(format!("bad interval {v:?}")))?)
                            }
                            "time" => time = Some(v.parse().map_err(|_| err(format!("bad time {v:?}")))?),
                            "state" => {
                                state = match v {
                                    "approved" => WelcomeState::Approved,
                                    "pending" => WelcomeState::Pending,
                                    _ => return Err(err(format!("state must be approved or pending, got {v:?}"))),
                                }
                            }
                            "id" => id = Some(v.to_string()),
                            _ => return Err(err(format!("unknown handshake setting {k:?}"))),
                        }
                    }
                    Step::Handshake {
                        interval_ms,
                        time,
                        state,
                        id,
                    }
                }
                "expect" => {
                    let (t, rest) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
                    if t.is_empty() {
                        return Err(err("expect needs a message type".into()));
                    }
                    let mut rest = rest.trim();
                    let mut subset = None;
                    if rest.starts_with('{') {
                        let mut it = serde_json::Deserializer::from_str(rest).into_iter::<Json>();
                        let v = it
                            .next()
                            .ok_or_else(|| err("missing JSON".into()))?
                            .map_err(|e| err(format!("bad JSON: {e}")))?;
                        rest = rest[it.byte_offset()..].trim();
                        subset = Some(v);
                    }
                    let mut within_ms = 5000;
                    if !rest.is_empty() {
                        let ms = rest
                            .strip_prefix("within")
                            .map(str::trim)
                            .ok_or_else(|| err(format!("unexpected {rest:?}")))?;
                        within_ms = ms.parse().map_err(|_| err(format!("bad time {ms:?}")))?;
                    }
                    Step::Expect {
                        t: t.to_string(),
                        subset,
                        within_ms,
                    }
                }
                "send" => {
                    let v: Json = serde_json::from_str(rest).map_err(|e| err(format!("bad JSON: {e}")))?;
                    if !v.get("t").is_some_and(Json::is_string) {
                        return Err(err("send needs a JSON object with a string \"t\"".into()));
                    }
                    Step::Send(v)
                }
                "sleep" => Step::Sleep(rest.parse().map_err(|_| err(format!("bad time {rest:?}")))?),
                _ => return Err(err(format!("unknown step {word:?} (handshake, expect, send, sleep)"))),
            };
            steps.push(Line { line: n, step });
        }
        if !matches!(
            steps.first(),
            Some(Line {
                step: Step::Handshake { .. },
                ..
            })
        ) {
            steps.insert(
                0,
                Line {
                    line: 0,
                    step: Step::Handshake {
                        interval_ms: None,
                        time: None,
                        state: WelcomeState::Approved,
                        id: None,
                    },
                },
            );
        }
        Ok(Script {
            name: name.to_string(),
            steps,
        })
    }
}

/// Remove a `#` comment that is not inside a JSON string.
fn strip_comment(s: &str) -> &str {
    let mut in_str = false;
    let mut esc = false;
    for (i, c) in s.char_indices() {
        match c {
            _ if esc => esc = false,
            '\\' if in_str => esc = true,
            '"' => in_str = !in_str,
            '#' if !in_str => return &s[..i],
            _ => {}
        }
    }
    s
}

/// True when every field of `want` is in `got` with the same value (objects recursively; numbers
/// compared as numbers so `1` matches `1.0`).
pub fn subset(want: &Json, got: &Json) -> bool {
    match (want, got) {
        (Json::Object(w), Json::Object(g)) => w.iter().all(|(k, v)| g.get(k).is_some_and(|gv| subset(v, gv))),
        (Json::Number(a), Json::Number(b)) => a.as_f64() == b.as_f64(),
        (Json::Array(a), Json::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(x, y)| subset(x, y)),
        _ => want == got,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_steps_and_adds_the_handshake() {
        let s = Script::parse(
            "t",
            "# basic\nexpect tel within 3000\nsend {\"t\":\"cmd\",\"id\":\"c_1\",\"name\":\"led\",\"args\":{\"on\":true}} # with comment\nexpect ack {\"id\":\"c_1\",\"ok\":true}\nsleep 10\n",
        )
        .unwrap();
        assert_eq!(s.steps.len(), 5);
        assert!(matches!(s.steps[0].step, Step::Handshake { .. }));
        assert_eq!(
            s.steps[1].step,
            Step::Expect {
                t: "tel".into(),
                subset: None,
                within_ms: 3000
            }
        );
        assert!(matches!(
            &s.steps[3].step,
            Step::Expect {
                subset: Some(_),
                within_ms: 5000,
                ..
            }
        ));
        let s = Script::parse("t", "handshake interval=500 time=1796140800000\n").unwrap();
        assert_eq!(s.steps.len(), 1);
        assert!(Script::parse("t", "wobble 1").unwrap_err().contains("t:1"));
        assert!(Script::parse("t", "send {\"x\":1}").is_err());
    }

    #[test]
    fn subset_matching() {
        let got = serde_json::json!({"t":"ack","id":"c","ok":true,"result":{"led":true,"x":1}});
        assert!(subset(&serde_json::json!({"ok":true,"result":{"led":true}}), &got));
        assert!(!subset(&serde_json::json!({"ok":false}), &got));
        assert!(subset(&serde_json::json!({"result":{"x":1.0}}), &got));
    }
}
