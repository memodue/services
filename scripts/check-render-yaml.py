#!/usr/bin/env python3
"""Guard rails for render.yaml beyond the JSON schema.

Fails when a deploy-critical setting changes by accident. If a change is
intended (for example turning Slack on), update the expectations here in the
same pull request so the change is deliberate and reviewed.
"""
import re
import sys

import yaml

with open("render.yaml", encoding="utf-8") as fh:
    doc = yaml.safe_load(fh)

errors = []
services = doc.get("services") or []
if len(services) != 1:
    errors.append(f"expected exactly one service, found {len(services)}")
svc = services[0] if services else {}


def expect(name, actual, wanted):
    if actual != wanted:
        errors.append(f"{name}: expected {wanted!r}, found {actual!r}")


expect("service name", svc.get("name"), "memodue-services")
expect("service type", svc.get("type"), "web")
expect("branch", svc.get("branch"), "live")
expect("autoDeployTrigger", svc.get("autoDeployTrigger"), "commit")
expect("healthCheckPath", svc.get("healthCheckPath"), "/healthz")
expect("startCommand", svc.get("startCommand"), "node packages/server/src/server.mjs")
expect("disk mountPath", (svc.get("disk") or {}).get("mountPath"), "/var/data")
if "previews" in svc:
    errors.append("pull request previews must stay off (remove 'previews')")

env = {e.get("key"): e for e in svc.get("envVars") or []}
expect("NODE_VERSION", str(env.get("NODE_VERSION", {}).get("value")), "22")
expect("MEMODUE_NETWORK", env.get("MEMODUE_NETWORK", {}).get("value"), "devnet")
expect("SLACK_ENABLED", env.get("SLACK_ENABLED", {}).get("value"), "false")
expect("AUTO_REVEAL", env.get("AUTO_REVEAL", {}).get("value"), "false")

# No secret material in the file: secret-looking keys may only hold file paths.
secretish = re.compile(r"(TOKEN|SECRET|PASSWORD|KEYPAIR|PRIVATE|API_KEY)", re.I)
for key, e in env.items():
    value = e.get("value")
    if secretish.search(key or "") and value is not None and not str(value).startswith("/etc/secrets/"):
        errors.append(f"{key}: a secret-like variable must hold only an /etc/secrets/ path, never a value")

if errors:
    print("render.yaml guard failed:")
    for e in errors:
        print(f"  - {e}")
    sys.exit(1)
print("render.yaml guard passed")
