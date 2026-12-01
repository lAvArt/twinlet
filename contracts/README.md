# Contracts

Machine-readable interfaces. **These files win over prose in `docs/design/`.** Implementers read them; only the
integration package may change them (see `docs/design/07-work-packages.md`, rule 3).

| File | What it fixes |
| --- | --- |
| `project.json` | Names, plugin id and manifest facts, runtime fetch rules, studio server rules, serial chip table and the exact udev rule and privileged command, ports, paths, environment variables, URLs |
| `errors.json` | Stable error codes with plain-language message and hint templates |
| `protocol/tlp.schema.json` | Every device↔host message (TLP v1) |
| `protocol/examples/` | Two full sessions, invalid messages that must be rejected, the HMAC test vector |
| `data-model/defs.schema.json` | Device, UsbId, SerialPort, SerialLine, Bridge, Context, Rule, Event, Area, ModelAsset, SimSpec, Sketch, Template, Theme, Config, Workspace, … |
| `control-api/methods.json` | Every control-API method: owner, safety class, params and result schemas; notifications |
| `mcp/tools.json`, `resources.json`, `prompts.json` | The MCP surface (tools map one-to-one onto control methods) |
| `viewer/bridge.json` | The map view's JavaScript interface inside the studio |
| `viewer/layers.schema.json` | Area layer GeoJSON, the building-height rule, the Overpass query |
| `examples/` | Valid instances and control-API request/response pairs (replayed by `twinlet mock-control`) |
| `validate.py` | Checks all of the above against each other |

```
uv run --with jsonschema python contracts/validate.py contracts     # prints "OK ..." or the first mismatch
```

Conventions: JSON Schema draft 2020-12; `$id`s under `https://twinlet.invalid/contracts/` are identifiers only and
are never fetched; ids are lowercase slugs; times are Unix milliseconds; coordinates are WGS84 with GeoJSON
`[lon, lat]` order in geometries and named `lat`/`lon` fields elsewhere; heights are metres above local ground.
Receivers of protocol messages ignore unknown fields; control-API objects are closed (`additionalProperties: false`).
`contracts_version` is 1 and stays 1 until the first release.
