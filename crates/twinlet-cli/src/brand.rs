// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The one brand line of the command line: the last line of `twinlet --version` and `twinlet doctor`
//! (`docs/design/06-branding-marketing.md` § Where "Powered by Twinise" appears). The link is the approved
//! UTM-tagged address from `contracts/project.json` plus the fixed `utm_content=cli` of change request
//! CR2. Nothing about the user, machine or version is ever added to it. MCP output never carries it.

use serde_json::Value;
use twinlet_proto::contracts;

/// The `utm_content` value of this surface (CR2 table: "`twinlet --version` / `doctor` text").
pub const SURFACE: &str = "cli";

/// The link shown on the brand line.
pub fn link() -> String {
    let project = contracts::project();
    // If the integrator adds `twinise_cta_surfaces` to project.json (CR2), its `cli` entry wins: either a
    // full URL or the `utm_content` value for this surface.
    if let Some(entry) = project
        .get("twinise_cta_surfaces")
        .and_then(|s| s.get(SURFACE))
        .and_then(Value::as_str)
    {
        if entry.starts_with("https://") {
            return entry.to_string();
        }
        return with_content(entry);
    }
    with_content(SURFACE)
}

fn with_content(content: &str) -> String {
    // project.json is compiled in and the contract check guarantees this URL, so there is no fallback copy.
    let base = contracts::project()["urls"]["twinise_cta"]
        .as_str()
        .expect("contracts/project.json urls.twinise_cta");
    let sep = if base.contains('?') { '&' } else { '?' };
    format!("{base}{sep}utm_content={content}")
}

/// `Powered by Twinise · <link>`.
pub fn line() -> String {
    format!("Powered by Twinise · {}", link())
}

#[cfg(test)]
mod tests {
    #[test]
    fn cli_link_carries_the_approved_tags() {
        assert_eq!(
            super::link(),
            "https://twinise.com/?utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by&utm_content=cli"
        );
        assert!(super::line().starts_with("Powered by Twinise · https://twinise.com/"));
    }
}
