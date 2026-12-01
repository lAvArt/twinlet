# WP5 hand-off: agent surface (`crates/twinlet-cli`, `AGENTS.md`, `skill/`)

## What was built

- **`twinlet mcp`** (`src/mcp.rs`, on `rmcp` 3.12): stdio MCP server, a thin client of the control API.
  - All 76 tools of `contracts/mcp/tools.json`, `$ref`s inlined (`src/catalog.rs`; the recursive `Signal` goes to a
    local `$defs`), annotations as catalogued, toolsets via `--tools core,serial,...` (default all).
  - Arguments are validated against the bundled input schema before forwarding (so `sketch_flash` `target` /
    `provision` never reach the daemon: JSON-RPC -32602 with an `INVALID_PARAMS` error object in `data`).
  - Results: `structuredContent` = control result unchanged + a ≤40-line text rendering (`src/render.rs`) where
    device text (names, labels, units, uid, firmware strings, USB product strings, received serial lines, device
    log lines) is prefixed `[device text] ` and control characters are flattened. `map_snapshot` adds the PNG as
    image content.
  - Errors: `isError: true`, `structuredContent {error}`, text `<title>: <message> Next: <hint>`.
  - `approval_required` passes through. In `agent` mode, if the client offers form elicitation, the server asks
    through it and makes the confirming call itself (decline → `APPROVAL_DENIED`); otherwise pass-through.
  - MCP progress from `job.progress` (subscribes `jobs` once per connection) when the call has a progress token.
  - Resources (13, from `resources.json`) incl. subscriptions (legacy `resources/subscribe`, updates from
    `device.changed`/`telemetry.sample`/`log.entry`/`context.changed`/`event.new`, ≤1/s per URI, survives a daemon
    restart), completion of `device_id`/`context_id`/`sketch_id`/`template_id`, the 5 prompts, server instructions.
  - The daemon connection is lazy (`initialize` needs no daemon) and reopens after a restart (`src/conn.rs`).
- **CLI** (`src/cli.rs`): `twinlet <noun> <verb>` generated at run time from `methods.json` (flags `--param-name`,
  positionals fill required params, `--params JSON|-`, `--json`, per-noun/verb `--help`); `--version`, `doctor`
  (local checks incl. CR1 Omarchy/plain-Linux and browser checks, then `system.doctor`, the USB-access undo
  command when the rule file exists, brand line last), `studio` (`--print-url` reads the session file; prints the
  address when nothing can be opened), `guide [topic]`, `mcp --help`, `wifi add|remove` (password typed on
  `/dev/tty` with echo off via `stty`; refused without a terminal), `skill install [--dir] [--force] [--print]`,
  streaming `events subscribe --topics ... [--count N]`. `approval decide` and `wifi set` are refused.
  Approval: desktop mode waits for the decision; agent mode asks on the terminal; `--json` or no terminal → exit 3.
  Exit codes 0 ok, 1 failed, 2 usage, 3 approval still needed.
- **Brand line** (`src/brand.rs`, CR2): `Powered by Twinise · <urls.twinise_cta>&utm_content=cli` on `--version`
  and `doctor` text only (never MCP output, never `--json`). Uses `twinise_cta_surfaces.cli` if WP9 adds it.
- **`AGENTS.md`** complete per `03-mcp.md` § guide outline; **`skill/twinlet/SKILL.md`**.

## Commands that pass

```
export CARGO_TARGET_DIR=$HOME/.cache/twinlet/build-wp5
TWINLET_HOME=$(mktemp -d) TWINLET_NO_NETWORK=1 cargo test --offline -p twinlet-cli   # 13 unit + 14 MCP + 9 CLI
cargo clippy --offline -p twinlet-cli --tests                                          # no warnings
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' | target/release/twinlet mcp
target/release/twinlet mock-control & target/release/twinlet serial ports --json     # same TWINLET_HOME
```

The MCP conformance test calls every one of the 76 tools against WP1's mock-control and checks the control request,
the output schema and the text; another replays every contract example.

## Contract issues (proposed changes for WP9)

1. `tools.json` output schemas that are `anyOf [result, ApprovalRequired]` lack a root `"type": "object"`, which MCP
   requires (TypeScript-SDK clients reject the whole list). The server adds it; propose adding it in the contract.
2. Toolsets are only in prose and `studio_open` is in none; it is put in `admin`. Propose `x-toolset` per tool.
3. `twinlet://templates/{id}` promises "manifest plus file contents", but no control method returns template files;
   the resource returns `{template: <manifest>}`. Propose a `template.read` method (or `files` in `template.list`).
4. `twinlet://contexts/{id}` shape is unspecified; it returns `{show: <context.show>, summary: <context.summary>}`.
5. `job.progress` carries no request correlation, so progress is forwarded by job kind for the duration of the call.
6. Error results carry `structuredContent {error}` that does not match the tool's `outputSchema` (as contracted);
   WP9 should confirm the target clients accept that when `isError` is true.

## Deviations / decisions

- Protocol revisions are capped at 2025-11-25 (2026-07-28 changes envelopes, forbids server-to-client requests and
  replaces `resources/subscribe`); newer clients negotiate down.
- Schema violations are JSON-RPC -32602 as `03-mcp.md` says (not `isError` results).
- No new dependency and no Cargo.lock change: base64 and the no-echo prompt are hand-written. The WP1-declared
  `clap`, `thiserror`, `async-trait` are unused; drop them when the lock is regenerated.
- `build.rs` embeds `firmware/arduino/Twinlet/README.md` and `firmware/python/README.md` when present (WP6), else a
  placeholder; `docs/design/02-protocols.md` is embedded as `twinlet://protocol`.

## Not verified

- No real daemon yet: everything ran against mock-control. Elicitation and progress were tested with a scripted
  client, not with Claude Code or another real MCP client.
- `wifi add` with a real terminal (only the no-terminal refusal is tested); `studio` opening a real browser.
