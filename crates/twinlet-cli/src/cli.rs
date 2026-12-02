// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The command line. `twinlet <noun> <verb> [--json]` is generated at run time from
//! `contracts/control-api/methods.json`, so every control-API method is reachable and the help always
//! matches the contracts (`docs/design/05-ux.md` § headless). Hand-written commands: `--version`,
//! `doctor`, `studio`, `guide`, `mcp`, `wifi add|remove`, `skill install`, `demo load|city`, and a streaming
//! `events subscribe`.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use serde_json::{Map, Value, json};
use twinlet_proto::{ApiError, CONTRACTS_VERSION, ErrorCode, VERSION, contracts, schema};

use crate::conn::{Conn, ConnectConfig};
use crate::{brand, catalog, guide, mcp, render};

/// The skill written by `twinlet skill install`.
pub const SKILL_MD: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../skill/twinlet/SKILL.md"));

/// Exit codes.
pub mod exit {
    /// Success.
    pub const OK: i32 = 0;
    /// The call failed (contract error) or a check failed.
    pub const FAILED: i32 = 1;
    /// The command line was not understood.
    pub const USAGE: i32 = 2;
    /// An approval is still needed; nothing was changed.
    pub const APPROVAL: i32 = 3;
}

/// Where a command reads and writes. Tests pass buffers.
pub struct Io<'a> {
    /// Standard output.
    pub out: &'a mut dyn Write,
    /// Standard error.
    pub err: &'a mut dyn Write,
    /// The controlling terminal used for questions and the Wi-Fi password (`/dev/tty`); `None` when
    /// there is none (agents, scripts, tests).
    pub tty: Option<PathBuf>,
    /// Home directory, for `skill install`.
    pub home: Option<PathBuf>,
}

impl Io<'_> {
    fn tty_ok(&self) -> bool {
        self.tty
            .as_ref()
            .is_some_and(|p| std::fs::OpenOptions::new().read(true).write(true).open(p).is_ok())
    }
}

// ---- the method table ------------------------------------------------------------------------------------

/// `(noun, verb, method)` for every control-API method; verbs use dashes (`set-home`).
fn commands() -> Vec<(String, String, String)> {
    contracts::methods()["methods"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| m["method"].as_str())
        .filter_map(|m| {
            let (noun, verb) = m.split_once('.')?;
            Some((noun.to_string(), verb.replace('_', "-"), m.to_string()))
        })
        .collect()
}

fn find_method(noun: &str, verb: &str) -> Option<String> {
    let verb = verb.replace('_', "-");
    commands()
        .into_iter()
        .find(|(n, v, _)| n == noun && *v == verb)
        .map(|(_, _, m)| m)
}

fn usage() -> String {
    let mut s = format!(
        "twinlet {VERSION}: devices, serial monitor, 3D map and contexts for maker hardware, from the terminal.\n\n\
         Usage:\n  twinlet <noun> <verb> [--<param> <value>]... [--params JSON] [--json]\n  \
         twinlet doctor | studio | guide [topic] | mcp [--tools SETS] | wifi add | skill install | --version\n  \
         twinlet demo load | demo city [--no-buildings]   (the bundled demo, or the optional Newcastle city demo)\n\n\
         Control-API commands (twinlet <noun> --help lists the verbs, twinlet <noun> <verb> --help the parameters):\n"
    );
    let mut nouns: Vec<String> = Vec::new();
    for (n, _, _) in commands() {
        if !nouns.contains(&n) {
            nouns.push(n);
        }
    }
    for n in nouns {
        let verbs: Vec<String> = commands()
            .into_iter()
            .filter(|(cn, _, _)| *cn == n)
            .map(|(_, v, _)| v)
            .collect();
        s.push_str(&format!("  {n:<10} {}\n", verbs.join(", ")));
    }
    s.push_str(
        "\nOutput is a short text rendering; --json prints the exact result. Text a device sent is shown after \
         \"[device text]\".\nExit codes: 0 ok, 1 failed, 2 usage, 3 approval still needed.\n",
    );
    s
}

fn noun_help(noun: &str) -> Option<String> {
    let rows: Vec<(String, String)> = commands()
        .into_iter()
        .filter(|(n, _, _)| n == noun)
        .map(|(_, v, m)| {
            let summary = contracts::method(&m)
                .and_then(|x| x["summary"].as_str())
                .unwrap_or("")
                .to_string();
            (v, summary)
        })
        .collect();
    if rows.is_empty() {
        return None;
    }
    let mut s = format!("twinlet {noun} <verb>\n\n");
    for (v, summary) in rows {
        s.push_str(&format!("  {v:<16} {summary}\n"));
    }
    Some(s)
}

fn type_label(schema: &Value) -> String {
    if let Some(e) = schema["enum"].as_array() {
        return e
            .iter()
            .map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string()))
            .collect::<Vec<_>>()
            .join("|");
    }
    if let Some(t) = schema["type"].as_str() {
        return t.to_string();
    }
    if let Some(alts) = schema["anyOf"].as_array().or(schema["oneOf"].as_array()) {
        return alts.iter().map(type_label).collect::<Vec<_>>().join(" or ");
    }
    "json".into()
}

