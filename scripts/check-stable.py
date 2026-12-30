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
    def files(sha):
        tree = api(f"git/trees/{sha}?recursive=1")
        require(tree["truncated"] is False, "incomplete tree")
        # web is the only ancestor whose tree ID must change with FILE.
        return {f["path"]: (f["mode"], f["sha"], f.get("size")) for f in tree["tree"] if f["path"] != "web"}

    before, after = files(base), files(head)
    old, new = before.pop(FILE, None), after.pop(FILE, None)
    if old == new:
        return {}
    require(before == after, "approval must be the only file")
    require(new and new[0] == "100644" and new[2] <= 512, "expected small regular file")
    data = base64.b64decode(api("git/blobs/" + new[1])["content"])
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
