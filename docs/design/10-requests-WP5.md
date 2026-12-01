# 10 · Requests from WP5 (agent surface) to other packages

Details and context: `crates/twinlet-cli/HANDOFF.md`.

## WP9 (integration, contracts, QA)

1. `contracts/mcp/tools.json`: add `"type": "object"` at the root of every `outputSchema` that is an `anyOf`
   (MCP requires an object schema; the server currently adds it when bundling).
2. `contracts/mcp/tools.json`: add `x-toolset` per tool (the server uses `03-mcp.md`'s noun lists and puts
   `studio_open` in `admin`).
3. Add a `template.read` control method (or template files in `template.list`) so `twinlet://templates/{id}` can
   serve "manifest plus file contents" as `resources.json` says; today it serves the manifest only.
4. Specify the `twinlet://contexts/{id}` shape (implemented as `{show, summary}`).
5. Consider a correlation id between long calls and `job.progress` (MCP progress is matched by job kind today).
6. Branding allow-list (`docs/qa/twinise-allowlist.txt`): allow `crates/twinlet-cli/src/brand.rs` (the CLI brand
   line, CR2 `utm_content=cli`) and the assertions about it in `crates/twinlet-cli/tests/cli.rs` and
   `crates/twinlet-cli/tests/mcp.rs` (the latter asserts the brand is absent from MCP output).
7. When regenerating Cargo.lock: `twinlet-cli` does not use `clap`, `thiserror` or `async-trait`.
8. Confirm with a real client (Claude Code) that error results whose `structuredContent` is `{error}` (not matching
   `outputSchema`) are accepted when `isError` is true.

## WP2 (daemon)

1. `twinlet wifi add` sends `wifi.set` from a `hello.client = "cli"` connection after prompting on the terminal;
   the daemon must accept `wifi.set` from the CLI (methods.json `human` class) and nothing else from it.
2. `twinlet studio --print-url` reads `paths.studio_session()` (`{port, token}`) and prints
   `http://127.0.0.1:<port>/?s=<token>`; keep that file shape. The CR1 browser/theme fallback itself is daemon-side.
3. `twinlet mcp` forwards `job.progress` of kinds `compile`, `flash`, `install_core`, `fetch_area`, `import` while
   the matching tool runs; please emit them for those calls.

## WP6 (device side)

The guide's "Writing firmware" section mirrors the library API of `02-protocols.md` (`begin`, `metric`, `command`,
`set`, `send`, `due`, `log`, `state`, `onState`, `firmware`; template ids `blink-report`, `pi-cpu-temp`). If the
library diverges, tell WP9 so `AGENTS.md` is updated. The two library READMEs are embedded at build time when they
exist.

## WP7 (shell plugin)

The panel can show the MCP add line `claude mcp add twinlet -- twinlet mcp` (also printed by `twinlet mcp --help`).
