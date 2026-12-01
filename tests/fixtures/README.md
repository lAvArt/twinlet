# Shared test fixtures (owner: work package 1)

Read-only inputs that more than one package's tests use. Packages keep fixtures that only they need in
their own crate (`crates/<name>/tests/fixtures/`) or directory.

| Path | What | Used by |
| --- | --- | --- |
| `omarchy/colors-standard.toml` | An Omarchy `colors.toml` with conventional colour names | theme derivation (WP2), studio theming (WP8) |
| `omarchy/colors-amber-green.toml` | The target machine's theme, where `green` is amber and `yellow` is dark red | the "`green` is amber" case of WP2's acceptance |

Contract examples are not copied here: read them from `contracts/` (or, in Rust, from
`twinlet_proto::contracts`, which embeds them).

## Developing against the control API without the daemon

`twinlet mock-control` (in `crates/twinlet-proto`) stands in for the daemon:

```
cargo build --release -p twinlet
export TWINLET_HOME=$(mktemp -d) TWINLET_NO_NETWORK=1
target/release/twinlet mock-control --ws 127.0.0.1:0 &
# prints {"ready":true,"socket":"$TWINLET_HOME/run/control.sock","ws":"ws://127.0.0.1:<port>/rpc"}
```

Without `--socket` it listens on the control socket of `TWINLET_HOME`, so a client started with the same
`TWINLET_HOME` (the CLI, `twinlet mcp`, a test using `ControlClient::connect`) finds it with no extra
configuration. `hello` must be the first request on every connection. Requests that match
`contracts/examples/control-calls.json` get that example's response; every other method gets a canned,
schema-valid result; `events.subscribe` pushes one notification per type of each subscribed topic.
