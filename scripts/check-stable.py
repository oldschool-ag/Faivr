"""Read only git objects from the PR. Run this verifier from the trusted base."""
import base64
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

FILE = "web/truchsess-stable.json"
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOR09BUg+T8PCA+O2wGHrmwB1z8cIyEKjcMLmaS6Szo"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def github(path, binary=False):
    accept = "application/octet-stream" if binary else "application/vnd.github+json"
    data = subprocess.check_output(["gh", "api", "-H", "Accept: " + accept, "repos/oldschool-ag/truchsess/" + path])
    return data if binary else json.loads(data)


def verify(record, api=github):
    tag, commit, digest = (record[k] for k in ("tag", "commit", "manifestDigest"))
    require(len(record) == 3 and re.fullmatch("truchsess-iso-[A-Za-z0-9._-]+", tag)
            and re.fullmatch("[0-9a-f]{40}", commit)
            and re.fullmatch("sha256:[0-9a-f]{64}", digest), "invalid approval")
    release = api("releases/tags/" + tag)
    require(release["draft"] is False and release["published_at"] and release["tag_name"] == tag, "unpublished tag")
    ref = api("git/ref/tags/" + tag)["object"]
    if ref["type"] == "tag":
        ref = api("git/tags/" + ref["sha"])["object"]
    require(ref["type"] == "commit" and ref["sha"] == commit, "tag moved")
    manifest, = [a for a in release["assets"] if a["name"].endswith(".release.json")]
    signature, = [a for a in release["assets"] if a["name"] == manifest["name"] + ".sig"]
    data = api("releases/assets/" + str(manifest["id"]), True)
    require(manifest["digest"] == digest == "sha256:" + hashlib.sha256(data).hexdigest(), "wrong digest")
    with tempfile.TemporaryDirectory() as tmp:
        allowed, sig = Path(tmp, "allowed"), Path(tmp, "signature")
        allowed.write_text("release " + KEY + "\n")
        sig.write_bytes(api("releases/assets/" + str(signature["id"]), True))
        subprocess.run(["ssh-keygen", "-Y", "verify", "-f", str(allowed), "-I", "release",
                        "-n", "truchsess-release", "-s", str(sig)], input=data, check=True)
    signed = json.loads(data)
    require(signed["tag"] == tag and signed["commit"] == commit, "wrong signed identity")


def repo(path):
    return json.loads(subprocess.check_output(["gh", "api", "repos/oldschool-ag/Faivr/" + path]))


def check(base, head, api=repo):
    changes = api(f"compare/{base}...{head}")["files"]
    require(len(changes) < 300, "possibly truncated comparison")
    if not any(FILE in (f["filename"], f.get("previous_filename")) for f in changes):
        return {}
    require(len(changes) == 1 and changes[0]["status"] == "modified", "approval must be the only file")
    tree = api(f"git/trees/{head}?recursive=1")
    require(not tree["truncated"], "incomplete tree")
    entry, = [f for f in tree["tree"] if f["path"] == FILE]
    require(entry["mode"] == "100644" and entry["size"] <= 512, "expected small regular file")
    data = base64.b64decode(api("git/blobs/" + entry["sha"])["content"])
    record = json.loads(data)
    require(data == (json.dumps(record, indent=2) + "\n").encode(), "expected canonical JSON")
    require(isinstance(record, dict), "expected approval object")
    return record


if __name__ == "__main__":
    if len(sys.argv) == 3:
        print(json.dumps(check(*sys.argv[1:])))
    else:
        approval = json.load(sys.stdin)
        if approval != {}:
            verify(approval)
