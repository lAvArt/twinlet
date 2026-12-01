// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `twinlet mcp` against WP1's mock-control: the advertised catalogue, a conformance call of every tool,
//! the contract examples, errors, approval pass-through and elicitation, progress, images, untrusted-text
//! marking, resources, prompts and completion.

mod common;

use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;

use common::{McpClient, MockServer, no_handler, note, ok};
use serde_json::{Value, json};
use twinlet_cli::catalog;
use twinlet_proto::contracts;
use twinlet_proto::rpc::ClientKind;

fn catalogue_names() -> Vec<String> {
    contracts::mcp_tools()["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

async fn client(mock: &MockServer, sets: &str) -> McpClient {
    McpClient::start(mock.config(ClientKind::Mcp), sets, json!({}), no_handler())
        .await
        .0
}

fn text_of(result: &Value) -> String {
    result["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["type"] == "text")
        .map(|c| c["text"].as_str().unwrap().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn initialize_reports_name_instructions_and_capabilities() {
    let mock = MockServer::start(None).await;
    let (_c, init) = McpClient::start(mock.config(ClientKind::Mcp), "all", json!({}), no_handler()).await;
    let r = &init["result"];
    assert_eq!(r["serverInfo"]["name"], "twinlet");
    assert_eq!(r["serverInfo"]["version"], twinlet_proto::VERSION);
    assert_eq!(r["protocolVersion"], "2025-06-18");
    assert_eq!(r["instructions"], contracts::mcp_tools()["server"]["instructions"]);
    assert_eq!(r["capabilities"]["resources"]["subscribe"], true);
    assert!(r["capabilities"]["tools"].is_object() && r["capabilities"]["prompts"].is_object());
    assert!(r["capabilities"]["completions"].is_object());
    assert!(mock.calls().is_empty(), "initialize must not need the daemon");
}

#[tokio::test]
async fn tools_list_matches_the_catalogue_per_toolset() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let r = c.request("tools/list", json!({})).await;
    let tools = r["result"]["tools"].as_array().unwrap().clone();
    let names: Vec<String> = tools.iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
    assert_eq!(names, catalogue_names(), "all 78 tools, in catalogue order");
    assert_eq!(names.len(), 78);

    // Each toolset advertises exactly the catalogue tools whose noun belongs to it (03-mcp.md § Shape).
    let mut union = BTreeSet::new();
    for (set, nouns) in catalog::TOOLSETS {
        let mut c = client(&mock, set).await;
        let r = c.request("tools/list", json!({})).await;
        let got: Vec<String> = r["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect();
        let want: Vec<String> = catalogue_names()
            .into_iter()
            .filter(|n| nouns.contains(&n.split('_').next().unwrap()))
            .collect();
        assert_eq!(got, want, "toolset {set}");
        assert!(!got.is_empty());
        union.extend(got);
    }
    assert_eq!(union.len(), 78, "the toolsets cover every tool exactly");
    let mut c = client(&mock, "core,serial").await;
    let r = c.request("tools/list", json!({})).await;
    let n = r["result"]["tools"].as_array().unwrap().len();
    assert_eq!(
        n,
        1 + 2 + 10 + 3 + 3 + 1 + 8,
        "guide, system, device, telemetry, command, event + serial"
    );

    // Every schema is self-contained, valid, and an object schema at the root.
    for t in &tools {
        for key in ["inputSchema", "outputSchema"] {
            let s = &t[key];
            assert_eq!(s["type"], "object", "{} {key}", t["name"]);
            let text = s.to_string();
            for (i, _) in text.match_indices("\"$ref\":\"") {
                let rest = &text[i + 8..];
                let target = &rest[..rest.find('"').unwrap()];
                let name = target
                    .strip_prefix("#/$defs/")
                    .unwrap_or_else(|| panic!("{} has external ref {target}", t["name"]));
                assert!(s["$defs"][name].is_object(), "{}: local ref {name} resolves", t["name"]);
            }
            jsonschema::validator_for(s).unwrap_or_else(|e| panic!("{} {key} does not compile: {e}", t["name"]));
        }
        assert!(t["annotations"]["readOnlyHint"].is_boolean());
    }
}

/// Smallest arguments for a tool: required properties from its bundled input schema.
fn minimal_args(name: &str) -> Value {
    let tool = catalog::tool(name).unwrap();
    let v = twinlet_proto::mock::example_value(&tool.input_schema);
    let validator = jsonschema::validator_for(&tool.input_schema).unwrap();
    assert!(
        validator.is_valid(&v),
        "{name}: generated arguments do not validate: {v}"
    );
    v
}

#[tokio::test]
async fn conformance_every_tool_against_mock_control() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let mut called = HashSet::new();
    for tool in catalog::tools() {
        mock.clear();
        let args = minimal_args(&tool.name);
        let r = c.call_tool(&tool.name, args.clone()).await;
        assert!(r.get("error").is_none(), "{}: protocol error {r}", tool.name);
        let res = &r["result"];
        assert!(!text_of(res).is_empty(), "{}: no text content", tool.name);
        let structured = &res["structuredContent"];
        if res["isError"] == true {
            assert!(
                structured["error"]["code"].is_string(),
                "{}: error without error object",
                tool.name
            );
        } else {
            let out = jsonschema::validator_for(&tool.wire["outputSchema"]).unwrap();
            assert!(
                out.is_valid(structured),
                "{}: structuredContent does not match outputSchema: {structured}",
                tool.name
            );
        }
        match &tool.method {
            None => assert!(mock.calls().is_empty(), "guide is answered locally"),
            Some(m) => {
                assert_eq!(
                    mock.calls(),
                    vec![(m.clone(), args.clone())],
                    "{} maps to exactly one control request",
                    tool.name
                )
            }
        }
        called.insert(tool.name.clone());
    }
    assert_eq!(called.len(), 78);
}

#[tokio::test]
async fn contract_examples_map_to_the_expected_control_requests() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let mut checked = 0;
    for call in contracts::control_calls()["calls"].as_array().unwrap() {
        let Some(req) = call.get("request") else { continue };
        let method = req["method"].as_str().unwrap();
        let Some(tool) = catalog::tool_for_method(method) else {
            continue;
        };
        mock.clear();
        let r = c.call_tool(&tool.name, req["params"].clone()).await;
        assert_eq!(
            mock.calls(),
            vec![(method.to_string(), req["params"].clone())],
            "{method}"
        );
        let res = &r["result"];
        let resp = &call["response"];
        if let Some(result) = resp.get("result") {
            assert_ne!(res["isError"], true);
            assert_eq!(
                &res["structuredContent"], result,
                "{method}: result passes through unchanged"
            );
        } else {
            let data = &resp["error"]["data"];
            assert_eq!(res["isError"], true, "{method}");
            assert_eq!(res["structuredContent"]["error"]["code"], data["code"]);
            assert_eq!(res["structuredContent"]["error"]["message"], data["message"]);
            assert_eq!(res["structuredContent"]["error"]["hint"], data["hint"]);
        }
        checked += 1;
    }
    assert!(checked >= 7, "examples checked: {checked}");
}

#[tokio::test]
async fn errors_become_is_error_with_the_contracted_text() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let r = c
        .call_tool(
            "command_send",
            json!({"device_id": "garden-pi", "name": "pump", "args": {"on": true}, "approval": "ap_aaaaaaaaaaaa"}),
        )
        .await;
    let res = &r["result"];
    assert_eq!(res["isError"], true);
    assert_eq!(res["structuredContent"]["error"]["code"], "DEVICE_OFFLINE");
    assert_eq!(res["structuredContent"]["error"]["retryable"], true);
    assert_eq!(
        text_of(res),
        "Device is offline: \"Garden Pi\" was last seen 3 hours ago. It cannot receive this now. \
         Next: Check its power and network, then run device_show. For a simulated device, call sim_start."
    );

    // No daemon at all: still a tool result, not a protocol failure.
    let dir = tempfile::tempdir().unwrap();
    let cfg = twinlet_cli::conn::ConnectConfig::socket(dir.path().join("none.sock"), ClientKind::Mcp);
    let (mut c, _) = McpClient::start(cfg, "all", json!({}), no_handler()).await;
    let r = c.call_tool("system_status", json!({})).await;
    assert_eq!(r["result"]["isError"], true);
    assert_eq!(r["result"]["structuredContent"]["error"]["code"], "DAEMON_UNAVAILABLE");
    assert!(text_of(&r["result"]).starts_with("Twinlet is not running: "));
}

#[tokio::test]
async fn approval_required_passes_through() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let args = json!({"device_id": "desk-sensor", "name": "led", "args": {"on": true}});
    let r = c.call_tool("command_send", args.clone()).await;
    let res = &r["result"];
    assert_ne!(res["isError"], true, "approval_required is not an error");
    assert_eq!(res["structuredContent"]["status"], "approval_required");
    assert_eq!(res["structuredContent"]["approval"]["id"], "ap_k3m9x2p7q1zt");
    let t = text_of(res);
    assert!(
        t.starts_with("Approval required (desktop mode, id ap_k3m9x2p7q1zt): Send command"),
        "{t}"
    );
    assert!(t.contains("Next: Tell the user what you are about to do"), "{t}");
    // The agent's second call with the id goes through unchanged.
    let mut again = args.clone();
    again["approval"] = json!("ap_k3m9x2p7q1zt");
    let r = c.call_tool("command_send", again.clone()).await;
    assert_eq!(r["result"]["structuredContent"]["ok"], true);
    assert_eq!(mock.calls().last().unwrap(), &("command.send".to_string(), again));
}

#[tokio::test]
async fn sketch_flash_rejects_target_and_provision() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    for extra in [
        json!({"target": {"via": "serial", "port": "/dev/ttyUSB0", "fqbn": "esp32:esp32:esp32"}}),
        json!({"provision": {"device_id": "desk-sensor"}}),
    ] {
        let mut args = json!({"sketch_id": "blink", "device_id": "desk-sensor"});
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let r = c.call_tool("sketch_flash", args).await;
        assert_eq!(r["error"]["code"], -32602, "{r}");
        assert_eq!(r["error"]["data"]["error"]["code"], "INVALID_PARAMS");
    }
    assert!(mock.calls().is_empty(), "nothing reached the daemon");
    // Unknown tools and tools outside the advertised toolsets are protocol errors too.
    let r = c.call_tool("approval_decide", json!({})).await;
    assert_eq!(r["error"]["code"], -32602);
    let mut serial_only = client(&mock, "serial").await;
    let r = serial_only.call_tool("device_list", json!({})).await;
    assert_eq!(r["error"]["code"], -32602);
}

