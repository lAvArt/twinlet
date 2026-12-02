// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The agent guide: `AGENTS.md` at the repository root, compiled into the binary. Everything above the
//! marker line is served (`twinlet://guide`, the `guide` tool, `twinlet guide`); what follows the marker
//! is for people working on Twinlet itself.

/// The whole file.
pub const AGENTS_MD: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../AGENTS.md"));
/// The marker that ends the served part.
pub const MARKER: &str = "<!-- twinlet:guide-end";

/// The `guide` tool's topics (`tools.json` `guide.inputSchema.topic.enum`).
pub const TOPICS: &[&str] = &[
    "all",
    "concepts",
    "first-device",
    "real-hardware",
    "contexts",
    "safety",
    "troubleshooting",
];

/// The served part of the guide.
pub fn served() -> &'static str {
    match AGENTS_MD.find(MARKER) {
        Some(i) => AGENTS_MD[..i].trim_end(),
        None => AGENTS_MD.trim_end(),
    }
}

/// Headings (prefix match, without the `#`s) that make up each topic.
fn headings(topic: &str) -> &'static [&'static str] {
    match topic {
        "concepts" => &["What Twinlet is", "Limits"],
        "first-device" => &[
            "Golden rules",
            "Recipe: first simulated device",
            "Recipe: place on the map",
        ],
        "real-hardware" => &[
            "Golden rules",
            "Recipe: a board on USB",
            "Recipe: flash the starter sketch",
            "Recipe: write and iterate on a sketch",
            "Recipe: Wi-Fi",
            "Approval",
            "Writing firmware",
        ],
        "contexts" => &[
            "Recipe: place on the map",
            "Recipe: the Newcastle city demo",
            "Recipe: build a context and a rule",
            "Recipe: test a rule",
        ],
        "safety" => &["Golden rules", "Approval"],
        "troubleshooting" => &["Troubleshooting", "Limits"],
        _ => &[],
    }
}

/// The guide for one topic. Unknown topics and `all` give the whole served guide.
pub fn topic(topic: &str) -> String {
    let wanted = headings(topic);
    if wanted.is_empty() {
        return served().to_string();
    }
    // Split into sections at every `## ` and `### ` heading; keep the ones whose title matches.
    let mut sections: Vec<(String, String)> = Vec::new();
    for line in served().lines() {
        let title = line.strip_prefix("### ").or_else(|| line.strip_prefix("## "));
        match title {
            Some(t) => sections.push((t.trim().to_string(), format!("{line}\n"))),
            None => {
                if let Some(last) = sections.last_mut() {
                    last.1.push_str(line);
                    last.1.push('\n');
                }
            }
        }
    }
    let mut out = format!("# Twinlet guide: {topic}\n\n");
    for w in wanted {
        for (title, body) in &sections {
            if title.starts_with(w) {
                out.push_str(body.trim_end());
                out.push_str("\n\n");
            }
        }
    }
    out.push_str("The full guide: call `guide` with topic `all`, or read the resource `twinlet://guide`.\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn served_part_stops_at_the_marker() {
        assert!(!served().contains("Working on Twinlet itself"));
        assert!(AGENTS_MD.contains("Working on Twinlet itself"));
        assert!(!served().contains("Skeleton"), "the guide is complete");
    }

    #[test]
    fn every_topic_has_content() {
        for t in TOPICS {
            let text = topic(t);
            assert!(text.len() > 400, "topic {t} is too short:\n{text}");
            for h in headings(t) {
                assert!(text.contains(h), "topic {t} lacks section {h}");
            }
        }
    }
}
