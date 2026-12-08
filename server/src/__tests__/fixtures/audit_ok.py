import json, sys
print("PROGRESS reading global search", file=sys.stderr, flush=True)
print("some other stderr line", file=sys.stderr, flush=True)
print("PROGRESS mapping relationships", file=sys.stderr, flush=True)
json.dump({"account_id": "acc1", "generated_at": "2026-10-29T00:00:00Z", "inventory": [],
           "relationships": [], "dangling": [], "unchecked": []}, sys.stdout)
