import sys
print("could not mint an IAM token: HTTPError", file=sys.stderr)
sys.exit(2)
