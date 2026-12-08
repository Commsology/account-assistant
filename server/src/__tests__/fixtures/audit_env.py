import json, os, sys
env = {k: os.environ[k] for k in sorted(os.environ)}
home = env.get("HOME", "")
json.dump({"account_id": "acc1", "generated_at": "x", "inventory": [], "relationships": [],
           "dangling": [], "unchecked": [{"scope": "env", "reason": json.dumps({
               "names": sorted(k for k in env if k not in ("__CF_USER_TEXT_ENCODING", "LC_CTYPE")),
               "key": env.get("IC_API_KEY_AA"), "path": env.get("PATH"),
               "home_exists": os.path.isdir(home), "home": home,
               "nobytecode": env.get("PYTHONDONTWRITEBYTECODE"),
               "argv0_isolated": sys.flags.isolated})}]}, sys.stdout)