fn method_help(noun: &str, verb: &str, method: &str) -> String {
    let m = contracts::method(method).cloned().unwrap_or(Value::Null);
    let mut s = format!(
        "twinlet {noun} {verb}: {}\nControl-API method {method}, safety class {}.\n",
        m["summary"].as_str().unwrap_or(""),
        m["safety"].as_str().unwrap_or("?")
    );
    if let Some(tool) = catalog::tool_for_method(method) {
        s.push_str(&format!("MCP tool: {}.\n", tool.name));
    }
    let required: Vec<&str> = m["params"]["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if let Some(props) = m["params"]["properties"].as_object() {
        s.push_str("\nParameters (positional arguments fill the required ones in this order):\n");
        for (k, _) in props {
            let ps = catalog::param_schema(method, k).unwrap_or(Value::Null);
            s.push_str(&format!(
                "  --{:<18} {}{}{}\n",
                k.replace('_', "-"),
                type_label(&ps),
                if required.contains(&k.as_str()) {
                    ", required"
                } else {
                    ""
                },
                ps["description"].as_str().map(|d| format!(". {d}")).unwrap_or_default()
            ));
        }
    }
    s.push_str("\n  --params JSON        all parameters as one JSON object (or - to read it from standard input)\n  --json               print the exact result as JSON\n");
    s
}

// ---- parameters ------------------------------------------------------------------------------------------

/// Flags shared by every generated command.
#[derive(Debug, Default)]
struct Flags {
    json: bool,
    help: bool,
}

fn types_of(schema: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(t) = schema["type"].as_str() {
        out.push(t.to_string());
    }
    if let Some(ts) = schema["type"].as_array() {
        out.extend(ts.iter().filter_map(Value::as_str).map(str::to_string));
    }
    if schema["enum"]
        .as_array()
        .is_some_and(|e| e.iter().all(Value::is_string))
        || schema.get("pattern").is_some()
    {
        out.push("string".into());
    }
    for kw in ["anyOf", "oneOf"] {
        for alt in schema[kw].as_array().into_iter().flatten() {
            out.extend(types_of(alt));
        }
    }
    out
}

/// Turn one command-line value into JSON for a parameter with `schema`.
fn coerce(schema: &Value, raw: &str) -> Value {
    let types = types_of(schema);
    let only_string = !types.is_empty() && types.iter().all(|t| t == "string");
    if only_string {
        return Value::String(raw.to_string());
    }
    if types.iter().any(|t| t == "boolean") {
        match raw {
            "true" | "yes" | "on" | "1" => return Value::Bool(true),
            "false" | "no" | "off" | "0" => return Value::Bool(false),
            _ => {}
        }
    }
    if let Ok(v) = serde_json::from_str::<Value>(raw)
        && (!v.is_string() || types.iter().any(|t| t == "string"))
    {
        return v;
    }
    if types.iter().any(|t| t == "array") {
        let item = &schema["items"];
        return Value::Array(raw.split(',').map(|x| coerce(item, x.trim())).collect());
    }
    Value::String(raw.to_string())
}

fn is_boolean(schema: &Value) -> bool {
    let t = types_of(schema);
    !t.is_empty() && t.iter().all(|x| x == "boolean")
}

/// Parse `[positional]... [--name value | --name=value | --flag | --no-flag]... [--params JSON] [--json]`.
fn parse_params(method: &str, tokens: &[String], stdin: &mut dyn FnMut() -> String) -> Result<(Value, Flags), String> {
    let m = contracts::method(method).ok_or_else(|| format!("unknown method {method}"))?;
    let props = m["params"]["properties"].as_object().cloned().unwrap_or_default();
    let required: Vec<String> = m["params"]["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect();
    let mut params = Map::new();
    let mut flags = Flags::default();
    let mut positional = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let t = &tokens[i];
        i += 1;
        let Some(flag) = t.strip_prefix("--") else {
            positional.push(t.clone());
            continue;
        };
        let (name, inline) = match flag.split_once('=') {
            Some((n, v)) => (n.to_string(), Some(v.to_string())),
            None => (flag.to_string(), None),
        };
        match name.as_str() {
            "json" => {
                flags.json = true;
                continue;
            }
            "help" => {
                flags.help = true;
                continue;
            }
            "params" => {
                let raw = match inline {
                    Some(v) => v,
                    None => tokens.get(i).cloned().ok_or("--params needs a JSON object")?,
                };
                if tokens.get(i).is_some_and(|x| *x == raw) {
                    i += 1;
                }
                let raw = if raw == "-" { stdin() } else { raw };
                let v: Value = serde_json::from_str(&raw).map_err(|e| format!("--params is not JSON: {e}"))?;
                let o = v.as_object().ok_or("--params must be a JSON object")?;
                params.extend(o.clone());
                continue;
            }
            _ => {}
        }
        let key = name.replace('-', "_");
        if let Some(neg) = key.strip_prefix("no_")
            && props.get(neg).is_some_and(|s| is_boolean(&catalog::bundle_schema(s)))
            && inline.is_none()
        {
            params.insert(neg.to_string(), Value::Bool(false));
            continue;
        }
        let Some(_) = props.get(&key) else {
            let known: Vec<String> = props.keys().map(|k| format!("--{}", k.replace('_', "-"))).collect();
            return Err(format!(
                "unknown option --{name}; this command takes {}",
                if known.is_empty() {
                    "no parameters".into()
                } else {
                    known.join(", ")
                }
            ));
        };
        let schema = catalog::param_schema(method, &key).unwrap_or(Value::Null);
        let raw = match inline {
            Some(v) => v,
            None if is_boolean(&schema) && tokens.get(i).is_none_or(|n| n.starts_with("--")) => "true".to_string(),
            None => {
                let v = tokens
                    .get(i)
                    .cloned()
                    .ok_or_else(|| format!("--{name} needs a value"))?;
                i += 1;
                v
            }
        };
        params.insert(key.clone(), coerce(&schema, &raw));
    }
    let free: Vec<String> = required.iter().filter(|r| !params.contains_key(*r)).cloned().collect();
    let mut free = free.into_iter();
    for p in positional {
        let Some(key) = free.next() else {
            return Err(format!("unexpected argument \"{p}\""));
        };
        let schema = catalog::param_schema(method, &key).unwrap_or(Value::Null);
        params.insert(key, coerce(&schema, &p));
    }
    Ok((Value::Object(params), flags))
}

