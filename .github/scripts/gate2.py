"""Trusted default-branch code. Never load files from the candidate."""
import json
import os
import re
import subprocess
import sys
from urllib.parse import quote

CLAUDE = 209825114
CODEX = 199175422
BEN = 12951561
COLORS = {"ship": "16843b", "hold": "cf222e"}


def api(path, data=None, method=None, token=None):
    if data is None and method is None:
        path += ("&" if "?" in path else "?") + "gate2=" + os.getenv("GITHUB_RUN_ID", str(os.getpid()))
    cmd = ["gh", "api", path]
    if method:
        cmd += ["-X", method]
    if data is not None:
        cmd += ["--input", "-"]
    env = dict(os.environ)
    if token:
        env["GH_TOKEN"] = token
    result = subprocess.check_output(cmd, input=json.dumps(data).encode(), env=env)
    return json.loads(result or b"null")


def pages(path):
    sep = "&" if "?" in path else "?"
    for i in range(1, 1001):
        rows = api(f"{path}{sep}per_page=100&page={i}")
        yield from rows
        if len(rows) < 100:
            return
    raise ValueError("pagination incomplete")


def verdict(comments, head, base):
    for c in sorted(comments, key=lambda c: c["id"], reverse=True):
        lines = c["body"].splitlines()
        if not lines or not lines[0].startswith("MERGE VERDICT:"):
            continue
        match = re.fullmatch("MERGE VERDICT: (SHIP|HOLD)", lines[0].strip())
        if match and len(lines) > 1 and lines[1].strip() == f"head {head} base {base}":
            return match[1].lower(), c
        break
    return "none", None


def approved(comments, head, base):
    for c in sorted(comments, key=lambda c: c["id"], reverse=True):
        if c["user"]["id"] == BEN and c["user"]["login"] == "BvL13":
            body = c["body"].strip()
            if body.startswith("GATE2 "):
                return body == f"GATE2 ACCEPT head {head} base {base}"
    return False


def elevated(repo, pr, files):
    if (not files or len(files) != pr["changed_files"] or len(files) > 3000
            or len({f["filename"] for f in files}) != len(files)):
        raise ValueError("incomplete diff")
    if repo.endswith("/truchsess"):
        from risk_policy import classify
        if classify(files, len(files))["risk"] == "elevated":
            return True
    paths = [f["filename"] for f in files] + [
        f["previous_filename"] for f in files if f["status"] == "renamed" or "previous_filename" in f]
    if any(re.search(r"(?i)(^|/)(\.github|docs/process|AGENTS\.md|CLAUDE\.md|CODEOWNERS|[^/]*playbook[^/]*)(/|$)", p) for p in paths):
        return True
    risks = re.findall(r"(?im)^\s*(?:- )?(?:\*\*)?risk:(?:\*\*)?[ \t]*(.*)$", pr["body"] or "")
    if risks:
        return [r.strip().lower() for r in risks] != ["low"]
    if all(p.endswith((".md", ".mdx", ".rst")) for p in paths):
        return False
    if pr["user"]["login"] == "dependabot[bot]":
        pair = r"from v?(\d+)\.(\d+)\.(\d+) to v?(\d+)\.(\d+)\.(\d+)"
        single = re.fullmatch(r"(?i)(?:[\w()/-]+: )?bump \S+ " + pair + r"(?: in /\S+)?", pr["title"])
        group = re.search(r"minor-and-patch group .*with (\d+) updates", pr["title"])
        changes = re.findall(r"(?m)^Updates `[^`]+` " + pair + r"\r?$", pr["body"] or "")
        if single:
            changes = [single.groups()]
        elif not group or len(changes) != int(group[1]):
            return True
        for change in changes:
            a, b, c, x, y, z = map(int, change)
            if a != x or (b, c) >= (y, z):
                return True
        return not changes
    return True


def snapshot(repo, number):
    root = "repos/" + repo
    pr = api(f"{root}/pulls/{number}")
    tip = api(root + "/git/ref/heads/" + quote(pr["base"]["ref"], safe="/"))["object"]["sha"]
    comments = list(pages(f"{root}/issues/{number}/comments"))
    return pr, comments, pr["head"]["sha"], tip


def labels(pr):
    return {v["name"] for v in pr["labels"]}


def reconcile(repo, number):
    root = f"repos/{repo}"
    path = f"{root}/issues/{number}/labels"
    for _ in range(3):
        pr, comments, head, base = snapshot(repo, number)
        target, _ = verdict(comments, head, base)
        current = labels(pr) & COLORS.keys()
        if current == ({target} & COLORS.keys()):
            return
        for name in current - {target}:
            api(path + "/" + name, method="DELETE")
        if target in COLORS and target not in current:
            existing = {l["name"]: l["color"] for l in pages(root + "/labels")}
            if target not in existing:
                api(root + "/labels", {"name": target, "color": COLORS[target]})
            elif existing[target].lower() != COLORS[target]:
                api(root + "/labels/" + target, {"color": COLORS[target]}, "PATCH")
            api(path, {"labels": [target]})
    raise ValueError("labels did not converge")


if __name__ == "__main__":
    repository = os.environ["GITHUB_REPOSITORY"]
    number = os.getenv("NUMBER")
    if number:
        reconcile(repository, int(number))
    else:
        failures = []
        for item in pages(f"repos/{repository}/pulls"):
            try:
                reconcile(repository, item["number"])
            except Exception as exc:
                print(item["number"], type(exc).__name__)
                failures.append(item["number"])
        if failures:
            sys.exit(f"Recheck {failures}")
