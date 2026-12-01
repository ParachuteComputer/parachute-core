# print a snapshot compactly: python3 tools/vault.py <snap.json> [bodychars]
import json,sys
d=json.load(open(sys.argv[1])); n=int(sys.argv[2]) if len(sys.argv)>2 else 90
for t in d["types"]:
    if t["name"] in("capture","guide"): continue
    print("TYPE" if t.get("kind")=="type" else "TAG ", t["name"], "x%d"%t.get("count",0), {k:(v.get("type")+("="+"|".join(map(str,v["enum"])) if v.get("enum") else "")) for k,v in (t.get("fields") or {}).items()}, "<"+",".join(t.get("parent_names") or [])+">" if t.get("parent_names") else "")
for r in sorted(d["records"], key=lambda r: r.get("path") or ""):
    if "guide" in (r.get("tags") or []): continue
    print(" ", r.get("path"), r.get("types"), [t for t in (r.get("tags") or []) if t not in (r.get("types") or [])], json.dumps(r.get("fields"),ensure_ascii=False)[:260], "|", repr((r.get("body") or "")[:n]), "links:%d"%len(r.get("links") or []))
print("DOCTOR", [f["type"]+":"+f["subject"] for f in d["doctor"].get("findings",[]) if f["type"]!="history_storage"]); print("DESC", (d.get("description") or "")[:200])