// ---- output ----------------------------------------------------------------------------------------------

fn print_error(io: &mut Io<'_>, e: &ApiError, json: bool) -> i32 {
    if json {
        let _ = writeln!(
            io.out,
            "{}",
            serde_json::to_string_pretty(&json!({"error": e.to_object()})).unwrap_or_default()
        );
    } else {
        let _ = writeln!(io.err, "{}", render::error(e));
    }
    exit::FAILED
}

fn print_result(io: &mut Io<'_>, method: &str, v: &Value, json: bool) {
    if json {
        let _ = writeln!(io.out, "{}", serde_json::to_string_pretty(v).unwrap_or_default());
    } else {
        let _ = writeln!(io.out, "{}", render::result(method, v));
    }
}

fn ask_tty(io: &Io, question: &str) -> Option<String> {
    let path = io.tty.as_ref()?;
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(path).ok()?;
    write!(f, "{question}").ok()?;
    f.flush().ok()?;
    let mut line = String::new();
    std::io::BufReader::new(f).read_line(&mut line).ok()?;
    Some(line.trim_end_matches(['\r', '\n']).to_string())
}

/// Call a method, following the approval handshake the way a person at a terminal expects:
/// desktop mode waits for the decision on the desktop; agent mode asks on the terminal (the answer is the
/// confirmation); with `--json`, or without a terminal in agent mode, the answer is printed and the exit
/// code is 3.
async fn call_with_approval(conn: &Conn, io: &mut Io<'_>, method: &str, params: Value, json: bool) -> i32 {
    match approve_and_call(conn, io, method, params, json).await {
        Ok(v) => {
            print_result(io, method, &v, json);
            exit::OK
        }
        Err(code) => code,
    }
}

/// The approval handshake of [`call_with_approval`], returning the final result instead of printing it (errors and
/// unfinished approvals are printed, and their exit code returned).
async fn approve_and_call(
    conn: &Conn,
    io: &mut Io<'_>,
    method: &str,
    mut params: Value,
    json: bool,
) -> Result<Value, i32> {
    let retry = catalog::tool_for_method(method).is_some_and(|t| t.safety == "read");
    let mut answer = conn.call(method, params.clone(), retry).await;
    loop {
        let v = match answer {
            Ok(v) => v,
            Err(e) => return Err(print_error(io, &e, json)),
        };
        if v.get("status").and_then(Value::as_str) != Some("approval_required") {
            return Ok(v);
        }
        let a = v["approval"].clone();
        let id = a["id"].as_str().unwrap_or_default().to_string();
        if json || params.get("approval").is_some() {
            print_result(io, method, &v, json);
            return Err(exit::APPROVAL);
        }
        if a["mode"] == "agent" {
            let q = format!("{}\nApprove? [y/N] ", render::approval_required(&v));
            match ask_tty(io, &q) {
                Some(yes) if matches!(yes.trim(), "y" | "Y" | "yes") => {}
                Some(_) => {
                    let _ = writeln!(io.err, "Not approved. Nothing was changed.");
                    return Err(exit::APPROVAL);
                }
                None => {
                    let _ = writeln!(io.out, "{}", render::approval_required(&v));
                    let _ = writeln!(
                        io.err,
                        "No terminal to ask on: run the same command again with --approval {id} to confirm."
                    );
                    return Err(exit::APPROVAL);
                }
            }
        } else {
            let _ = writeln!(
                io.err,
                "Waiting for approval on the desktop (Twinlet panel, studio or notification): {}",
                a["summary"].as_str().unwrap_or("")
            );
        }
        if let Some(o) = params.as_object_mut() {
            o.insert("approval".into(), json!(id));
        }
        // The confirming call waits up to 60 s for the decision; keep waiting while it is pending and the
        // request has not expired.
        let expires = a["expires_at"].as_i64().unwrap_or(0);
        loop {
            match conn.call(method, params.clone(), false).await {
                Err(e) if e.code == ErrorCode::ApprovalPending && now_ms() < expires => continue,
                other => {
                    answer = other;
                    break;
                }
            }
        }
        if answer
            .as_ref()
            .is_ok_and(|v| v.get("status").and_then(Value::as_str) == Some("approval_required"))
        {
            // A second approval_required for the confirming call would loop forever; show it and stop.
            if let Ok(v) = &answer {
                print_result(io, method, v, json);
            }
            return Err(exit::APPROVAL);
        }
    }
}

// ---- the city demo ---------------------------------------------------------------------------------------

/// Building tiles for the city demo's dense cores, each under the 4 km² `map.fetch_area` limit. Equal to
/// `twinlet_geo::city::CORE_TILES` (checked by a test) and `studio/lib/city.js`.
pub const CITY_TILES: &[(&str, &str, [f64; 4])] = &[
    (
        "city-core-centre",
        "Newcastle city centre",
        [-1.6280, 54.9650, -1.6000, 54.9820],
    ),
    (
        "city-core-quayside",
        "Quayside, Ouseburn and Gateshead Quays",
        [-1.6000, 54.9600, -1.5720, 54.9760],
    ),
    (
        "city-core-jesmond",
        "Jesmond and Sandyford",
        [-1.6150, 54.9820, -1.5870, 54.9960],
    ),
];

