import os, sys
for i in range(40):
    print("noise line %d" % i, file=sys.stderr)
print("Traceback: boom with key " + os.environ["IC_API_KEY_AA"], file=sys.stderr)
sys.exit(3)
