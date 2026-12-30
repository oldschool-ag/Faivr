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
        path = checker["FILE"].encode() + b"\0"
        with patch.object(subprocess, "check_output", return_value=path + b"other\0"):
            with self.assertRaisesRegex(ValueError, "only file"):
                checker["check"]("base", "head")
        for mode in (b"", b"120000 blob "):
            with patch.object(subprocess, "check_output", side_effect=[path, mode]):
                with self.assertRaisesRegex(ValueError, "regular"):
                    checker["check"]("base", "head")
        with patch.object(subprocess, "check_output", side_effect=[path, b"100644 blob ", b"{}\n"]):
            checker["check"]("base", "head")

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