const CITY_HELP: &str = "twinlet demo city [--no-buildings] [--replace] [--json]\n\n\
Loads the optional Newcastle city demo: every environmental sensor the Newcastle Urban Observatory runs itself that\n\
reported on 30 Nov 2026, replayed as simulated devices, grouped by neighbourhood, with NO2/PM2.5 rules. The first\n\
run downloads about 11 MB from the Observatory's public API (api.v2.urbanobservatory.ac.uk; needs the internet\n\
features setting and your approval) and then buildings for three city-centre areas from OpenStreetMap; later runs\n\
work offline and add nothing twice. Ctrl+C stops the download; running it again continues where it stopped.\n\
Recorded public data, replayed. Not live. Sensor data: Urban Observatory, Newcastle University, CC BY 4.0.\n\n\
  --no-buildings   skip the OpenStreetMap building downloads\n\
  --replace        delete the current devices, contexts, rules and simulators first (asks for approval)\n\
  --json           print {\"import\": <workspace.import result>, \"areas\": [...]}\n\n\
`twinlet demo load` loads the small bundled offline demo instead.\n";

/// `twinlet demo city|load`.
async fn demo(conn: &Conn, io: &mut Io<'_>, tokens: &[String]) -> i32 {
    let json = tokens.iter().any(|t| t == "--json");
    match tokens.first().map(String::as_str) {
        Some("city") if tokens.iter().any(|t| t == "--help" || t == "-h") => {
            let _ = write!(io.out, "{CITY_HELP}");
            exit::OK
        }
        Some("city") => demo_city(conn, io, &tokens[1..], json).await,
        Some("load") => {
            call_with_approval(
                conn,
                io,
                "workspace.import",
                json!({"path": "demo", "mode": "merge"}),
                json,
            )
            .await
        }
        _ => usage_error(
            io,
            "usage: twinlet demo city [--no-buildings] [--replace] [--json] | twinlet demo load",
        ),
    }
}

async fn demo_city(conn: &Conn, io: &mut Io<'_>, tokens: &[String], json: bool) -> i32 {
    for t in tokens {
        if !matches!(t.as_str(), "--no-buildings" | "--replace" | "--json") {
            return usage_error(io, &format!("unknown option {t} for `twinlet demo city` (see --help)"));
        }
    }
    let buildings = !tokens.iter().any(|t| t == "--no-buildings");
    let mode = if tokens.iter().any(|t| t == "--replace") {
        "replace"
    } else {
        "merge"
    };
    // Progress comes as job.progress on this same connection, which is also how the daemon notices a Ctrl+C:
    // once nothing can be written to the connection, the download stops (raw answers are kept for next time).
    let client = match conn.client().await {
        Ok((_, c)) => c,
        Err(e) => return print_error(io, &e, json),
    };
    let mut rx = client.notifications();
    let _ = client.subscribe(&[twinlet_proto::api::Topic::Jobs]).await;
    // The progress lines go to a duplicate of the stderr descriptor: `io.err` holds the stderr lock for the whole
    // command, and a task blocking on that lock would stall the runtime worker the answer needs.
    let err_copy = {
        use std::os::fd::AsFd;
        std::io::stderr()
            .as_fd()
            .try_clone_to_owned()
            .ok()
            .map(std::fs::File::from)
    };
    let printer = (!json).then_some(err_copy).flatten().map(|mut err| {
        tokio::spawn(async move {
            while let Ok(n) = rx.recv().await {
                if n.method != "job.progress" {
                    continue;
                }
                if let Some(l) = n.params["line"].as_str() {
                    let _ = writeln!(err, "  {l}");
                }
            }
        })
    });
    if !json {
        let _ = writeln!(
            io.err,
            "Newcastle city demo: recorded public data from the Urban Observatory, replayed. Not live."
        );
    }
    let r = approve_and_call(
        conn,
        io,
        "workspace.import",
        json!({"path": "demo-city", "mode": mode}),
        json,
    )
    .await;
    let imported = match r {
        Ok(v) => v,
        Err(code) => {
            if let Some(p) = printer {
                p.abort();
            }
            return code;
        }
    };
    let mut areas = Vec::new();
    if buildings {
        for (id, name, b) in CITY_TILES {
            if !json {
                let _ = writeln!(io.err, "Buildings for {name} (OpenStreetMap, one request)...");
            }
            let r = conn
                .call("map.fetch_area", json!({"id": id, "name": name, "bbox": b}), false)
                .await;
            match r {
                Ok(v) => areas.push(json!({"id": id, "ok": true, "cached": v["cached"]})),
                Err(e) => {
                    if !json {
                        let _ = writeln!(io.err, "  Not now: {} {}", e.message(), e.hint());
                    }
                    areas.push(json!({"id": id, "ok": false, "error": e.code.to_string()}))
                }
            }
        }
    }
    if let Some(p) = printer {
        p.abort();
    }
    if json {
        let _ = writeln!(
            io.out,
            "{}",
            serde_json::to_string_pretty(&json!({"import": imported, "areas": areas})).unwrap_or_default()
        );
        return exit::OK;
    }
    let added = &imported["added"];
    let skipped = imported["skipped"].as_array().map_or(0, Vec::len);
    let _ = writeln!(
        io.out,
        "Added {} replayed sensors, {} contexts and {} rules ({skipped} already there).",
        added["sims"].as_i64().unwrap_or(0),
        added["contexts"].as_i64().unwrap_or(0),
        added["rules"].as_i64().unwrap_or(0)
    );
    if buildings {
        let ok = areas.iter().filter(|a| a["ok"] == true).count();
        let _ = writeln!(
            io.out,
            "Buildings: {ok} of {} city-centre areas (about 3 km² each); the rest of the city is shown as sensors over a plain ground.{}",
            areas.len(),
            if ok < areas.len() {
                " Run the command again later for the missing ones."
            } else {
                ""
            }
        );
    }
    let _ = writeln!(
        io.out,
        "Recorded 30 Nov 2026, replayed, not live; sensors that were silent that day are not shown.\n\
         Sensor data: Urban Observatory, Newcastle University, CC BY 4.0. Map data © OpenStreetMap contributors.\n\
         Open the map with `twinlet studio`."
    );
    exit::OK
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---- hand-written commands -----------------------------------------------------------------------------

fn version(io: &mut Io) -> i32 {
    let _ = writeln!(io.out, "twinlet {VERSION} (contracts {CONTRACTS_VERSION})");
    let _ = writeln!(io.out, "{}", brand::line());
    exit::OK
}

fn on_path(cmd: &str) -> bool {
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).any(|d| d.join(cmd).is_file()))
        .unwrap_or(false)
}

