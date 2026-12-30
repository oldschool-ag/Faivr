import hashlib
import json
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

checker = runpy.run_path(str(Path(__file__).with_name("check-stable.py")))


class Approval(unittest.TestCase):
    def test_scope(self):
        entry = dict(path=checker["FILE"], mode="100644", size=3, sha="new")
        base = dict(truncated=False, tree=[dict(entry, sha="old")])

        def check(entries, truncated=False):
            answers = iter([base, dict(truncated=truncated, tree=entries), dict(content="e30K")])
            return checker["check"]("base", "head", lambda _: next(answers))

        with self.assertRaisesRegex(ValueError, "only file"):
            check([dict(entry, path=str(i)) for i in range(301)] + [entry])
        with self.assertRaises(ValueError):
            check([entry], truncated=True)
        for invalid in ([], [dict(entry, mode="120000")], [dict(entry, path="other")]):
            with self.assertRaises(ValueError):
                check(invalid)
        self.assertEqual(check([entry]), {})

    def test_signed_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            key = Path(tmp, "test")
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
            tag, commit = "truchsess-iso-test", "a" * 40
            data = json.dumps(dict(tag=tag, commit=commit)).encode()
            sig = subprocess.check_output(["ssh-keygen", "-q", "-Y", "sign", "-f", key, "-n", "truchsess-release"], input=data)
            digest = "sha256:" + hashlib.sha256(data).hexdigest()
            record = dict(tag=tag, commit=commit, manifestDigest=digest)
            assets = [dict(name="x.release.json", id=1, digest=digest), dict(name="x.release.json.sig", id=2)]
            release = dict(tag_name=tag, draft=False, published_at="today", assets=assets)
            ref = {"object": dict(type="commit", sha=commit)}

            def check(*answers):
                with patch.dict(checker["verify"].__globals__, KEY=key.with_suffix(".pub").read_text().strip()):
                    checker["verify"](record, lambda *args, it=iter(answers): next(it))

            check(release, ref, data, sig)
            for bad in (dict(tag_name="other"), dict(draft=True)):
                with self.assertRaises(ValueError):
                    check({**release, **bad})
            with self.assertRaises(ValueError):
                check(release, {"object": dict(type="commit", sha="b" * 40)})
            with self.assertRaises(ValueError):
                check(release, ref, data + b" ")
            with self.assertRaises(subprocess.CalledProcessError):
                check(release, ref, data, b"invalid")


if __name__ == "__main__":
    unittest.main()
