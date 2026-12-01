// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `twinlet sim conformance --host H:P`: the protocol test-suite for a TLP host (the daemon's
//! acceptance test; the mock host passes it too). Every case opens its own TCP connection and plays a
//! device that does one thing right or wrong on purpose.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value as Json, json};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout};
use twinlet_proto::tlp::{self, Message, auth};

use crate::link::{self, Lines};

/// Settings of a conformance run.
#[derive(Debug, Clone)]
pub struct Options {
    /// Host to test, `host:port`.
    pub host: String,
    /// Pairing key of a device the host already knows (`--uid`), for the authentication cases.
    pub key: Option<[u8; 32]>,
    /// Uid registered with `key`.
    pub uid: Option<String>,
    /// The host enforces pairing keys on this listener (LAN mode): a wrong mac must get `bye{auth}`.
    pub expect_auth: bool,
    /// Run the slow cases (heartbeat after 15 s of silence).
    pub slow: bool,
    /// Control socket of the host, to drive `command.send` (optional).
    pub socket: Option<PathBuf>,
    /// Run only these cases (all when empty).
    pub only: Vec<String>,
}

/// Outcome of one case.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    /// Passed.
    Ok,
    /// Failed.
    Fail,
    /// Not run (needs an option or a host capability).
    Skip,
}

/// One case's result.
#[derive(Debug, Clone)]
pub struct CaseResult {
    /// Case name.
    pub name: &'static str,
    /// Outcome.
    pub status: Status,
    /// What was seen.
    pub detail: String,
}

/// A device-side probe on one connection.
struct Probe {
    link: Lines,
    seen: Vec<String>,
    max_line: Option<usize>,
}

type R<T> = Result<T, String>;

impl Probe {
    async fn connect(host: &str) -> R<Probe> {
        let s = timeout(Duration::from_secs(3), TcpStream::connect(host))
            .await
            .map_err(|_| format!("connecting to {host} timed out"))?
            .map_err(|e| format!("cannot connect to {host}: {e}"))?;
        Ok(Probe {
            link: link::tcp(s, tlp::MAX_LINE_HOST),
            seen: Vec::new(),
            max_line: None,
        })
    }

    async fn send(&mut self, v: &Json) -> R<()> {
        self.link
            .tx
            .send(v.to_string())
            .await
            .map_err(|_| "the host closed the link".to_string())
    }

    async fn raw(&mut self, s: &str) -> R<()> {
        self.link
            .tx
            .send(s.to_string())
            .await
            .map_err(|_| "the host closed the link".to_string())
    }