fn check(id: &str, ok: bool, title: impl Into<String>, detail: impl Into<String>, fix: Option<String>) -> Value {
    let mut c = json!({"id": id, "ok": ok, "title": title.into(), "detail": detail.into()});
    if let Some(f) = fix {
        c["fix"] = json!(f);
    }
    c
}

/// `twinlet doctor`: local checks (no daemon needed), then the daemon's own `system.doctor`.
async fn doctor(conn: &Conn, io: &mut Io<'_>, json: bool) -> i32 {
    let mut checks = vec![check(
        "runtime",
        true,
        format!("Twinlet {VERSION}"),
        std::env::current_exe()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        None,
    )];
    // Change request CR1: Omarchy is the best experience, not a requirement.
    let omarchy = on_path("omarchy-launch-webapp");
    if omarchy {
        checks.push(check(
            "desktop",
            true,
            "Omarchy desktop",
            "The studio opens as its own app window.",
            None,
        ));
    } else {
        checks.push(check(
            "desktop",
            true,
            "Plain Linux (no Omarchy found)",
            "The studio opens in your default browser. The bar widget and panel need Omarchy; the command line, \
             MCP server, serial monitor, simulator and studio work anywhere.",
            None,
        ));
        let opener = std::env::var_os("BROWSER").is_some() || on_path("xdg-open");
        checks.push(check(
            "browser",
            opener,
            if opener {
                "A browser can be opened"
            } else {
                "No way to open a browser was found"
            },
            if opener {
                "xdg-open or $BROWSER is available."
            } else {
                "Neither xdg-open nor $BROWSER is available."
            },
            (!opener).then(|| {
                "Install xdg-utils, or run `twinlet studio --print-url` and open the address yourself.".to_string()
            }),
        ));
    }
    let mut daemon_ok = false;
    match conn.client().await {
        Ok((_, c)) => {
            daemon_ok = true;
            checks.push(check(
                "daemon",
                true,
                "The Twinlet service is running",
                format!("version {}", c.hello().daemon_version),
                None,
            ));
        }
        Err(e) => checks.push(check(
            "daemon",
            false,
            "The Twinlet service is not running",
            format!(
                "{} {}",
                e.message(),
                e.details.get("reason").and_then(Value::as_str).unwrap_or("")
            ),
            Some(
                "Run `twinlet daemon` in a terminal to see why it stops, and check the log in the state directory."
                    .into(),
            ),
        )),
    }
    if daemon_ok {
        match conn.call("system.doctor", json!({}), true).await {
            Ok(v) => checks.extend(v["checks"].as_array().cloned().unwrap_or_default()),
            Err(e) => checks.push(check(
                "system",
                false,
                "The service could not run its checks",
                render::error(&e),
                None,
            )),
        }
    }
    let all_ok = checks.iter().all(|c| c["ok"] == true);
    let rule = contracts::project()["serial"]["udev_rule_path"]
        .as_str()
        .unwrap_or_default();
    let revoke = contracts::project()["serial"]["revoke_command"]
        .as_str()
        .unwrap_or_default();
    let rule_present = !rule.is_empty() && std::path::Path::new(rule).exists();
    if json {
        let mut v = json!({"ok": all_ok, "checks": checks});
        if rule_present {
            v["usb_access_undo"] = json!(revoke);
        }
        let _ = writeln!(io.out, "{}", serde_json::to_string_pretty(&v).unwrap_or_default());
    } else {
        let _ = writeln!(io.out, "Twinlet doctor");
        for c in &checks {
            let mark = if c["ok"] == true { "ok  " } else { "FAIL" };
            let detail = c["detail"]
                .as_str()
                .filter(|d| !d.is_empty())
                .map(|d| format!(": {d}"))
                .unwrap_or_default();
            let _ = writeln!(io.out, "  {mark} {}{detail}", c["title"].as_str().unwrap_or(""));
            if let Some(f) = c["fix"].as_str().filter(|_| c["ok"] != true) {
                let _ = writeln!(io.out, "       Fix: {f}");
            }
        }
        if rule_present {
            let _ = writeln!(io.out, "\nUSB access was granted with {rule}. To undo it: {revoke}");
        }
        let _ = writeln!(io.out, "\n{}", brand::line());
    }
    if all_ok { exit::OK } else { exit::FAILED }
}

