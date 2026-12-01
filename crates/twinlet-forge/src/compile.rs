// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Building a sketch: a copy in `<cache>/build/<sketch>/src/<sketch>/` plus the generated `twinlet_config.h`,
//! compiled by arduino-cli into `<cache>/build/<sketch>/out/`, with diagnostics explained. The header can hold a
//! pairing key and Wi-Fi details, so it is written with mode 0600, removed after the build, and every byte of
//! tool output is scrubbed of those values.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use twinlet_proto::api::SketchCompileResult;
use twinlet_proto::model::{Provision, SketchKind, SketchLastBuild};
use twinlet_proto::{ApiError, CancellationToken, ErrorCode, Job};
use twinlet_serial::Catalog;

use crate::Scrub;
use crate::cli::{ArduinoCli, Sub};
use crate::sketch::{BuildConfig, Store, sha256};

/// A finished build.
pub struct Built {
    /// The control-API result.
    pub result: SketchCompileResult,
    /// Folder holding the binaries (for upload).
    pub out_dir: PathBuf,
    /// The build copy of the sketch.
    pub src_dir: PathBuf,
}

/// Hash identifying this source for this board (`fw.build`, at most 16 characters).
pub fn build_hash(board: &str, sources: &[(String, Vec<u8>)]) -> String {
    let mut h = Vec::new();
    h.extend_from_slice(board.as_bytes());
    for (name, data) in sources {
        h.push(0);
        h.extend_from_slice(name.as_bytes());
        h.push(0);
        h.extend_from_slice(data);
    }
    sha256(&h)[..12].to_string()
}

/// The values of a build.
pub fn build_config(sketch_id: &str, build: &str, p: Option<&Provision>) -> BuildConfig {
    BuildConfig {
        device_id: p.map(|p| p.device_id.clone()).unwrap_or_default(),
        host: p.and_then(|p| p.host.clone()).unwrap_or_default(),
        port: p.map(|p| p.port).unwrap_or(twinlet_proto::tlp::DEFAULT_TCP_PORT as i64),
        key_b64: p.map(|p| p.token.clone()).unwrap_or_default(),
        wifi_ssid: p.and_then(|p| p.wifi_ssid.clone()).unwrap_or_default(),
        wifi_pass: p.and_then(|p| p.wifi_pass.clone()).unwrap_or_default(),
        fw_name: sketch_id.to_string(),
        fw_version: "0.1.0".into(),
        fw_build: build.to_string(),
    }
}

/// BOARD_AMBIGUOUS with candidates.
pub fn ambiguous(port: &str, candidates: Vec<String>) -> ApiError {
    ApiError::new(ErrorCode::BoardAmbiguous)
        .with("port", port)
        .with("candidates", serde_json::Value::from(candidates))
}

/// Refuse a board that is not one exact board: nothing is built for a guessed target.
pub fn check_board(cat: &Catalog, board: Option<&str>, template_boards: &[String]) -> Result<String, ApiError> {
    match board {
        Some(b) if cat.is_exact(b) => Ok(b.to_string()),
        Some(b) => {
            let c = cat.family(b).map(|f| f.candidates.clone()).unwrap_or_default();
            Err(ambiguous("(no port chosen)", c))
        }
        None => {
            let mut c: Vec<String> = template_boards.iter().filter(|g| !g.contains('*')).cloned().collect();
            if c.is_empty() {
                c = [
                    "esp32:esp32:esp32s3",
                    "esp32:esp32:esp32c6",
                    "esp32:esp32:esp32c3",
                    "esp32:esp32:esp32",
                    "esp8266:esp8266:nodemcuv2",
                    "arduino:avr:uno",
                    "rp2040:rp2040:rpipico",
                ]
                .iter()
                .map(|s| s.to_string())
                .collect();
            }
            Err(ambiguous("(no port chosen)", c))
        }
    }
}

