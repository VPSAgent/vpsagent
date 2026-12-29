"""bootstrap/runtime-bridge.py must be exactly its source parts in bootstrap/bridge/, joined."""

from __future__ import annotations

import ast
import contextlib
import io
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_bridge  # noqa: E402


class CommittedFilesTest(unittest.TestCase):
    def test_the_bridge_matches_its_parts(self) -> None:
        text, origins = build_bridge.join_parts()
        current = build_bridge.BRIDGE.read_bytes().decode("utf-8")
        problem = build_bridge.describe_difference(text, origins, current)
        if problem:
            self.fail(problem)

    def test_every_part_is_valid_python(self) -> None:
        for name in build_bridge.PARTS:
            with self.subTest(part=name):
                ast.parse((build_bridge.PARTS_DIR / name).read_text(encoding="utf-8"), name)


class CommandTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.parts = Path(folder.name) / "bridge"
        self.bridge = Path(folder.name) / "runtime-bridge.py"
        shutil.copytree(build_bridge.PARTS_DIR, self.parts)
        for name, value in (("PARTS_DIR", self.parts), ("BRIDGE", self.bridge)):
            patch = mock.patch.object(build_bridge, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.assertEqual(self.run_command()[0], 0)

    def run_command(self, *args: str) -> tuple[int, str]:
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = build_bridge.main(list(args))
        return code, output.getvalue()

    def test_an_edited_part_fails_until_the_command_runs(self) -> None:
        part = self.parts / "service_logs.py"
        lines = part.read_text(encoding="utf-8").split("\n")
        lines[4] += "  # edited"
        part.write_text("\n".join(lines), encoding="utf-8")

        code, output = self.run_command("--check")
        self.assertEqual(code, 1)
        self.assertIn("bootstrap/bridge/service_logs.py near line 5.", output)
        self.assertIn("run: python3 bootstrap/build_bridge.py", output)

        self.assertEqual(self.run_command()[0], 0)
        self.assertEqual(self.run_command("--check")[0], 0)
        self.assertIn("  # edited", self.bridge.read_text(encoding="utf-8"))

    def test_an_edited_bridge_fails_and_check_does_not_touch_it(self) -> None:
        edited = self.bridge.read_text(encoding="utf-8") + "# edited\n"
        self.bridge.write_text(edited, encoding="utf-8")
        code, output = self.run_command("--check")
        self.assertEqual(code, 1)
        self.assertIn("bootstrap/bridge/command_line.py", output)
        self.assertEqual(self.bridge.read_text(encoding="utf-8"), edited)

    def test_a_part_that_is_missing_or_not_listed_stops_the_command(self) -> None:
        before = self.bridge.read_bytes()
        (self.parts / "extra.py").write_text("", encoding="utf-8")
        code, output = self.run_command()
        self.assertEqual(code, 1)
        self.assertIn("extra.py", output)
        (self.parts / "extra.py").unlink()
        (self.parts / "settings.py").unlink()
        code, output = self.run_command()
        self.assertEqual(code, 1)
        self.assertIn("settings.py", output)
        self.assertEqual(self.bridge.read_bytes(), before)

    def test_blank_lines_around_a_part_do_not_matter(self) -> None:
        for name in ("tailscale.py", "service_logs.py"):
            part = self.parts / name
            part.write_text(part.read_text(encoding="utf-8") + "\n\n")
        self.assertEqual(self.run_command("--check")[0], 0)


if __name__ == "__main__":
    unittest.main()