fn studio_url(conn: &Conn) -> Option<String> {
    let text = std::fs::read_to_string(conn.config().env.paths.studio_session()).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    Some(format!(
        "http://127.0.0.1:{}/?s={}",
        v["port"].as_u64()?,
        v["token"].as_str()?
    ))
}

/// `twinlet studio [--view V] [--device-id ID] [--context-id ID] [--print-url]` (CR1: on plain Linux the
/// daemon opens the default browser; when nothing can be opened, the address is printed instead).
async fn studio(conn: &Conn, io: &mut Io<'_>, tokens: &[String]) -> i32 {
    let print_only = tokens.iter().any(|t| t == "--print-url");
    let rest: Vec<String> = tokens.iter().filter(|t| *t != "--print-url").cloned().collect();
    let (params, flags) = match parse_params("studio.open", &rest, &mut String::new) {
        Ok(x) => x,
        Err(e) => return usage_error(io, &e),
    };
    if flags.help {
        let _ = writeln!(
            io.out,
            "{}  --print-url          only print the studio's address (to open it in any browser)",
            method_help("studio", "open", "studio.open")
        );
        return exit::OK;
    }
    if print_only {
        if let Err(e) = conn.client().await {
            return print_error(io, &e, flags.json);
        }
        return match studio_url(conn) {
            Some(u) => {
                let _ = writeln!(io.out, "{u}");
                exit::OK
            }
            None => {
                let _ = writeln!(
                    io.err,
                    "The studio server has not started yet. Run `twinlet studio` once, then try again."
                );
                exit::FAILED
            }
        };
    }
    match conn.call("studio.open", params, false).await {
        Ok(v) if flags.json => {
            print_result(io, "studio.open", &v, true);
            exit::OK
        }
        Ok(v) => {
            let msg = if v["already_open"] == true {
                "The studio was already open."
            } else if v["opened"] == true {
                "The studio is opening."
            } else {
                "The studio could not be shown."
            };
            let _ = writeln!(io.out, "{msg}");
            if v["opened"] != true
                && let Some(u) = studio_url(conn)
            {
                let _ = writeln!(io.out, "Open this address in any browser: {u}");
            }
            exit::OK
        }
        Err(e) => {
            let code = print_error(io, &e, flags.json);
            if !flags.json
                && let Some(u) = studio_url(conn)
            {
                let _ = writeln!(io.out, "Open this address in any browser instead: {u}");
            }
            code
        }
    }
}

/// Turn terminal echo off or on (for the Wi-Fi password) with `stty`, which every Linux has.
fn set_echo(tty: &PathBuf, on: bool) -> bool {
    let Ok(f) = std::fs::File::open(tty) else { return false };
    std::process::Command::new("stty")
        .arg(if on { "echo" } else { "-echo" })
        .stdin(f)
        .status()
        .is_ok_and(|s| s.success())
}

/// `twinlet wifi add [SSID]`: a person types the password on the terminal; it goes straight to the
/// daemon and is never printed. Refused without a terminal, so an agent cannot use it.
async fn wifi_add(conn: &Conn, io: &mut Io<'_>, tokens: &[String]) -> i32 {
    if tokens.iter().any(|t| t == "--help") {
        let _ = writeln!(
            io.out,
            "twinlet wifi add [SSID]\n\nSave a Wi-Fi network for boards that connect over Wi-Fi. You type the password; it is stored in Twinlet's secrets file and never shown or given to agents."
        );
        return exit::OK;
    }
    if !io.tty_ok() {
        let _ = writeln!(
            io.err,
            "twinlet wifi add needs a person at a terminal: it asks for the Wi-Fi password, which agents never handle. Run it yourself in a terminal, or add the network in the Twinlet studio."
        );
        return exit::USAGE;
    }
    let tty = io.tty.clone().expect("checked");
    let ssid = match tokens.iter().find(|t| !t.starts_with("--")) {
        Some(s) => s.clone(),
        None => match ask_tty(io, "Wi-Fi network name (SSID): ") {
            Some(s) if !s.is_empty() => s,
            _ => return usage_error(io, "no network name given"),
        },
    };
    let echo_off = set_echo(&tty, false);
    let password = ask_tty(io, &format!("Password for \"{ssid}\" (not shown): "));
    if echo_off {
        set_echo(&tty, true);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().write(true).open(&tty) {
        let _ = writeln!(f);
    }
    let Some(password) = password else {
        return usage_error(io, "no password given");
    };
    match conn
        .call(
            "wifi.set",
            json!({"ssid": ssid, "password": password, "default": true}),
            false,
        )
        .await
    {
        Ok(_) => {
            let _ = writeln!(
                io.out,
                "Saved Wi-Fi network \"{ssid}\". Boards built from now on can join it."
            );
            exit::OK
        }
        Err(e) => print_error(io, &e, false),
    }
}

/// `twinlet skill install [--dir DIR] [--force] [--print]`.
fn skill_install(io: &mut Io<'_>, tokens: &[String]) -> i32 {
    if tokens.iter().any(|t| t == "--help") {
        let _ = writeln!(
            io.out,
            "twinlet skill install [--dir DIR] [--force] [--print]\n\nWrite a short agent skill that points at the Twinlet guide. Default: ~/.claude/skills/twinlet/SKILL.md."
        );
        return exit::OK;
    }
    if tokens.iter().any(|t| t == "--print") {
        let _ = write!(io.out, "{SKILL_MD}");
        return exit::OK;
    }
    let force = tokens.iter().any(|t| t == "--force");
    let dir = match tokens.iter().position(|t| t == "--dir") {
        Some(i) => match tokens.get(i + 1) {
            Some(d) => PathBuf::from(d),
            None => return usage_error(io, "--dir needs a directory"),
        },
        None => match &io.home {
            Some(h) => h.join(".claude/skills/twinlet"),
            None => return usage_error(io, "HOME is not set; pass --dir"),
        },
    };
    let file = dir.join("SKILL.md");
    match std::fs::read_to_string(&file) {
        Ok(existing) if existing == SKILL_MD => {
            let _ = writeln!(io.out, "The Twinlet skill is already installed at {}.", file.display());
            return exit::OK;
        }
        Ok(_) if !force => {
            let _ = writeln!(
                io.err,
                "{} exists and differs; pass --force to replace it.",
                file.display()
            );
            return exit::FAILED;
        }
        _ => {}
    }
    if let Err(e) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&file, SKILL_MD)) {
        let _ = writeln!(io.err, "Could not write {}: {e}", file.display());
        return exit::FAILED;
    }
    let _ = writeln!(io.out, "Installed the Twinlet skill at {}.", file.display());
    let _ = writeln!(io.out, "Connect the tools too: {}", mcp::ADD_LINE);
    exit::OK
}