/// Compile `sketch_id` for `board`. A compiler error is a result with `ok: false` and diagnostics, not an Err.
#[allow(clippy::too_many_arguments)]
pub async fn compile(
    store: &Store,
    cli: &ArduinoCli,
    cat: &Catalog,
    cache_dir: &std::path::Path,
    sketch_id: &str,
    board: &str,
    provision: Option<&Provision>,
    job: Option<&Job>,
    cancel: &CancellationToken,
    extra_urls: &[String],
) -> Result<Built, ApiError> {
    let started = Instant::now();
    let sketch = store.get(sketch_id)?;
    if sketch.kind == SketchKind::Python {
        return Err(ApiError::invalid_params(format!(
            "{sketch_id} is a Python script: it is deployed over SSH (sketch_flash), not compiled"
        )));
    }
    let platform =
        Catalog::platform_of(board).ok_or_else(|| ApiError::invalid_params(format!("{board} is not a FQBN")))?;
    let installed = cli.installed_platforms().await?;
    if !installed.iter().any(|(id, _, _)| *id == platform) {
        let size = cat.platform(&platform).and_then(|p| p.download_mb).unwrap_or(300);
        return Err(ApiError::new(ErrorCode::CoreMissing)
            .with("platform", platform)
            .with("size_mb", size));
    }
    let sources = store.sources(sketch_id)?;
    let build = build_hash(board, &sources);
    let root = cache_dir.join("build").join(sketch_id);
    let src = root.join("src").join(sketch_id);
    let out = root.join("out");
    let _ = std::fs::remove_dir_all(root.join("src"));
    std::fs::create_dir_all(&src).map_err(|e| ApiError::internal(e.to_string()))?;
    std::fs::create_dir_all(&out).map_err(|e| ApiError::internal(e.to_string()))?;
    for (name, data) in &sources {
        std::fs::write(src.join(name), data).map_err(|e| ApiError::internal(e.to_string()))?;
    }
    let cfg = build_config(sketch_id, &build, provision);
    let header = src.join("twinlet_config.h");
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&header)
            .map_err(|e| ApiError::internal(e.to_string()))?;
        f.write_all(cfg.header().as_bytes())
            .map_err(|e| ApiError::internal(e.to_string()))?;
    }
    let scrub = Scrub::from_provision(provision);
    let mut args: Vec<String> = vec![
        "--fqbn".into(),
        board.into(),
        "--build-path".into(),
        out.display().to_string(),
        "--warnings".into(),
        "default".into(),
        "--no-color".into(),
        "--json".into(),
    ];
    if let Some(lib) = crate::embedded::arduino_library(cache_dir) {
        args.push("--library".into());
        args.push(lib.display().to_string());
    }
    if !extra_urls.is_empty() {
        args.push("--additional-urls".into());
        args.push(extra_urls.join(","));
    }
    args.push(src.display().to_string());
    if let Some(j) = job {
        j.phase("compiling", None);
    }
    let run = cli
        .run(Sub::Compile, &args, job, cancel, Duration::from_secs(900), &scrub)
        .await;
    // The header may hold secrets: it never outlives the build.
    let _ = std::fs::remove_file(&header);
    let o = run?;
    let v: serde_json::Value = serde_json::from_str(o.stdout.trim()).unwrap_or_default();
    let compiler_err = v["compiler_err"]
        .as_str()
        .map(|s| scrub.apply(s))
        .unwrap_or_else(|| o.stderr.clone());
    let compiler_out = v["compiler_out"].as_str().map(|s| scrub.apply(s)).unwrap_or_default();
    let error = v["error"].as_str().map(|s| scrub.apply(s)).unwrap_or_default();
    if error.contains("platform not installed") || error.contains("Platform '") && error.contains("not found") {
        let size = cat.platform(&platform).and_then(|p| p.download_mb).unwrap_or(300);
        return Err(ApiError::new(ErrorCode::CoreMissing)
            .with("platform", platform)
            .with("size_mb", size));
    }
    if error.contains("Invalid FQBN")
        || error.contains("board") && error.contains("not found") && !error.contains("Platform")
    {
        return Err(ApiError::invalid_params(format!(
            "arduino-cli does not know the board {board}: {}",
            crate::cli::last_line(&error)
        )));
    }
    let ok = v["success"].as_bool().unwrap_or(o.ok()) && o.ok();
    let mut diagnostics = crate::diagnose::parse(&compiler_err, &src.display().to_string());
    if !ok && diagnostics.is_empty() {
        let text = if error.is_empty() {
            crate::cli::last_line(&o.stderr)
        } else {
            error.clone()
        };
        diagnostics.push(twinlet_proto::model::Diagnostic {
            file: "(build)".into(),
            line: None,
            column: None,
            severity: twinlet_proto::model::DiagnosticSeverity::Error,
            explain: crate::diagnose::explain(&text),
            message: text.chars().take(500).collect(),
        });
    }
    let sizes = v["builder_result"]["executable_sections_size"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let text = sizes.iter().find(|s| s["name"] == "text");
    let size_bytes = text.and_then(|s| s["size"].as_i64());
    let max_bytes = text.and_then(|s| s["max_size"].as_i64()).filter(|m| *m > 0);
    let combined = format!(
        "{compiler_out}{compiler_err}{}",
        if error.is_empty() {
            String::new()
        } else {
            format!("\n{error}")
        }
    );
    let tail: Vec<&str> = combined
        .lines()
        .rev()
        .take(20)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let result = SketchCompileResult {
        ok,
        board: board.to_string(),
        build: Some(build.clone()),
        size_bytes,
        max_bytes,
        diagnostics,
        output_tail: Some(scrub.apply(&tail.join("\n"))),
        elapsed_s: Some((started.elapsed().as_secs_f64() * 10.0).round() / 10.0),
    };
    let _ = store.set_last_build(
        sketch_id,
        SketchLastBuild {
            ok,
            at: twinlet_serial::broker::now_ms(),
            board: Some(board.to_string()),
            build: Some(build),
            size_bytes,
        },
    );
    Ok(Built {
        result,
        out_dir: out,
        src_dir: src,
    })
}
