import json, sys, glob, os
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
R = sys.argv[1]; BASE="https://twinlet.invalid/contracts/"
L = lambda p: json.load(open(os.path.join(R,p)))
defs = L("data-model/defs.schema.json"); tlp = L("protocol/tlp.schema.json")
reg = Registry().with_resources([(defs["$id"], Resource.from_contents(defs)), (tlp["$id"], Resource.from_contents(tlp))])
def V(schema): 
    Draft202012Validator.check_schema(schema); return Draft202012Validator(schema, registry=reg)
D = lambda n: V({"$ref": BASE+"data-model/defs.schema.json#/$defs/"+n})
n=0
for d in defs["$defs"]: D(d); n+=1
# protocol examples
tv = V(tlp)
for f in ["session-basic","session-pairing"]:
    for line in open(os.path.join(R,"protocol/examples",f+".jsonl")):
        m=json.loads(line)["msg"]; errs=list(tv.iter_errors(m)); assert not errs, (m, errs[0].message)
for line in open(os.path.join(R,"protocol/examples/invalid.jsonl")):
    x=json.loads(line); assert list(tv.iter_errors(x["msg"])), ("should be invalid", x)
# data examples
for name,defn in [("device","Device"),("sim-climate","SimSpec"),("context","Context"),("rule","Rule"),("workspace-demo","Workspace")]:
    errs=list(D(defn).iter_errors(L(f"examples/{name}.json"))); assert not errs, (name, errs[0].message, list(errs[0].path))
# methods + tools schemas compile; examples validate
meth = {m["method"]:m for m in L("control-api/methods.json")["methods"]}
for m in meth.values(): V(m["params"]); V(m["result"])
for nn in L("control-api/methods.json")["notifications"]: V(nn["params"])
tools = L("mcp/tools.json")["tools"]
for t in tools: V(t["inputSchema"]); V(t["outputSchema"]); assert len(t["description"])>20, t["name"]
names=[t["name"] for t in tools]; assert len(names)==len(set(names))
for c in L("examples/control-calls.json")["calls"]:
    if "request" not in c:
        nn=[x for x in L("control-api/methods.json")["notifications"] if x["method"]==c["notification"]["method"]][0]
        e=list(V(nn["params"]).iter_errors(c["notification"]["params"])); assert not e, e[0].message; continue
    mn=c["request"]["method"]
    if mn=="hello": continue
    m=meth[mn]; e=list(V(m["params"]).iter_errors(c["request"]["params"])); assert not e,(mn,e[0].message)
    if "result" in c["response"]:
        e=list(V(m["result"]).iter_errors(c["response"]["result"])); assert not e,(mn,e[0].message,list(e[0].path))
v = L("viewer/bridge.json")
vreg = reg.with_resource(v["$id"], Resource.from_contents(v))
for k,c in v["calls"].items():
    for part in ("payload","result"):
        if c[part]: Draft202012Validator.check_schema(c[part])
for k,e in v["events"].items(): Draft202012Validator.check_schema(e)
Draft202012Validator.check_schema(L("viewer/layers.schema.json"))
print("OK defs",n,"methods",len(meth),"tools",len(tools), "by safety", {s:sum(1 for t in tools if t["x-safety"]==s) for s in set(t["x-safety"] for t in tools)})
