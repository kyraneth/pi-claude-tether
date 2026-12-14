"""Continuity proof qualification checks over synthetic inputs."""
import base64
import copy
import importlib.util
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "continuity_proof", REPO_ROOT / "scripts/continuity-proof.py"
)
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)


class PiVersionQualification(unittest.TestCase):
    def test_installed_fallback_uses_shipped_pin(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            (source / "package.json").write_text(json.dumps({
                "devDependencies": {"@earendil-works/pi-coding-agent": "1.5.2"},
            }))
            for version in ("1.5.2", "1.5.10"):
                with self.subTest(version=version):
                    proof.check_pi_version(source, version, 0, None)
            for version in ("1.4.9", "1.5.1", "1.6.0", "2.5.2", "1.5.3-rc.1"):
                with self.subTest(version=version), self.assertRaisesRegex(RuntimeError, "Required Pi 1.5.2"):
                    proof.check_pi_version(source, version, 0, None)
            with self.assertRaises(RuntimeError):
                proof.check_pi_version(source, "1.5.2", 1, None)

    def test_owned_engine_still_requires_exact_version(self):
        proof.check_pi_version(None, "1.5.2", 0, "1.5.2")
        with self.assertRaisesRegex(RuntimeError, "Required Pi 1.5.2"):
            proof.check_pi_version(None, "1.5.3", 0, "1.5.2")


class AccountingQualification(unittest.TestCase):
    def setUp(self):
        tokens = dict(input=14, output=7, cacheRead=31, cacheWrite=29)
        zero = {key: 0 for key in tokens}
        self.report = {
            "physicalTokens": tokens.copy(), "piMessageTokens": tokens.copy(),
            "scenarios": [{"name": "synthetic", "physicalTokens": tokens.copy(),
                           "piMessageTokens": tokens.copy(),
                           "piStatsBefore": {"tokens": zero}, "piStatsAfter": {"tokens": tokens.copy()}}],
        }

    def test_matching_observed_surfaces_pass(self):
        self.assertEqual(proof.accounting_failures(self.report), [])

    def test_zeroed_pi_input_is_not_qualified(self):
        seeded = copy.deepcopy(self.report)
        seeded["piMessageTokens"]["input"] = 0
        seeded["scenarios"][0]["piMessageTokens"]["input"] = 0
        self.assertTrue(proof.accounting_failures(seeded))

    def test_native_stat_disagreement_is_not_qualified(self):
        self.report["scenarios"][0]["piStatsAfter"]["tokens"]["output"] = 0
        self.assertTrue(proof.accounting_failures(self.report))

    def test_missing_stats_are_explicit_not_assumed_zero(self):
        del self.report["scenarios"][0]["piStatsAfter"]
        self.assertTrue(proof.accounting_failures(self.report))


class ImageReceiptQualification(unittest.TestCase):
    """Only retained synthetic records: this suite never launches Pi or CLI."""

    def qualify(self, changed_annotation=False):
        def image(width, height):
            header = b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", width, height)
            return {"type": "image", "mimeType": "image/png",
                    "data": base64.b64encode(header).decode()}
        expected = [{"type": "text", "text": "companion"}, image(2000, 1125),
                    {"type": "text", "text": "Pi coordinate annotation"}]
        observed = copy.deepcopy(expected)
        observed[1] = image(1600, 900)
        if changed_annotation:
            observed[-1]["text"] = "changed annotation"
        rpc = {"type": "tool_execution_end", "toolName": "continuity_tool", "toolCallId": "synthetic-id",
               "result": {"details": {"mode": "plain"}, "content": expected}}
        cli = {"type": "cli_stdout_metadata", "frameType": "user", "pid": 42, "seq": 1,
               "toolResults": [{"tool_use_id": "synthetic-id", "content": observed}]}
        measurements = {"scenarios": [{"name": "warm-followup", "physicalRequestPids": [42],
                                      "physicalTokens": {"cacheRead": 1}}]}
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            (output / "rpc-events.jsonl").write_text(json.dumps(rpc) + "\n")
            (output / "cli-metadata.jsonl").write_text(json.dumps(cli) + "\n")
            return proof.receipt_qualification(output, "image-derivative", measurements, {})

    def test_native_pi_annotation_is_compared_not_discarded(self):
        self.assertEqual(self.qualify(), [])
        self.assertIn("Physical image receipt lost block structure or exact companion text",
                      self.qualify(changed_annotation=True))


class StubIsolationQualification(unittest.TestCase):
    def _owned_pi(self):
        proc = subprocess.run(
            ["node", str(REPO_ROOT / "scripts/resolve-pi-cli.mjs")],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            self.skipTest("owned Pi devDependency not installed")
        return proc.stdout.strip()

    def test_stub_preserves_version_and_isolates_caller_xdg_data_home(self):
        pi_bin = self._owned_pi()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            caller_xdg = root / "caller-xdg"
            sentinel = caller_xdg / "pi-claude-tether/cli/node_modules/.bin/claude"
            sentinel.parent.mkdir(parents=True)
            sentinel_body = "#!/bin/sh\necho SENTINEL_UNTOUCHED\n"
            sentinel.write_text(sentinel_body)
            sentinel.chmod(0o755)
            out_dir = root / "proof"
            env = dict(os.environ)
            env["XDG_DATA_HOME"] = str(caller_xdg)
            env["CONTINUITY_STUB_VERSION"] = "2.1.335"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "scripts/continuity-proof.py"),
                    "--pi-bin",
                    pi_bin,
                    "--source-extension-dir",
                    str(REPO_ROOT),
                    "--output-dir",
                    str(out_dir),
                    "--stub",
                    "--scenario",
                    "transient",
                    "--refresh-retry",
                ],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
            self.assertEqual(sentinel.read_text(), sentinel_body)
            cli_rows = [
                json.loads(line)
                for line in (out_dir / "cli-metadata.jsonl").read_text().splitlines()
                if line.strip()
            ]
            versions = [r.get("version") for r in cli_rows if r.get("type") == "cli_version"]
            self.assertIn("2.1.335", versions)

    def test_e2e_stub_isolates_caller_xdg_data_home(self):
        self._owned_pi()
        with tempfile.TemporaryDirectory() as directory:
            caller_xdg = Path(directory) / "caller-xdg"
            sentinel = caller_xdg / "pi-claude-tether/cli/node_modules/.bin/claude"
            sentinel.parent.mkdir(parents=True)
            sentinel_body = "#!/bin/sh\necho SENTINEL_UNTOUCHED\n"
            sentinel.write_text(sentinel_body)
            sentinel.chmod(0o755)
            env = dict(os.environ)
            env["XDG_DATA_HOME"] = str(caller_xdg)
            proc = subprocess.run(
                ["bash", str(REPO_ROOT / "scripts/e2e-stub.sh")],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
            self.assertEqual(sentinel.read_text(), sentinel_body)


class UpdateCliSmokeIsolation(unittest.TestCase):
    def _run_update_cli(self, root: Path, socket_override: str = ""):
        fake_bin = root / "bin"
        fake_bin.mkdir()
        caller_tmp = root / "caller-tmp"
        caller_tmp.mkdir()
        obs_file = root / "observed-env.json"
        target = root / "target-cli"
        out_dir = root / "out"

        fake_claude = root / "fake-claude.sh"
        fake_claude.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = \"--version\" ]; then\n"
            "  echo '2.1.335 (Claude Code)'\n"
            "  exit 0\n"
            "fi\n"
            f"printf '{{\"home\":\"%s\",\"tmpdir\":\"%s\",\"xdg_runtime_dir\":\"%s\"}}\\n' "
            f"\"$HOME\" \"$TMPDIR\" \"$XDG_RUNTIME_DIR\" > \"{obs_file}\"\n"
            f"sock=\"{socket_override}\"\n"
            "if [ -z \"$sock\" ]; then\n"
            "  sock=\"${TMPDIR:-/tmp}/cc-socks/12345.sock\"\n"
            "fi\n"
            "printf '{\"type\":\"system\",\"subtype\":\"init\",\"messaging_socket_path\":\"%s\"}\\n' \"$sock\"\n"
            "printf '{\"type\":\"result\",\"is_error\":true,\"result\":\"Not logged in · Please run /login\"}\\n'\n"
            "exit 1\n"
        )
        fake_claude.chmod(0o755)

        fake_npm = fake_bin / "npm"
        fake_npm.write_text(
            "#!/bin/sh\n"
            "prefix=\"\"\n"
            "while [ $# -gt 0 ]; do\n"
            "  if [ \"$1\" = \"--prefix\" ]; then prefix=\"$2\"; shift 2; else shift; fi\n"
            "done\n"
            "mkdir -p \"$prefix/node_modules/.bin\"\n"
            f"cp \"{fake_claude}\" \"$prefix/node_modules/.bin/claude\"\n"
            "chmod 755 \"$prefix/node_modules/.bin/claude\"\n"
        )
        fake_npm.chmod(0o755)

        env = dict(os.environ)
        env["PATH"] = f"{fake_bin}:{env.get('PATH', '/usr/bin:/bin')}"
        env["TMPDIR"] = str(caller_tmp)
        proc = subprocess.run(
            [
                "bash",
                str(REPO_ROOT / "scripts/update-cli.sh"),
                "--version",
                "2.1.335",
                "--target",
                str(target),
                "--output-dir",
                str(out_dir),
                "--skip-e2e",
                "--yes",
            ],
            cwd=REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
        )
        return proc, caller_tmp, obs_file, target

    def test_update_cli_smoke_forwards_scratch_tmp_and_runtime_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            proc, caller_tmp, obs_file, target = self._run_update_cli(root)
            self.assertEqual(
                proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
            )
            obs = json.loads(obs_file.read_text())
            self.assertTrue(obs["tmpdir"], f"TMPDIR missing in env -i smoke: {obs}")
            self.assertTrue(
                obs["xdg_runtime_dir"],
                f"XDG_RUNTIME_DIR missing in env -i smoke: {obs}",
            )
            caller_real = str(caller_tmp.resolve())
            self.assertTrue(
                str(Path(obs["tmpdir"]).resolve()).startswith(caller_real + "/"),
                f"TMPDIR escaped scratch: {obs}",
            )
            self.assertTrue(
                str(Path(obs["xdg_runtime_dir"]).resolve()).startswith(caller_real + "/"),
                f"XDG_RUNTIME_DIR escaped scratch: {obs}",
            )
            self.assertIn("socket:", proc.stdout)
            self.assertNotIn("/tmp/cc-socks/", proc.stdout)
            self.assertTrue((target / "node_modules/.bin/claude").exists())

    def test_update_cli_smoke_refuses_escaped_socket(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            proc, _caller_tmp, _obs_file, target = self._run_update_cli(
                root, socket_override="/tmp/cc-socks/99999.sock"
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("escaped scratch", proc.stderr)
            self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
