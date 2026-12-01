// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Compiler and uploader output in plain language (`05-ux.md` § Error copy): gcc diagnostics become
//! [`Diagnostic`]s with an `explain` sentence when the message is a known one, and uploader failures become the
//! contract error that says what to do (`PORT_PERMISSION`, `PORT_BUSY`, `PORT_NOT_FOUND`, `FLASH_FAILED`).

use std::sync::OnceLock;

use regex::Regex;
use twinlet_proto::model::{Diagnostic, DiagnosticSeverity};
use twinlet_proto::{ApiError, ErrorCode};

struct Rule {
    re: Regex,
    explain: &'static str,
}

/// Known compiler messages and their explanations. `{1}` is replaced by the first capture.
const TABLE: &[(&str, &str)] = &[
    (
        r"expected ';' before",
        "A `;` is missing at the end of the statement just before this point (often on the line above).",
    ),
    (
        r"expected ';' at end of",
        "A `;` is missing at the end of this declaration.",
    ),
    (
        r"expected '\}' at end of input",
        "A `}` is missing: a `{` opened earlier is never closed.",
    ),
    (r"expected '\)' before", "A `)` is missing: a `(` is never closed."),
    (
        r"expected primary-expression before",
        "Something is missing or extra just before this point: a value, an operator or a bracket.",
    ),
    (
        r"'([A-Za-z_]\w*)' was not declared in this scope",
        "`{1}` is used but not declared here. Check the spelling (upper and lower case matter), declare it before use, or add the `#include` that provides it.",
    ),
    (
        r"([\w./-]+\.h(?:pp)?): No such file or directory",
        "The file `{1}` was not found: the library that provides it is not installed, or the name is misspelled.",
    ),
    (
        r"'([A-Za-z_]\w*)' does not name a type",
        "`{1}` is not a known type here: a missing `#include`, a misspelled type name, or a statement outside a function.",
    ),
    (
        r"redefinition of",
        "Something is defined twice. Remove or rename one of the two.",
    ),
    (
        r"too few arguments to function",
        "This function is called with fewer arguments than it needs.",
    ),
    (
        r"too many arguments to function",
        "This function is called with more arguments than it takes.",
    ),
    (
        r"no matching function for call to",
        "No version of this function accepts these arguments: check their number and types.",
    ),
    (
        r"invalid conversion from",
        "A value of one type is used where another type is needed (for example a number where text is expected).",
    ),
    (
        r"stray '\\\d+' in program",
        "The line contains an invisible or non-ASCII character, often pasted from a web page or a word processor. Retype it.",
    ),
    (
        r"lvalue required",
        "The left side of `=` cannot be assigned to. Did you mean `==`?",
    ),
    (
        r"has no member named|does not have a member named",
        "This object has no member with that name: check the spelling.",
    ),
    (
        r"undefined reference to",
        "The code calls something that is declared but never defined: a library is missing, or a function name is misspelled.",
    ),
    (
        r"control reaches end of non-void function",
        "This function promises to return a value but can end without `return`.",
    ),
    (
        r"suggest parentheses around assignment",
        "`=` assigns and `==` compares. In a condition you almost always want `==`.",
    ),
    (
        r"unused variable",
        "A variable is declared but never used. Harmless; remove it to tidy up.",
    ),
    (
        r"(text section exceeds available space|region .* overflowed|Sketch too big)",
        "The program is too big for this board's memory. Remove features or use a board with more flash.",
    ),
];

fn rules() -> &'static [Rule] {
    static R: OnceLock<Vec<Rule>> = OnceLock::new();
    R.get_or_init(|| {
        TABLE
            .iter()
            .map(|(p, e)| Rule {
                re: Regex::new(p).expect("valid pattern"),
                explain: e,
            })
            .collect()
    })
}

/// The plain explanation of a compiler message, when Twinlet knows it.
pub fn explain(message: &str) -> Option<String> {
    rules().iter().find_map(|r| {
        r.re.captures(message).map(|c| {
            let first = c.get(1).map(|m| m.as_str()).unwrap_or("");
            r.explain.replace("{1}", first)
        })
    })
}

fn line_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^(?P<file>[^:\n]+?):(?P<line>\d+):(?:(?P<col>\d+):)?\s*(?P<sev>fatal error|error|warning):\s*(?P<msg>.+)$")
            .expect("valid pattern")
    })
}

/// Parse gcc-style output. Paths under `src_dir` (the build copy of the sketch) become sketch-relative, so the
/// file names match what `sketch_read` shows.
pub fn parse(output: &str, src_dir: &str) -> Vec<Diagnostic> {
    let mut out: Vec<Diagnostic> = Vec::new();
    let prefix = format!("{}/", src_dir.trim_end_matches('/'));
    for raw in output.lines() {
        let line = raw.trim_end();
        if let Some(c) = line_re().captures(line) {
            let file = c["file"].trim();
            let file = file.strip_prefix(&prefix).unwrap_or(file).to_string();
            let msg = c["msg"].trim().to_string();
            let severity = if &c["sev"] == "warning" {
                DiagnosticSeverity::Warning
            } else {
                DiagnosticSeverity::Error
            };
            let d = Diagnostic {
                file,
                line: c["line"].parse().ok(),
                column: c.name("col").and_then(|m| m.as_str().parse().ok()),
                severity,
                explain: explain(&msg),
                message: msg,
            };
            if !out
                .iter()
                .any(|o| o.file == d.file && o.line == d.line && o.message == d.message)
            {
                out.push(d);
            }
        } else if line.contains("undefined reference to")
            || line.contains("Sketch too big")
            || line.contains("overflowed by")
        {
            out.push(Diagnostic {
                file: "(link)".into(),
                line: None,
                column: None,
                severity: DiagnosticSeverity::Error,
                explain: explain(line),
                message: line.trim().chars().take(300).collect(),
            });
        }
    }
    out
}

