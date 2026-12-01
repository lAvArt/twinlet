# Copyright (c) 2026 Twinise and LAS Leicester Ltd
# SPDX-License-Identifier: MIT
"""Validate every line a device wrote (JSON Lines files) against contracts/protocol/tlp.schema.json."""
import json
import sys

contracts, files = sys.argv[1], sys.argv[2:]
try:
    import jsonschema
    from referencing import Registry, Resource
except ImportError:
    jsonschema = None

tlp = json.load(open(contracts + "/protocol/tlp.schema.json"))
defs = json.load(open(contracts + "/data-model/defs.schema.json"))
validator = None
if jsonschema:
    reg = Registry().with_resources([(s["$id"], Resource.from_contents(s)) for s in (tlp, defs)])
    validator = jsonschema.Draft202012Validator(tlp, registry=reg)

n = 0
for path in files:
    for i, line in enumerate(open(path), 1):
        msg = json.loads(line)
        if validator:
            errors = list(validator.iter_errors(msg))
            if errors:
                print("FAIL %s:%d: %s\n  %s" % (path, i, errors[0].message, line.strip()))
                sys.exit(1)
        elif not isinstance(msg.get("t"), str):
            print("FAIL %s:%d: no t" % (path, i))
            sys.exit(1)
        n += 1
print("ok: %d device lines %s" % (n, "valid against tlp.schema.json" if validator else "parsed (jsonschema not available: schema not checked)"))