/// `twinlet events subscribe --topics a,b [--count N] [--json]`: print notifications as they arrive.
async fn events_subscribe(conn: &Conn, io: &mut Io<'_>, tokens: &[String]) -> i32 {
    let mut count: Option<usize> = None;
    let mut rest = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        if tokens[i] == "--count" {
            count = tokens.get(i + 1).and_then(|n| n.parse().ok());
            i += 2;
            continue;
        }
        rest.push(tokens[i].clone());
        i += 1;
    }
    let (params, flags) = match parse_params("events.subscribe", &rest, &mut String::new) {
        Ok(x) => x,
        Err(e) => return usage_error(io, &e),
    };
    if flags.help {
        let _ = writeln!(
            io.out,
            "{}  --count N            stop after N notifications",
            method_help("events", "subscribe", "events.subscribe")
        );
        return exit::OK;
    }
    if let Err(e) = schema::validate_params("events.subscribe", &params) {
        return print_error(io, &e, flags.json);
    }
    let client = match conn.client().await {
        Ok((_, c)) => c,
        Err(e) => return print_error(io, &e, flags.json),
    };
    let mut rx = client.notifications();
    if let Err(e) = client.call("events.subscribe", params).await {
        return print_error(io, &e, flags.json);
    }
    let mut seen = 0usize;
    loop {
        if count.is_some_and(|c| seen >= c) {
            return exit::OK;
        }
        let n = tokio::select! {
            n = rx.recv() => n,
            _ = tokio::signal::ctrl_c() => return exit::OK,
        };
        match n {
            Ok(n) => {
                seen += 1;
                if flags.json {
                    let _ = writeln!(io.out, "{}", json!({"method": n.method, "params": n.params}));
                } else {
                    let _ = writeln!(io.out, "{}\n{}", n.method, render::result(&n.method, &n.params));
                }
                let _ = io.out.flush();
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(k)) => {
                let _ = writeln!(io.err, "({k} notifications skipped: output too slow)");
            }
            Err(_) => {
                let _ = writeln!(io.err, "The connection to the Twinlet service closed.");
                return exit::FAILED;
            }
        }
    }
}

fn usage_error(io: &mut Io<'_>, msg: &str) -> i32 {
    let _ = writeln!(io.err, "twinlet: {msg}\nRun `twinlet --help` for the list of commands.");
    exit::USAGE
}