/// COMPILE_FAILED with the first error.
pub fn compile_failed(diags: &[Diagnostic], fallback: &str) -> ApiError {
    let errors: Vec<&Diagnostic> = diags
        .iter()
        .filter(|d| d.severity == DiagnosticSeverity::Error)
        .collect();
    let (file, line, first) = match errors.first() {
        Some(d) => (
            d.file.clone(),
            d.line.map(|l| l.to_string()).unwrap_or_else(|| "?".into()),
            d.explain.clone().unwrap_or_else(|| d.message.clone()),
        ),
        None => ("(build)".to_string(), "?".to_string(), fallback.to_string()),
    };
    ApiError::new(ErrorCode::CompileFailed)
        .with("count", errors.len().max(1) as i64)
        .with("file", file)
        .with("line", line)
        .with("first_error", first)
        .with("diagnostics", serde_json::to_value(diags).unwrap_or_default())
}

/// Map an upload failure to what the user can do about it.
pub fn upload_error(output: &str, port: &str) -> ApiError {
    let o = output;
    let has = |s: &str| o.contains(s);
    if has("Permission denied") || has("permission denied") {
        return ApiError::new(ErrorCode::PortPermission).with("port", port);
    }
    if has("Resource busy") || has("resource busy") || has("port is busy") || has("Port is busy") {
        return ApiError::new(ErrorCode::PortBusy)
            .with("port", port)
            .with("holder", "another program");
    }
    let detail = if has("Failed to connect to") || has("No serial data received") || has("Wrong boot mode detected") {
        "The board did not answer the uploader. Hold its BOOT button while the upload starts, then try again."
    } else if has("stk500_recv") || has("stk500_getsync") || has("programmer is not responding") {
        "The board did not answer. Check that the right board type is chosen and that nothing else uses the port."
    } else if has("Packet content transfer stopped")
        || has("serial exception")
        || has("device reports readiness to read but returned no data")
    {
        "The connection dropped during the upload. Try another cable or USB port."
    } else if has("No device found on") || has("Couldn't find a Board") || has("No drive to deploy") {
        "No board answered on that port. Press its reset button (or hold BOOTSEL on a Pico while plugging it in) and try again."
    } else if (has("No such file or directory") || has("could not open port") || has("does not exist")) && has(port) {
        return ApiError::new(ErrorCode::PortNotFound).with("port", port);
    } else {
        ""
    };
    let detail = if detail.is_empty() {
        let last = crate::cli::last_line(o);
        if last.is_empty() {
            "The uploader stopped with an error.".to_string()
        } else {
            format!("The uploader said: {last}")
        }
    } else {
        detail.to_string()
    };
    ApiError::new(ErrorCode::FlashFailed).with("detail", detail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_gcc_output_is_explained() {
        let src = "/c/build/x/src/errsk";
        let out = "/c/build/x/src/errsk/errsk.ino: In function 'void setup()':\n/c/build/x/src/errsk/errsk.ino:3:23: error: expected ';' before 'undeclared_thing'\n    3 |   Serial.begin(115200)\n/c/build/x/src/errsk/errsk.ino:4:3: error: 'undeclared_thing' was not declared in this scope\n/c/build/x/src/errsk/errsk.ino:1:10: fatal error: DHT.h: No such file or directory\n";
        let d = parse(out, src);
        assert_eq!(d.len(), 3);
        assert_eq!(d[0].file, "errsk.ino");
        assert_eq!((d[0].line, d[0].column), (Some(3), Some(23)));
        assert!(d[0].explain.as_deref().unwrap().contains("`;` is missing"));
        assert!(d[1].explain.as_deref().unwrap().contains("`undeclared_thing`"));
        assert!(d[2].explain.as_deref().unwrap().contains("`DHT.h`"));
        let e = compile_failed(&d, "x");
        assert_eq!(e.code, ErrorCode::CompileFailed);
        assert!(e.message().starts_with("3 problem(s). First: errsk.ino:3:"));
    }

    #[test]
    fn upload_errors_map_to_actions() {
        assert_eq!(
            upload_error(
                "A fatal error occurred: Failed to connect to ESP32: No serial data received.",
                "/dev/ttyACM0"
            )
            .code,
            ErrorCode::FlashFailed
        );
        assert_eq!(
            upload_error(
                "could not open port /dev/ttyACM0: [Errno 13] Permission denied",
                "/dev/ttyACM0"
            )
            .code,
            ErrorCode::PortPermission
        );
        assert_eq!(
            upload_error("[Errno 16] Device or resource busy: '/dev/ttyACM0'", "/dev/ttyACM0").code,
            ErrorCode::PortBusy
        );
        assert_eq!(
            upload_error(
                "could not open port /dev/ttyACM9: [Errno 2] No such file or directory",
                "/dev/ttyACM9"
            )
            .code,
            ErrorCode::PortNotFound
        );
        let e = upload_error("avrdude: stk500_recv(): programmer is not responding", "/dev/ttyUSB0");
        assert!(e.message().contains("right board type"));
    }
}