#[tokio::test]
async fn device_names_and_serial_lines_are_marked_untrusted() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let r = c.call_tool("device_show", json!({"device_id": "desk-sensor"})).await;
    let t = text_of(&r["result"]);
    assert!(t.contains("name: [device text] Desk sensor"), "{t}");
    assert!(t.contains("[device text] blink-report"), "firmware strings: {t}");
    assert!(
        t.contains("1796140810000 (2026-12-01 16:00:10Z)"),
        "times are readable: {t}"
    );
    let r = c
        .call_tool(
            "serial_read",
            json!({"port": "/dev/ttyUSB0", "since_seq": 41, "wait_s": 2}),
        )
        .await;
    let t = text_of(&r["result"]);
    assert!(t.contains("[device text] temp=21.4 hum=40"), "{t}");
    assert!(
        t.contains("(info) released for upload") && !t.contains("[device text] released"),
        "{t}"
    );
    let r = c.call_tool("serial_ports", json!({})).await;
    assert!(text_of(&r["result"]).contains("product: [device text] USB Serial"));
    // Structured content is never altered.
    assert_eq!(r["result"]["structuredContent"]["ports"][0]["product"], "USB Serial");
}

#[tokio::test]
async fn agent_mode_asks_through_elicitation_when_offered() {
    let pending = json!({"status": "approval_required",
        "approval": {"id": "ap_aaaabbbbcccc", "mode": "agent", "summary": "Send command \"led\" to Desk sensor",
                     "effects": ["Desk sensor runs the command immediately"], "expires_at": 1796140930000i64, "state": "pending"},
        "next": "Call command_send again with the same arguments plus approval: \"ap_aaaabbbbcccc\"."});
    let p2 = pending.clone();
    let over: common::Override = Arc::new(move |req, _| {
        (req.method == "command.send").then(|| {
            if req.params.get("approval").is_some() {
                vec![ok(req, json!({"command_id": "c_0002", "ok": true, "elapsed_ms": 12}))]
            } else {
                vec![ok(req, p2.clone())]
            }
        })
    });
    let mock = MockServer::start(Some(over)).await;
    let args = json!({"device_id": "desk-sensor", "name": "led", "args": {"on": true}});

    // Accepted in the client's dialog: the server makes the confirming call itself.
    let accept: common::ClientHandler = Arc::new(|r| {
        (r["method"] == "elicitation/create").then(|| json!({"action": "accept", "content": {"approve": true}}))
    });
    let (mut c, _) = McpClient::start(mock.config(ClientKind::Mcp), "all", json!({"elicitation": {}}), accept).await;
    let r = c.call_tool("command_send", args.clone()).await;
    assert_eq!(r["result"]["structuredContent"]["ok"], true, "{r}");
    let asked = c.server_requests.lock().unwrap().clone();
    assert_eq!(asked.len(), 1);
    assert!(
        asked[0]["params"]["message"]
            .as_str()
            .unwrap()
            .contains("Send command \"led\" to Desk sensor")
    );
    let calls = mock.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].1["approval"], "ap_aaaabbbbcccc");

    // Declined: APPROVAL_DENIED and no confirming call.
    mock.clear();
    let decline: common::ClientHandler = Arc::new(|_| Some(json!({"action": "decline"})));
    let (mut c, _) = McpClient::start(mock.config(ClientKind::Mcp), "all", json!({"elicitation": {}}), decline).await;
    let r = c.call_tool("command_send", args.clone()).await;
    assert_eq!(r["result"]["isError"], true);
    assert_eq!(r["result"]["structuredContent"]["error"]["code"], "APPROVAL_DENIED");
    assert_eq!(mock.calls().len(), 1);

    // A client without elicitation gets the approval_required answer to act on.
    mock.clear();
    let mut c = client(&mock, "all").await;
    let r = c.call_tool("command_send", args).await;
    assert_eq!(r["result"]["structuredContent"], pending);
    assert!(c.server_requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn long_calls_report_progress_from_job_notifications() {
    let over: common::Override = Arc::new(|req, _| {
        (req.method == "sketch.compile").then(|| {
            vec![
                note("job.progress", json!({"job_id": "job_000000000001", "kind": "compile", "phase": "compiling", "percent": 40, "done": false})),
                note("job.progress", json!({"job_id": "job_000000000001", "kind": "flash", "phase": "other job", "percent": 90, "done": false})),
                note("job.progress", json!({"job_id": "job_000000000001", "kind": "compile", "phase": "linking", "percent": 90, "line": "Sketch uses 251 KB", "done": false})),
                ok(req, json!({"ok": true, "board": "esp32:esp32:esp32", "diagnostics": [], "elapsed_s": 3.5})),
            ]
        })
    });
    let mock = MockServer::start(Some(over)).await;
    let mut c = client(&mock, "all").await;
    let r = c
        .request(
            "tools/call",
            json!({"name": "sketch_compile", "arguments": {"sketch_id": "blink"}, "_meta": {"progressToken": "p1"}}),
        )
        .await;
    assert!(r["result"].is_object(), "{r}");
    let linking = c
        .wait_notification(|n| {
            n["method"] == "notifications/progress"
                && n["params"]["message"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("linking"))
        })
        .await;
    let linking = linking.expect("progress for the linking phase");
    assert_eq!(linking["params"]["progressToken"], "p1");
    assert_eq!(linking["params"]["progress"], 90.0);
    assert_eq!(linking["params"]["message"], "linking: Sketch uses 251 KB");
    let all: Vec<Value> = c
        .notifications
        .lock()
        .unwrap()
        .iter()
        .filter(|n| n["method"] == "notifications/progress")
        .cloned()
        .collect();
    assert!(
        all.iter().all(|n| n["params"]["message"] != "other job"),
        "other job kinds are not forwarded"
    );
    let values: Vec<f64> = all.iter().map(|n| n["params"]["progress"].as_f64().unwrap()).collect();
    assert!(values.windows(2).all(|w| w[1] > w[0]), "progress increases: {values:?}");
}

#[tokio::test]
async fn map_snapshot_returns_the_image() {
    let png_dir = tempfile::tempdir().unwrap();
    let png = png_dir.path().join("snap.png");
    let bytes = b"\x89PNG\r\n\x1a\nfake-png-body";
    std::fs::write(&png, bytes).unwrap();
    let path = png.display().to_string();
    let over: common::Override = Arc::new(move |req, _| {
        (req.method == "map.snapshot").then(|| vec![ok(req, json!({"path": path, "width": 1024, "height": 640}))])
    });
    let mock = MockServer::start(Some(over)).await;
    let mut c = client(&mock, "map").await;
    let r = c.call_tool("map_snapshot", json!({})).await;
    let content = r["result"]["content"].as_array().unwrap();
    let image = content.iter().find(|b| b["type"] == "image").expect("image content");
    assert_eq!(image["mimeType"], "image/png");
    assert_eq!(image["data"], twinlet_cli::b64::encode(bytes));
    assert!(text_of(&r["result"]).contains("snap.png"));
}

#[tokio::test]
async fn resources_read_and_subscribe() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let r = c.request("resources/list", json!({})).await;
    let uris: Vec<&str> = r["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["uri"].as_str().unwrap())
        .collect();
    for u in [
        "twinlet://guide",
        "twinlet://protocol",
        "twinlet://status",
        "twinlet://devices",
        "twinlet://contexts",
        "twinlet://events",
        "twinlet://library/arduino",
        "twinlet://library/python",
    ] {
        assert!(uris.contains(&u), "{u} listed");
    }
    let r = c.request("resources/templates/list", json!({})).await;
    assert_eq!(r["result"]["resourceTemplates"].as_array().unwrap().len(), 5);

    let r = c.request("resources/read", json!({"uri": "twinlet://guide"})).await;
    let guide = r["result"]["contents"][0]["text"].as_str().unwrap();
    assert_eq!(guide, twinlet_cli::guide::served());
    assert!(!guide.contains("Working on Twinlet itself"));
    assert!(!guide.contains("Twinise"), "no brand in MCP output");

    let r = c
        .request("resources/read", json!({"uri": "twinlet://devices/desk-sensor"}))
        .await;
    let v: Value = serde_json::from_str(r["result"]["contents"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(v["device"]["name"], "Desk sensor");
    assert_eq!(r["result"]["contents"][0]["mimeType"], "application/json");

    mock.clear();
    let r = c
        .request("resources/read", json!({"uri": "twinlet://devices/desk-sensor/logs"}))
        .await;
    assert_eq!(r["result"]["contents"][0]["mimeType"], "text/plain");
    assert_eq!(
        mock.calls(),
        vec![(
            "device.logs".to_string(),
            json!({"device_id": "desk-sensor", "limit": 200})
        )]
    );

    mock.clear();
    let r = c
        .request("resources/read", json!({"uri": "twinlet://contexts/studio"}))
        .await;
    assert!(
        r["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("\"summary\"")
    );
    assert_eq!(
        mock.calls()[1],
        (
            "context.summary".to_string(),
            json!({"context_id": "studio", "window_s": 300})
        )
    );

    let r = c.request("resources/read", json!({"uri": "twinlet://nope"})).await;
    assert_eq!(r["error"]["code"], -32002);

    // Subscribing to the device list: the daemon's device.changed becomes resources/updated.
    let r = c
        .request("resources/subscribe", json!({"uri": "twinlet://devices"}))
        .await;
    assert!(r["result"].is_object(), "{r}");
    let n = c
        .wait_notification(|n| n["method"] == "notifications/resources/updated")
        .await;
    assert_eq!(n.expect("an update")["params"]["uri"], "twinlet://devices");
    let r = c
        .request("resources/subscribe", json!({"uri": "twinlet://status"}))
        .await;
    assert!(r["error"].is_object(), "status is not subscribable");
}

#[tokio::test]
async fn prompts_expand_to_plans() {
    let mock = MockServer::start(None).await;
    let mut c = client(&mock, "all").await;
    let r = c.request("prompts/list", json!({})).await;
    let names: Vec<&str> = r["result"]["prompts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "first_device",
            "add_real_device",
            "write_sketch",
            "build_context",
            "diagnose_device"
        ]
    );
    let r = c
        .request(
            "prompts/get",
            json!({"name": "first_device", "arguments": {"hardware": "none"}}),
        )
        .await;
    let text = r["result"]["messages"][0]["content"]["text"].as_str().unwrap();
    assert!(
        text.contains("hardware: none") && text.contains("sim_create preset=blink"),
        "{text}"
    );
    assert!(text.contains("Approval: sketch_flash"), "{text}");
    let r = c
        .request(
            "prompts/get",
            json!({"name": "write_sketch", "arguments": {"device_id": "x"}}),
        )
        .await;
    assert_eq!(r["error"]["code"], -32602, "missing required goal");
}

#[tokio::test]
async fn completion_of_ids_and_the_guide_tool() {
    let over: common::Override = Arc::new(|req, _| {
        (req.method == "device.list").then(|| {
            let d = |id: &str| {
                let mut v = twinlet_proto::mock::example_value(
                    &json!({"$ref": "https://twinlet.invalid/contracts/data-model/defs.schema.json#/$defs/Device"}),
                );
                v["id"] = json!(id);
                v
            };
            vec![ok(
                req,
                json!({"devices": [d("desk-sensor"), d("door"), d("garden-pi")]}),
            )]
        })
    });
    let mock = MockServer::start(Some(over)).await;
    let mut c = client(&mock, "all").await;
    let r = c
        .request(
            "completion/complete",
            json!({"ref": {"type": "ref/resource", "uri": "twinlet://devices/{device_id}"}, "argument": {"name": "device_id", "value": "d"}}),
        )
        .await;
    assert_eq!(r["result"]["completion"]["values"], json!(["desk-sensor", "door"]));
    let r = c.call_tool("guide", json!({"topic": "safety"})).await;
    let md = r["result"]["structuredContent"]["markdown"].as_str().unwrap();
    assert!(md.contains("## Approval") && md.contains("## Golden rules"));
    assert!(
        mock.calls().iter().all(|(m, _)| m == "device.list"),
        "guide needs no daemon"
    );
}
