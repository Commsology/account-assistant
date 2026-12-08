import json, sys
print("PROGRESS minting a token", file=sys.stderr, flush=True)
print("some other stderr line", file=sys.stderr, flush=True)
print("PROGRESS verifying 1 candidates", file=sys.stderr, flush=True)
json.dump({"account_id": "acc1", "findings": [], "unchecked": []}, sys.stdout)