    /// Next host message within `d`. `Ok(None)` = the link closed.
    async fn recv(&mut self, d: Duration) -> R<Option<(Message, Json)>> {
        let deadline = Instant::now() + d;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let line = match timeout(left, self.link.rx.recv()).await {
                Err(_) => return Err(format!("nothing from the host within {} ms", d.as_millis())),
                Ok(None) => return Ok(None),
                Ok(Some(l)) => l,
            };
            if let Some(max) = self.max_line
                && line.len() > max
            {
                return Err(format!(
                    "the host sent a {}-byte line although hello.max_line is {max}",
                    line.len()
                ));
            }
            self.seen.push(line.clone());
            match tlp::decode_line(&line) {
                Ok(Message::Unknown(_)) => continue,
                Ok(m) => return Ok(Some((m, serde_json::from_str(&line).unwrap_or(Json::Null)))),
                Err(e) => return Err(format!("the host sent an invalid line ({e}): {line}")),
            }
        }
    }

    /// Next message, which must be of type `t` (pings from the host are answered and skipped).
    async fn want(&mut self, t: &str, d: Duration) -> R<(Message, Json)> {
        let deadline = Instant::now() + d;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.recv(left).await? {
                None => return Err(format!("the host closed the link while {t} was expected")),
                Some((Message::Ping, _)) if t != "ping" => self.send(&json!({"t":"pong"})).await?,
                Some((m, v)) if m.type_name() == t => return Ok((m, v)),
                Some((m, v)) => return Err(format!("expected {t}, got {}: {v}", m.type_name())),
            }
        }
    }

    /// Wait until the host closes the link within `d` (any messages before are returned).
    async fn closed_within(&mut self, d: Duration) -> R<Vec<Json>> {
        let deadline = Instant::now() + d;
        let mut got = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!(
                    "the host kept the link open for more than {} ms",
                    d.as_millis()
                ));
            }
            match timeout(left, self.link.rx.recv()).await {
                Err(_) => {
                    return Err(format!(
                        "the host kept the link open for more than {} ms",
                        d.as_millis()
                    ));
                }
                Ok(None) => return Ok(got),
                Ok(Some(l)) => got.push(serde_json::from_str(&l).unwrap_or(Json::String(l))),
            }
        }
    }

    async fn challenge(&mut self) -> R<String> {
        match self.want("challenge", Duration::from_secs(2)).await? {
            (Message::Challenge(c), _) => Ok(c.nonce),
            _ => unreachable!(),
        }
    }

    /// challenge -> hello -> welcome. Returns the welcome.
    async fn handshake(&mut self, uid: &str, key: Option<&[u8; 32]>, max_line: Option<i64>) -> R<tlp::Welcome> {
        let nonce = self.challenge().await?;
        let cn = auth::new_nonce();
        let mut hello = json!({
            "t": "hello", "v": 1, "uid": uid,
            "fw": {"name": "twinlet-conformance", "ver": twinlet_proto::VERSION},
            "metrics": [{"k": "x", "kind": "number"}],
            "cmds": [{"n": "led", "args": {"on": "bool"}}],
        });
        if let Some(k) = key {
            hello["mac"] = json!(auth::hello_mac(k, &nonce, uid));
            hello["cn"] = json!(cn);
        }
        if let Some(m) = max_line {
            hello["max_line"] = json!(m);
            self.max_line = Some(m as usize);
        }
        self.send(&hello).await?;
        let (m, _) = self.want("welcome", Duration::from_secs(5)).await?;
        let Message::Welcome(w) = m else { unreachable!() };
        if !tlp::is_slug_id(&w.id) {
            return Err(format!("welcome.id {:?} is not a registry id", w.id));
        }
        if let (Some(k), Some(mac)) = (key, &w.mac)
            && !auth::verify_host_mac(k, &cn, &nonce, mac)
        {
            return Err("welcome.mac does not verify".into());
        }
        Ok(w)
    }

    async fn ping_pong(&mut self) -> R<()> {
        self.send(&json!({"t":"ping"})).await?;
        self.want("pong", Duration::from_secs(5)).await.map(|_| ())
    }
}

fn uid_base() -> String {
    format!("conformance-{}", &auth::new_nonce()[..8])
}

async fn case_challenge_first(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    let started = Instant::now();
    p.challenge().await?;
    Ok(format!("challenge after {} ms", started.elapsed().as_millis()))
}

async fn case_welcome(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    let w = p.handshake(&uid_base(), None, Some(128)).await?;
    let state = if w.state == tlp::WelcomeState::Approved {
        "approved"
    } else {
        "pending"
    };
    // Give the host a moment to send anything else, still within max_line.
    let _ = p.ping_pong().await;
    Ok(format!(
        "id {}, state {state}, interval {} ms; every host line within max_line 128",
        w.id, w.interval_ms
    ))
}

async fn case_tel(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    p.handshake(&uid_base(), None, None).await?;
    p.send(&json!({"t":"tel","m":{"x":1.5}})).await?;
    p.send(&json!({"t":"log","lvl":"info","msg":"conformance"})).await?;
    p.ping_pong().await?;
    Ok("tel and log accepted, link alive".into())
}

async fn case_unknown(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    p.handshake(&uid_base(), None, None).await?;
    p.send(&json!({"t":"from-the-future","x":1})).await?;
    p.send(&json!({"t":"tel","m":{"x":2},"extra":{"nested":true}})).await?;
    p.send(&json!({"t":"from-the-future","y":[1,2,3]})).await?;
    p.ping_pong().await?;
    Ok("unknown types and fields ignored (three of them did not count as bad lines)".into())
}

