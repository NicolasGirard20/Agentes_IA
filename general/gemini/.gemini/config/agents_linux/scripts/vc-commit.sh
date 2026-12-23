#!/usr/bin/env bash
# vc-commit.sh - Deterministic commit/push executor (replaces the `version-control` agent on Linux/macOS).
# Usage: bash vc-commit.sh --manifest <path.json> [--repo <dir>] [--no-push]
# Exit codes: 0 OK | 2 BLOCKED | 5 ERROR
# Output: {"status":"OK|BLOCKED|ERROR","commits":[{"hash":"...","msg":"..."}],"pushed":bool,"notes":"..."}

set -u

MANIFEST=""
REPO="$(pwd)"
NO_PUSH=0

while [ $# -gt 0 ]; do
  case "$1" in
    --manifest) MANIFEST="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --no-push) NO_PUSH=1; shift ;;
    *) echo "{\"status\":\"BLOCKED\",\"commits\":[],\"pushed\":false,\"notes\":\"Unknown argument: $1\"}"; exit 2 ;;
  esac
done

PY_BIN=""
if command -v python3 >/dev/null 2>&1; then PY_BIN="python3"
elif command -v python >/dev/null 2>&1; then PY_BIN="python"
else
  echo '{"status":"BLOCKED","commits":[],"pushed":false,"notes":"python3/python is required to parse JSON manifest."}'
  exit 2
fi

"$PY_BIN" - "$MANIFEST" "$REPO" "$NO_PUSH" <<'PYEOF'
import json, os, re, subprocess, sys, tempfile

manifest_path, repo, no_push_flag = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
created = []
pushed = False

def finish(status, notes="none", code=0):
    print(json.dumps({"status": status, "commits": created, "pushed": pushed, "notes": notes}, ensure_ascii=False))
    sys.exit(code)

def git(args):
    p = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True)
    return p.returncode, p.stdout.strip(), p.stderr.strip()

if not manifest_path or not os.path.isfile(manifest_path):
    finish("BLOCKED", f"Manifest not found: {manifest_path}", 2)

try:
    with open(manifest_path, "r", encoding="utf-8") as fh:
        m = json.load(fh)
except Exception as exc:
    finish("BLOCKED", f"Invalid manifest JSON: {exc}", 2)

commits = m.get("commits") or []
if not isinstance(commits, list) or len(commits) == 0:
    finish("BLOCKED", "Manifest has no commits.", 2)

do_push = bool(m.get("push") is True) and not no_push_flag

for c in commits:
    msg = c.get("msg", "")
    files = c.get("files") or []
    if not isinstance(msg, str) or not msg.strip():
        finish("BLOCKED", "A commit entry has an empty msg.", 2)
    if not isinstance(files, list) or len(files) == 0:
        finish("BLOCKED", f"Commit '{msg}' has no files.", 2)

rc, _, _ = git(["rev-parse", "--is-inside-work-tree"])
if rc != 0:
    finish("BLOCKED", f"Not a git repository: {repo}", 2)

sens_re = re.compile(r"(^|/)\.env(\.[^/]*)?$|\.(key|pem|pfx|p12)$|(^|/)id_(rsa|ed25519)|credentials[^/]*\.json$|secrets[^/]*\.json$|secret[^/]*\.ya?ml$|secret[^/]*\.toml$|(^|/)\.npmrc$|(^|/)\.pypirc$", re.I)
safe_re = re.compile(r"(^|/)\.env\.(example|sample|template)$", re.I)

bad = []
for c in commits:
    for f in c["files"]:
        p = str(f).replace("\\", "/")
        if sens_re.search(p) and not safe_re.search(p):
            bad.append(p)
if bad:
    finish("BLOCKED", "Sensitive files in manifest: " + ", ".join(dict.fromkeys(bad)), 2)

rc, out, err = git(["diff", "--cached", "--name-only"])
if rc != 0:
    finish("ERROR", f"git diff --cached failed: {err}", 5)
if out:
    finish("BLOCKED", "Index not clean, pre-staged files: " + ", ".join(out.splitlines()), 2)

for c in commits:
    msg = str(c["msg"])
    files = [str(f) for f in c["files"]]
    rc, _, err = git(["add", "--", *files])
    if rc != 0:
        finish("ERROR", f"git add failed for '{msg}': {err}", 5)

    fd, tmp_path = tempfile.mkstemp(prefix="vcmsg_", text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tf:
            tf.write(msg.rstrip("\n") + "\n")
        rc, out, err = git(["commit", "-F", tmp_path])
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
    if rc != 0:
        finish("ERROR", f"git commit failed for '{msg}': {err} {out}".strip(), 5)

    _, h, _ = git(["rev-parse", "--short", "HEAD"])
    created.append({"hash": h, "msg": msg.splitlines()[0]})

if do_push:
    rc, remotes, err = git(["remote"])
    if rc != 0:
        finish("ERROR", f"git remote check failed (local commits kept): {err}", 5)
    if not remotes:
        finish("OK", "No git remote configured; committed locally only.", 0)
    rc, br, _ = git(["branch", "--show-current"])
    if not br:
        finish("ERROR", "Detached HEAD; cannot push safely.", 5)
    rc, _, _ = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    if rc == 0:
        rc, _, err = git(["push"])
    else:
        first_remote = next((r.strip() for r in remotes.splitlines() if r.strip()), "origin")
        rc, _, err = git(["push", "-u", first_remote, "HEAD"])
    if rc != 0:
        finish("ERROR", f"git push failed (local commits kept): {err}", 5)
    pushed = True

finish("OK")
PYEOF