/// Run one command line. `args[0]` is the program.
pub async fn run(args: &[String], cfg: ConnectConfig, io: &mut Io<'_>) -> i32 {
    let words: Vec<String> = args.iter().skip(1).cloned().collect();
    let conn = Conn::new(cfg);
    let first = words.first().map(String::as_str);
    let rest = if words.len() > 1 { &words[1..] } else { &[][..] };
    match first {
        None | Some("help" | "--help" | "-h") => {
            let _ = write!(io.out, "{}", usage());
            exit::OK
        }
        Some("--version" | "-V" | "version") => version(io),
        Some("doctor") => doctor(&conn, io, rest.iter().any(|t| t == "--json")).await,
        Some("demo") => demo(&conn, io, rest).await,
        Some("studio") => studio(&conn, io, rest).await,
        Some("guide") => {
            let topic = rest.first().map(String::as_str).unwrap_or("all");
            if !guide::TOPICS.contains(&topic) {
                return usage_error(
                    io,
                    &format!(
                        "unknown guide topic \"{topic}\"; choose from {}",
                        guide::TOPICS.join(", ")
                    ),
                );
            }
            let _ = writeln!(io.out, "{}", guide::topic(topic));
            exit::OK
        }
        Some("mcp") => {
            // `twinlet mcp` itself is started by lib::main (it owns stdin/stdout); only help gets here.
            let _ = writeln!(io.out, "{}", mcp_help());
            exit::OK
        }
        Some("skill") => match rest.first().map(String::as_str) {
            Some("install") => skill_install(io, &rest[1..]),
            _ => usage_error(io, "usage: twinlet skill install [--dir DIR] [--force] [--print]"),
        },
        Some("wifi") if rest.first().is_some_and(|v| v == "add") => wifi_add(&conn, io, &rest[1..]).await,
        Some("wifi") if rest.first().is_some_and(|v| v == "remove") => {
            let Some(ssid) = rest.get(1) else {
                return usage_error(io, "usage: twinlet wifi remove SSID");
            };
            call_with_approval(&conn, io, "wifi.set", json!({"ssid": ssid, "password": null}), false).await
        }
        Some("wifi") if rest.first().is_some_and(|v| v == "set") => usage_error(
            io,
            "Wi-Fi passwords are only typed by a person: use `twinlet wifi add` (it asks on the terminal) or the studio.",
        ),
        Some("approval") if rest.first().is_some_and(|v| v == "decide") => usage_error(
            io,
            "approvals are decided by a person in the Twinlet panel, the studio, or the desktop notification. \
             The command line cannot approve, so an agent cannot approve its own request.",
        ),
        Some("events") if rest.first().is_some_and(|v| v == "subscribe") => {
            events_subscribe(&conn, io, &rest[1..]).await
        }
        Some(noun) => {
            let Some(verb) = rest.first() else {
                return match noun_help(noun) {
                    Some(h) => {
                        let _ = write!(io.out, "{h}");
                        exit::OK
                    }
                    None => usage_error(io, &format!("unknown command \"{noun}\"")),
                };
            };
            if verb == "--help" {
                return match noun_help(noun) {
                    Some(h) => {
                        let _ = write!(io.out, "{h}");
                        exit::OK
                    }
                    None => usage_error(io, &format!("unknown command \"{noun}\"")),
                };
            }
            let Some(method) = find_method(noun, verb) else {
                return usage_error(io, &format!("unknown command \"{noun} {verb}\""));
            };
            let mut read_stdin = || {
                let mut s = String::new();
                let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut s);
                s
            };
            let (params, flags) = match parse_params(&method, &rest[1..], &mut read_stdin) {
                Ok(x) => x,
                Err(e) => return usage_error(io, &e),
            };
            if flags.help {
                let _ = write!(io.out, "{}", method_help(noun, verb, &method));
                return exit::OK;
            }
            // Check locally first so a typo is explained without starting anything.
            if let Err(e) = schema::validate_params(&method, &params) {
                return print_error(io, &e, flags.json);
            }
            call_with_approval(&conn, io, &method, params, flags.json).await
        }
    }
}

/// `twinlet mcp --help`.
pub fn mcp_help() -> String {
    let sets: Vec<String> = catalog::TOOLSETS
        .iter()
        .map(|(s, nouns)| format!("  {s:<7} {}", nouns.join(", ")))
        .collect();
    format!(
        "twinlet mcp [--tools SETS]\n\nRun the Twinlet MCP server over stdio (it starts the Twinlet service when needed).\n\n\
         Add it to Claude Code:\n  {}\nOther clients: command `twinlet`, argument `mcp`, transport stdio.\n\n\
         --tools SETS   comma-separated toolsets to advertise (default all, {} tools):\n{}\n",
        mcp::ADD_LINE,
        catalog::tools().len(),
        sets.join("\n")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(method: &str, words: &[&str]) -> Result<Value, String> {
        let tokens: Vec<String> = words.iter().map(|s| s.to_string()).collect();
        parse_params(method, &tokens, &mut String::new).map(|(v, _)| v)
    }

    #[test]
    fn city_tiles_match_the_geo_crate() {
        let geo: Vec<(&str, &str, [f64; 4])> = twinlet_geo::city::CORE_TILES.iter().map(|t| (t.0, t.1, t.2)).collect();
        assert_eq!(CITY_TILES.to_vec(), geo);
        assert!(CITY_HELP.contains("Not live") && CITY_HELP.contains("CC BY 4.0"));
    }

    #[test]
    fn every_method_has_a_command() {
        let n = contracts::methods()["methods"].as_array().unwrap().len();
        assert_eq!(commands().len(), n);
        assert_eq!(find_method("map", "set-home").as_deref(), Some("map.set_home"));
        assert_eq!(
            find_method("toolchain", "install_core").as_deref(),
            Some("toolchain.install_core")
        );
    }

    #[test]
    fn parameters_from_flags_and_positionals() {
        assert_eq!(
            p("device.show", &["desk-sensor"]).unwrap(),
            json!({"device_id": "desk-sensor"})
        );
        assert_eq!(
            p(
                "serial.read",
                &["--port", "/dev/ttyUSB0", "--since-seq", "41", "--wait_s=2"]
            )
            .unwrap(),
            json!({"port": "/dev/ttyUSB0", "since_seq": 41, "wait_s": 2})
        );
        assert_eq!(
            p("command.send", &["desk-sensor", "led", "--args", r#"{"on":true}"#]).unwrap(),
            json!({"device_id": "desk-sensor", "name": "led", "args": {"on": true}})
        );
        assert_eq!(
            p("events.subscribe", &["--topics", "devices,serial"]).unwrap(),
            json!({"topics": ["devices", "serial"]})
        );
        assert_eq!(
            p("serial.open", &["/dev/ttyUSB0", "--reset"]).unwrap()["reset"],
            json!(true)
        );
        assert!(p("device.show", &["--nope", "x"]).is_err());
        assert!(p("system.status", &["extra"]).is_err());
        assert_eq!(
            p("device.add", &["--params", r#"{"name":"Desk"}"#]).unwrap(),
            json!({"name": "Desk"})
        );
    }
}