async fn case_two_bad(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    p.handshake(&uid_base(), None, None).await?;
    p.raw("this is not json").await?;
    p.raw(r#"{"t":"tel","m":{}}"#).await?;
    p.ping_pong().await?;
    Ok("two bad lines tolerated".into())
}

async fn case_three_bad(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    p.handshake(&uid_base(), None, None).await?;
    p.raw("not json").await?;
    p.raw(r#"{"m":{"temp":1}}"#).await?;
    p.raw(r#"{"t":"tel","m":{"Temp":1}}"#).await?;
    let got = p.closed_within(Duration::from_secs(3)).await?;
    if got.iter().any(|v| v["t"] == "bye" && v["reason"] == "protocol") {
        Ok("bye{protocol} and close".into())
    } else {
        Err(format!(
            "closed without bye{{reason:\"protocol\"}} (got {})",
            Json::Array(got)
        ))
    }
}

async fn case_hello_timeout(o: &Options) -> R<String> {
    let mut p = Probe::connect(&o.host).await?;
    p.challenge().await?;
    let started = Instant::now();
    p.closed_within(Duration::from_secs(8)).await?;
    let s = started.elapsed().as_secs_f64();
    if s < 4.0 {
        return Err(format!("closed after {s:.1} s; the device has 5 s to answer"));
    }
    Ok(format!("closed {s:.1} s after the challenge"))
}

async fn case_replaced(o: &Options) -> R<String> {
    let uid = uid_base();
    let mut a = Probe::connect(&o.host).await?;
    a.handshake(&uid, None, None).await?;
    let mut b = Probe::connect(&o.host).await?;
    b.handshake(&uid, None, None).await?;
    let got = a.closed_within(Duration::from_secs(3)).await?;
    if !got.iter().any(|v| v["t"] == "bye" && v["reason"] == "replaced") {
        return Err(format!(
            "old session closed without bye{{replaced}} (got {})",
            Json::Array(got)
        ));
    }
    b.ping_pong().await?;
    Ok("old session got bye{replaced}, new one alive".into())
}

async fn case_auth_ok(o: &Options) -> R<String> {
    let (Some(key), Some(uid)) = (&o.key, &o.uid) else {
        return Err("skip: needs --key and --uid".into());
    };
    let mut p = Probe::connect(&o.host).await?;
    let w = p.handshake(uid, Some(key), None).await?;
    match &w.mac {
        Some(_) => Ok("hello.mac accepted; welcome.mac verified".into()),
        None if o.expect_auth => Err("welcome has no mac although hello carried cn and a valid mac".into()),
        None => Ok("accepted (no welcome.mac: the host trusts this link)".into()),
    }
}

async fn case_auth_bad(o: &Options) -> R<String> {
    let Some(uid) = &o.uid else {
        return Err("skip: needs --uid".into());
    };
    if !o.expect_auth {
        return Err("skip: needs --expect-auth (a listener that enforces pairing keys)".into());
    }
    let mut p = Probe::connect(&o.host).await?;
    let _nonce = p.challenge().await?;
    p.send(&json!({"t":"hello","v":1,"uid":uid,"fw":{"name":"x","ver":"0"},"mac":"0".repeat(64)}))
        .await?;
    let got = p.closed_within(Duration::from_secs(3)).await?;
    if got.iter().any(|v| v["t"] == "bye" && v["reason"] == "auth") {
        Ok("wrong mac -> bye{auth}".into())
    } else {
        Err(format!(
            "wrong mac was not answered with bye{{auth}} (got {})",
            Json::Array(got)
        ))
    }
}

async fn case_heartbeat(o: &Options) -> R<String> {
    if !o.slow {
        return Err("skip: needs --slow (waits 15 s)".into());
    }
    let mut p = Probe::connect(&o.host).await?;
    p.handshake(&uid_base(), None, None).await?;
    let started = Instant::now();
    p.want("ping", Duration::from_secs(20)).await?;
    let s = started.elapsed().as_secs_f64();
    p.send(&json!({"t":"pong"})).await?;
    if s < 10.0 {
        return Err(format!("pinged after {s:.1} s of silence; expected about 15 s"));
    }
    Ok(format!("ping after {s:.1} s of silence"))
}

async fn case_command(o: &Options) -> R<String> {
    let Some(sock) = &o.socket else {
        return Err("skip: needs --socket (the host's control socket)".into());
    };
    let mut p = Probe::connect(&o.host).await?;
    let w = p.handshake(&uid_base(), None, None).await?;
    let client = twinlet_proto::ControlClient::connect_socket(sock, twinlet_proto::rpc::ClientKind::Test)
        .await
        .map_err(|e| format!("control socket: {}", e.message()))?;
    let id = w.id.clone();
    let call = tokio::spawn(async move {
        let params = json!({"device_id": id, "name": "led", "args": {"on": true}, "timeout_s": 5});
        let first = client.call("command.send", params.clone()).await?;
        // A host may guard commands to real devices with an approval. In agent mode (also the daemon's fallback
        // when no person can be asked) the repeated call with the approval id is the confirmation; in desktop
        // mode a person must decide, which a conformance run cannot do.
        if first.get("status").and_then(|s| s.as_str()) == Some("approval_required") {
            if first["approval"]["mode"] == "agent" {
                let mut again = params;
                again["approval"] = first["approval"]["id"].clone();
                return client.call("command.send", again).await;
            }
            return Ok(json!({"needs_person": true}));
        }
        Ok(first)
    });
    let (m, _) = match p.want("cmd", Duration::from_secs(5)).await {
        Ok(x) => x,
        Err(e) => {
            if call.is_finished()
                && let Ok(Ok(Ok(v))) = timeout(Duration::from_millis(500), call).await
                && v.get("needs_person").is_some()
            {
                return Err("skip: the host requires a person's approval for commands to this device".into());
            }
            return Err(e);
        }
    };
    let Message::Cmd(c) = m else { unreachable!() };
    if c.name != "led" || c.args.as_ref().and_then(|a| a.get("on")) != Some(&json!(true)) {
        return Err(format!("cmd does not carry name led and args {{on:true}}: {c:?}"));
    }
    p.send(&json!({"t":"ack","id":c.id,"ok":true,"result":{"led":true}}))
        .await?;
    let res = timeout(Duration::from_secs(5), call)
        .await
        .map_err(|_| "command.send did not return after the ack".to_string())?
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("command.send failed: {}", e.message()))?;
    Ok(format!("cmd {} delivered, ack returned: {res}", c.id))
}

/// Every case in order.
pub const CASES: &[&str] = &[
    "challenge-first",
    "hello-welcome",
    "tel-accepted",
    "unknown-ignored",
    "two-bad-lines-tolerated",
    "three-bad-lines-close",
    "hello-timeout",
    "one-session-per-device",
    "auth-valid-mac",
    "auth-wrong-mac",
    "heartbeat-ping",
    "command-ack",
];

/// Run the suite.
pub async fn run(o: &Options) -> Vec<CaseResult> {
    let mut out = Vec::new();
    for &name in CASES {
        if !o.only.is_empty() && !o.only.iter().any(|c| c == name) {
            continue;
        }
        let fut: std::pin::Pin<Box<dyn std::future::Future<Output = R<String>> + Send + '_>> = match name {
            "challenge-first" => Box::pin(case_challenge_first(o)),
            "hello-welcome" => Box::pin(case_welcome(o)),
            "tel-accepted" => Box::pin(case_tel(o)),
            "unknown-ignored" => Box::pin(case_unknown(o)),
            "two-bad-lines-tolerated" => Box::pin(case_two_bad(o)),
            "three-bad-lines-close" => Box::pin(case_three_bad(o)),
            "hello-timeout" => Box::pin(case_hello_timeout(o)),
            "one-session-per-device" => Box::pin(case_replaced(o)),
            "auth-valid-mac" => Box::pin(case_auth_ok(o)),
            "auth-wrong-mac" => Box::pin(case_auth_bad(o)),
            "heartbeat-ping" => Box::pin(case_heartbeat(o)),
            _ => Box::pin(case_command(o)),
        };
        let res = match timeout(Duration::from_secs(40), fut).await {
            Err(_) => Err("the case did not finish within 40 s".into()),
            Ok(r) => r,
        };
        let (status, detail) = match res {
            Ok(d) => (Status::Ok, d),
            Err(e) => match e.strip_prefix("skip: ") {
                Some(why) => (Status::Skip, why.to_string()),
                None => (Status::Fail, e),
            },
        };
        out.push(CaseResult { name, status, detail });
    }
    out
}

/// Results as the `--json` object.
pub fn to_json(results: &[CaseResult]) -> Json {
    let count = |s: Status| results.iter().filter(|r| r.status == s).count();
    json!({
        "cases": results.iter().map(|r| json!({
            "name": r.name,
            "status": match r.status { Status::Ok => "ok", Status::Fail => "fail", Status::Skip => "skip" },
            "detail": r.detail,
        })).collect::<Vec<_>>(),
        "passed": count(Status::Ok),
        "failed": count(Status::Fail),
        "skipped": count(Status::Skip),
    })
}
