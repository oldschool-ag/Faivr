import unittest
from gate2 import approved, elevated, verdict, BEN

H, B = "a" * 40, "b" * 40
SHIP = f"MERGE VERDICT: SHIP\nhead {H} base {B}"


def comment(body, n=1):
    return dict(id=n, body=body, user=dict(id=BEN, login="BvL13"))


class Evidence(unittest.TestCase):
    def test_latest(self):
        old = comment(SHIP)
        self.assertEqual(verdict([old, comment("discussion", 2)], H, B)[0], "ship")
        new = comment(SHIP.replace("SHIP", "HOLD"), 3)
        self.assertEqual(verdict([new, old], H, B)[0], "hold")
        for text in (SHIP.replace(B, H), SHIP.replace(H, B), "MERGE VERDICT: HOLD"):
            self.assertEqual(verdict([old, comment(text, 2)], H, B)[0], "none")
        self.assertEqual(verdict([comment("> " + SHIP)], H, B)[0], "none")

    def test_decision(self):
        yes = comment(f"GATE2 ACCEPT head {H} base {B}")
        self.assertTrue(approved([yes], H, B))
        self.assertFalse(approved([yes], B, H))
        self.assertFalse(approved([yes, comment("GATE2 REVOKE", 2)], H, B))
        yes["user"]["id"] = 10
        self.assertFalse(approved([yes], H, B))

    def test_rules(self):
        pr = dict(changed_files=1, body="Risk: low")
        files = [dict(filename="note.md", status="renamed", previous_filename="AGENTS.md")]
        self.assertTrue(elevated("org/repo", pr, files))
        files[0]["previous_filename"] = "old.md"
        self.assertFalse(elevated("org/repo", pr, files))
        with self.assertRaises(ValueError):
            elevated("org/repo", pr, [])


class Handoff(unittest.TestCase):
    def test_pass_source_and_pair(self):
        from autopilot import passed, CLAUDE
        pair = f"head {H} base {B}"
        c = comment("GATE2 PASS " + pair)
        self.assertFalse(passed([c], pair))
        c.update(user=dict(id=CLAUDE), performed_via_github_app=dict(id=1236702))
        self.assertTrue(passed([c], pair))
        self.assertFalse(passed([c], pair + "1"))
        self.assertFalse(passed([c, dict(c, id=2, body="GATE2 FIX " + pair)], pair))

    def test_wrong_tree_and_drift(self):
        from unittest.mock import patch
        from autopilot import evaluate
        pr = dict(draft=False, state="open", base=dict(ref="main"), labels=[],
                  head=dict(sha=H, repo=dict(full_name="org/repo")))
        with patch.dict("os.environ", DEFAULT_BRANCH="main"), patch(
                "autopilot.snapshot", return_value=(pr, [], H, B)), patch(
                "autopilot.pages", return_value=[pr]), patch("autopilot.api") as api:
            self.assertFalse(evaluate("org/repo", 1, dict(base_sha=H)))
            api.side_effect = [dict(tree=dict(sha=H)), dict(tree=dict(sha=B))]
            self.assertFalse(evaluate("org/repo", 1, dict(base_sha=B, head_sha=H)))

    def test_dependabot(self):
        pr = dict(body="", title="chore(deps): bump x from 1.0.0 to 1.1.0 in /app",
                  user=dict(login="dependabot[bot]"), changed_files=1)
        files = [dict(filename="package.json", status="modified")]
        self.assertFalse(elevated("org/repo", pr, files))
        pr["title"] = pr["title"].replace("1.1.0", "2.0.0")
        self.assertTrue(elevated("org/repo", pr, files))

    def test_reconcile_removes_stale_and_preserves_other_labels(self):
        from unittest.mock import patch
        from gate2 import reconcile
        pr = dict(labels=[dict(name="ship"), dict(name="other")])
        with patch("gate2.snapshot", side_effect=[(pr, [], H, B), (dict(labels=[]), [], H, B)]), patch("gate2.api") as api:
            reconcile("org/repo", 1)
            api.assert_called_once_with("repos/org/repo/issues/1/labels/ship", method="DELETE")
