"""Tests for the private agent screens of the T3 Code template (templates/t3-code).

The real-screen tests need the programs of the T3 Code image and are skipped without them.
.github/workflows/t3-code.yml runs them inside that image, with T3_SCREENS_REQUIRED=1.
"""

import base64
import contextlib
import importlib.machinery
import importlib.util
import json
import os
import queue
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

TEMPLATE = Path(__file__).resolve().parent.parent / "templates/t3-code"
SCREENS = TEMPLATE / "screens.py"
REQUIRED = os.environ.get("T3_SCREENS_REQUIRED") == "1"
PROGRAMS = ("Xtigervnc", "openbox", "xdotool", "xprop", "import", "ffmpeg", "ffprobe", "chromium")
CAN_RUN = REQUIRED or all(map(shutil.which, PROGRAMS))
GIB = 1024**3


def load_screens():
    loader = importlib.machinery.SourceFileLoader("t3_screens", str(SCREENS))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("t3_screens", loader))
    loader.exec_module(module)
    return module


class Agent:
    """An MCP client with its own server, like one agent session in T3 Code."""

    def __init__(self, folder: str) -> None:
        self.server = subprocess.Popen(
            [sys.executable, str(SCREENS)], env={**os.environ, "T3_SCREENS_FOLDER": folder},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.replies: queue.Queue = queue.Queue()
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()
        self.last = 0

    def read(self) -> None:
        for line in self.server.stdout:
            self.replies.put(json.loads(line))

    def ask(self, method: str, **params: object) -> dict:
        self.last += 1
        self.server.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.last, "method": method, "params": params}) + "\n")
        self.server.stdin.flush()
        reply = self.replies.get(timeout=40)
        assert reply["id"] == self.last, reply
        return reply

    def call(self, name: str, **arguments: object) -> dict:
        return self.ask("tools/call", name=name, arguments=arguments)["result"]

    def do(self, name: str, **arguments: object) -> str:
        result = self.call(name, **arguments)
        if result.get("isError"):
            raise AssertionError(result["content"][0]["text"])
        return result["content"][0].get("text", "")

    def wait_for_window(self, title: str) -> str:
        deadline = time.monotonic() + 60  # the first browser start reads 400 MB, which is slow on a hard disk
        while time.monotonic() < deadline:
            if title in (rows := self.do("windows")):
                return rows
            time.sleep(0.2)
        raise AssertionError(f"no window named {title!r}: {rows}")

    def end(self, sig: int | None = None) -> None:
        if sig:
            self.server.send_signal(sig)
        with contextlib.suppress(OSError):
            self.server.stdin.close()
        self.server.wait(timeout=15)
        self.reader.join(timeout=5)
        self.server.stdout.close()


class ScreensCase(unittest.TestCase):
    limit = 2

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(prefix="scr-", dir="/tmp")  # X sockets need a short path
        self.addCleanup(temporary.cleanup)
        self.folder = f"{temporary.name}/s"
        os.mkdir(self.folder, 0o700)
        Path(self.folder, "limit").write_text(str(self.limit))

    def agent(self) -> Agent:
        agent = Agent(self.folder)
        self.addCleanup(agent.end)
        return agent


class LimitTests(unittest.TestCase):
    def test_small_servers_get_no_screens_unless_the_owner_asks(self):
        choose = load_screens().choose_limit
        self.assertEqual([choose("", gb * GIB) for gb in (1, 2, 4, 5, 5.8, 7, 7.7, 11, 12, 64)],
                         [0, 0, 0, 0, 1, 1, 2, 3, 4, 4])
        self.assertEqual(choose("1", 2 * GIB), 1)
        self.assertEqual(choose("0", 64 * GIB), 0)
        self.assertEqual(choose("99", 64 * GIB), 8)
        for typo in ("auto", "-1", "2.5"):
            self.assertEqual(choose(typo, 12 * GIB), 4)


class ProtocolTests(ScreensCase):
    def test_lists_tools_with_schemas(self):
        agent = self.agent()
        self.assertIn("private screen", agent.ask("initialize", protocolVersion="2025-06-18")["result"]["instructions"])
        tools = {t["name"]: t["inputSchema"] for t in agent.ask("tools/list")["result"]["tools"]}
        self.assertEqual(tools["click"]["required"], ["x", "y"])
        self.assertEqual(tools["click"]["properties"]["button"], {"type": "string", "enum": ["left", "middle", "right"]})
        self.assertEqual(tools["wait"]["properties"]["seconds"], {"type": "number"})
        self.assertEqual(agent.ask("resources/list")["error"]["code"], -32601)
        self.assertTrue(agent.call("nope")["isError"])
        agent.server.stdin.write("[]\nnull\n{oops\n")
        self.assertEqual(agent.ask("ping")["result"], {})

    def test_wrong_input_is_refused_before_a_screen_opens(self):
        agent = self.agent()
        for name, arguments, reason in (
                ("click", {"x": -5, "y": 10}, "not on the screen"), ("click", {"x": "--sync", "y": 1}, "invalid literal"),
                ("drag", {"x1": 1, "y1": 1, "x2": 1280, "y2": 1}, "not on the screen"), ("key", {"keys": " "}, "no keys"),
                ("type_text", {"text": None}, "missing 1 required"),
                ("record", {"file": "/tmp/video.txt"}, "must end with .mp4"),
                ("screenshot", {"file": str(SCREENS)}, "must end with .png"), ("stop_recording", {}, "Nothing is being")):
            result = agent.call(name, **arguments)
            self.assertTrue(result.get("isError"), result)
            self.assertIn(reason, result["content"][0]["text"])
        self.assertEqual(os.listdir(self.folder), ["limit"])

    def test_no_tools_when_screens_are_off(self):
        Path(self.folder, "limit").write_text("0")
        agent = self.agent()
        self.assertIn("turned off", agent.ask("initialize")["result"]["instructions"])
        self.assertEqual(agent.ask("tools/list")["result"]["tools"], [])
        self.assertIn("turned off", agent.call("screen_info")["content"][0]["text"])

    def test_refuses_a_folder_that_others_can_open(self):
        os.chmod(self.folder, 0o755)
        env = {**os.environ, "T3_SCREENS_FOLDER": self.folder}
        out = subprocess.run([sys.executable, str(SCREENS), "setup"], env=env, capture_output=True, text=True)
        self.assertNotEqual(out.returncode, 0)
        self.assertIn("not a private folder", out.stderr)


@unittest.skipUnless(REQUIRED or shutil.which("jq"), "needs jq")
class EntrypointTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.settings = self.root / "home/.t3/userdata/settings.json"

    def start(self, screens: str) -> str:
        script = (TEMPLATE / "entrypoint.sh").read_text().replace("/home/dev", f"{self.root}/home")
        script = script.replace("/etc/vpsagent-antigravity-rule.md", f"{self.root}/rule.md")
        script = script.replace("$(t3-screens setup)", f"$({sys.executable} {SCREENS} setup)")
        env = {**os.environ, "HOME": f"{self.root}/home", "T3_SCREENS": screens,
               "T3_SCREENS_FOLDER": f"{self.root}/screens"}
        out = subprocess.run(["sh", "-c", script, "entrypoint", "echo", "T3 started"], env=env,
                             capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("T3 started", out.stdout)
        return out.stdout + out.stderr

    def read(self) -> dict:
        return json.loads(self.settings.read_text())

    def test_first_boot_adds_the_screens_and_keeps_linked_environments_on(self):
        self.start("2")
        self.assertEqual(self.read(), {"linkedEnvironmentsEnabled": True,
                                       "mcpServers": {"screen": {"command": "/usr/local/bin/t3-screens"}}})
        self.assertEqual(stat.S_IMODE(self.settings.stat().st_mode), 0o600)

    def test_existing_settings_are_kept_and_a_removed_tool_stays_away(self):
        self.settings.parent.mkdir(parents=True)
        mine = {"theme": "dark", "mcpServers": {"mine": {"command": "x"}}}
        self.settings.write_text(json.dumps(mine))
        self.start("0")
        self.assertEqual(self.read(), mine)
        self.start("1")
        self.assertEqual(self.read()["theme"], "dark")
        self.assertEqual(sorted(self.read()["mcpServers"]), ["mine", "screen"])
        self.settings.write_text(json.dumps(mine))
        self.start("1")
        self.assertEqual(self.read(), mine)

    def test_the_antigravity_note_follows_the_image_and_leaves_other_rules_alone(self):
        rules = self.root / "home/.gemini/config/rules"
        self.assertIn("Could not add the note", self.start("0"))  # and T3 still starts
        (rules / "mine.md").write_text("mine")
        for version in ("old", "new"):
            (self.root / "rule.md").write_text(version)
            self.start("0")
            self.assertEqual((rules / "vpsagent.md").read_text(), version)
        self.assertEqual((rules / "mine.md").read_text(), "mine")

    @unittest.skipIf(os.getuid() == 0, "root ignores write protection")
    def test_t3_starts_even_if_the_marker_or_the_settings_cannot_be_written(self):
        for locked in (".t3", ".t3/userdata"):
            with self.subTest(locked=locked):
                self.settings.parent.mkdir(parents=True, exist_ok=True)
                self.settings.write_text("{}")
                folder = self.root / "home" / locked
                folder.chmod(0o500)
                self.addCleanup(folder.chmod, 0o700)
                self.assertIn("Could not finish adding", self.start("1"))
                folder.chmod(0o700)

    def test_a_broken_settings_file_is_left_alone_and_t3_still_starts(self):
        self.settings.parent.mkdir(parents=True)
        for broken in ("{oops", "", '{"mcpServers": "?"}'):
            self.settings.write_text(broken)
            self.assertIn("Could not finish adding", self.start("1"))
            self.assertEqual(self.settings.read_text(), broken)
            self.assertEqual([p.name for p in self.settings.parent.iterdir()], ["settings.json"])


@unittest.skipUnless(CAN_RUN, "needs the programs of the T3 Code image")
class RealScreenTests(ScreensCase):
    def page(self, body: str) -> str:
        path = Path(self.folder, "page.html")
        # The title changes once the page is drawn: the browser drops clicks that come before that.
        path.write_text(f"<meta charset=utf-8><title>loading</title><body style='margin:0'>{body}<script>onload=()=>"
                        "requestAnimationFrame(()=>setTimeout(()=>document.title='start',100))</script>")
        return f"file://{path}"

    def processes(self, loop: bool | None = None) -> list[str]:
        """Everything that still uses this test's folder, apart from the MCP servers.
        loop: only the endless background app (True), or all but that (False)."""
        out = subprocess.run(["ps", "-eo", "args"], capture_output=True, text=True).stdout
        return [line for line in out.splitlines()
                if f"{self.folder}/" in line and loop in (None, f"{self.folder}/loop" in line)]

    def assert_all_gone(self) -> None:
        deadline = time.monotonic() + 8
        while (left := self.processes() or list(Path(self.folder).glob("[0-9]"))) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertEqual(left, [])

    def test_two_agents_type_and_click_on_their_own_screens(self):
        url = self.page("<textarea autofocus style='width:600px;height:200px' "
                        "oninput='document.title=JSON.stringify(value)'></textarea>")
        one, two = self.agent(), self.agent()
        for agent in (one, two):
            agent.do("open_url", url=url)
        for agent in (one, two):
            agent.wait_for_window("start")
        text = "¿Qué tal, señor? ñ € ü\nSecond line: ~#{}[]\\ 100%"
        one.do("click", x="300", y=220.0)  # some agents send numbers like this
        one.do("type_text", text=text)
        one.wait_for_window(json.dumps(text, ensure_ascii=False))
        self.assertIn("start", two.do("windows"))
        one.do("key", keys="ctrl+a BackSpace a")
        one.wait_for_window('"a"')
        picture = base64.b64decode(one.call("screenshot")["content"][0]["data"])
        self.assertEqual(picture[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual((int.from_bytes(picture[16:20]), int.from_bytes(picture[20:24])), (1280, 800))
        for wrong in ("cmd+a", "exec true", "sleep 1"):  # the last two are also xdotool commands
            self.assertIn("No such key name", one.call("key", keys=wrong)["content"][0]["text"])

    def test_function_keys_mouse_wheel_and_drag_reach_the_page(self):
        url = self.page("<div style='height:9000px'></div><script>let s=new Set,show=n=>{s.add(n);document.title="
                        "[...s].sort().join()};onkeydown=e=>{e.preventDefault();show(e.key+(e.altKey?'+alt':''))};"
                        "onscroll=()=>show('scrolled');onmousedown=e=>x=e.clientX;"
                        "onmouseup=e=>show(e.clientX-x>200?'dragged':'clicked');ondblclick=()=>show('double')</script>")
        agent = self.agent()
        agent.do("open_url", url=url)
        agent.wait_for_window("start")
        agent.do("click", x=400, y=400, count=2)
        agent.do("drag", x1=300, y1=400, x2=700, y2=420)
        agent.do("scroll", x=400, y=400)
        agent.do("key", keys="F5 F2")
        agent.wait_for_window("F2,F5,clicked,double,dragged,scrolled")

    def test_saves_a_picture_and_a_video_to_show_the_user(self):
        agent = self.agent()
        picture, video = f"{self.folder}/new/a.png", f"{self.folder}/new/b.mp4"
        self.assertIn(f"]({picture})", agent.call("screenshot", file=picture)["content"][1]["text"])
        self.assertEqual(Path(picture).read_bytes()[:4], b"\x89PNG")
        self.assertIn("exists already", agent.call("screenshot", file=picture)["content"][0]["text"])
        agent.do("record", file=video)
        self.assertIn("Already recording", agent.call("record", file=f"{self.folder}/c.mp4")["content"][0]["text"])
        agent.do("wait", seconds=2)
        self.assertIn(f"]({video})", agent.do("stop_recording"))
        self.assertGreater(self.seconds(video), 1.5)
        self.assertEqual(len(agent.call("screenshot", file=None)["content"]), 1)
        # A video that broke off is not called saved, and a failed start does not bring back an old one.
        agent.do("record", file=f"{self.folder}/broken.mp4")
        for pid in filter(str.isdigit, os.listdir("/proc")):
            if self.command(Path("/proc", pid)).endswith(f"{self.folder}/broken.mp4\0"):
                os.kill(int(pid), signal.SIGKILL)
        self.assertIn("broke off", agent.call("stop_recording")["content"][0]["text"])
        agent.do("record", file=f"{self.folder}/short.mp4", seconds=1)
        deadline = time.monotonic() + 20
        while any("/short.mp4" in p for p in self.processes()) and time.monotonic() < deadline:
            time.sleep(0.1)
        os.mkdir(f"{self.folder}/locked", 0o500)
        # A program that ends loses its command line a moment before it counts as ended.
        while "Already recording" in (
            answer := agent.call("record", file=f"{self.folder}/locked/f.mp4")["content"][0]["text"]
        ) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertIn("did not start", answer)
        self.assertIn("Nothing is being", agent.call("stop_recording")["content"][0]["text"])
        # A video that is still running is completed when the screen closes, and nothing keeps running.
        agent.do("record", file=f"{self.folder}/d.mp4")
        agent.do("wait", seconds=1)
        self.assertIn(f"]({self.folder}/d.mp4)", agent.do("close_screen"))
        self.assertGreater(self.seconds(f"{self.folder}/d.mp4"), 0.5)
        agent.do("record", file=f"{self.folder}/e.mp4")
        agent.end(signal.SIGKILL)
        self.assert_all_gone()

    def seconds(self, video: str) -> float:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video],
                             capture_output=True, text=True)
        self.assertEqual((out.returncode, out.stderr), (0, ""))
        return float(out.stdout)

    def test_a_bad_command_does_not_close_the_screen(self):
        agent = self.agent()
        self.assertIn("Private screen 1", agent.do("screen_info"))
        self.assertIn("null byte", agent.call("launch", command="echo \0")["content"][0]["text"])
        agent.do("launch", command=f"echo '{{home}}' > {self.folder}/said")
        deadline = time.monotonic() + 10
        while not Path(self.folder, "said").exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertEqual(Path(self.folder, "said").read_text(), "{home}\n")
        self.assertNotIn("new, empty one", agent.do("screen_info"))

    def test_write_protected_leftovers_do_not_block_the_next_screen(self):
        left = Path(self.folder, "1/cache/deep")
        left.mkdir(parents=True)
        (left / "file").write_text("x")
        os.chmod(left, 0o500)
        os.chmod(left.parent, 0o500)
        agent = self.agent()
        self.assertIn("Private screen 1", agent.do("screen_info"))
        self.assertFalse(left.parent.exists())
        agent.do("close_screen")
        self.assertNotIn("new, empty one", agent.do("screen_info"))  # it closed the old one itself

    def test_limit_and_reuse(self):
        one, two, three = self.agent(), self.agent(), self.agent()
        self.assertIn("Private screen 1", one.do("screen_info"))
        self.assertIn("Private screen 2", two.do("screen_info"))
        self.assertIn("All 2 screens are in use", three.call("screen_info")["content"][0]["text"])
        self.assertEqual(one.do("close_screen"), "closed")
        self.assertIn("Private screen 1", three.do("screen_info"))

    def test_nothing_is_left_after_any_kind_of_end(self):
        for sig in (None, signal.SIGTERM, signal.SIGKILL):
            with self.subTest(sig=sig):
                agent = self.agent()
                agent.do("open_url", url="about:blank")
                # Goes to the background twice, ignores a polite stop and restarts its child.
                agent.do("launch", command="setsid -f bash -c \"trap '' TERM HUP; "
                                           f"while :; do sleep 1; : {self.folder}/loop; done\"")
                agent.wait_for_window("about:blank")
                self.assertTrue(any("/loop" in p for p in self.processes()))
                agent.end(sig)
                self.assert_all_gone()

    def test_a_killed_host_takes_its_screen_along_and_the_agent_gets_a_new_one(self):
        agent = self.agent()
        agent.do("launch", command=f"setsid -f bash -c 'while :; do sleep 1; : {self.folder}/loop; done'")
        deadline = time.monotonic() + 10
        while not self.processes(loop=True) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertNotEqual(self.processes(loop=True), [])
        hosts = [pid for pid in filter(str.isdigit, os.listdir("/proc"))
                 if self.parent(pid) == agent.server.pid]
        self.assertEqual(len(hosts), 1)
        os.kill(int(hosts[0]), signal.SIGKILL)
        deadline = time.monotonic() + 5
        while self.processes(loop=False) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertEqual(self.processes(loop=False), [])
        # An app in the background can outlive a killed host, but not the start of the next screen.
        self.assertIn("This is a new, empty one", agent.do("screen_info"))
        self.assertEqual(self.processes(loop=True), [])

    @staticmethod
    def parent(pid: str) -> int:
        try:
            return int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
        except OSError:
            return 0

    def test_a_screen_needs_its_own_key_and_opens_no_port(self):
        agent = self.agent()
        info = agent.do("screen_info")
        env = dict(word.split("=", 1) for word in info.split() if word.startswith(("DISPLAY=", "XAUTHORITY=")))
        ask = lambda extra: subprocess.run(["xprop", "-root"], env={**os.environ, **extra}, capture_output=True, timeout=10)
        self.assertEqual(ask(env).returncode, 0)
        self.assertNotEqual(ask({**env, "XAUTHORITY": "/dev/null"}).returncode, 0)
        self.assertEqual(stat.S_IMODE(os.stat(Path(env["XAUTHORITY"]).parent).st_mode), 0o700)
        server = next(p for p in Path("/proc").glob("[0-9]*")
                      if self.command(p).startswith("Xtigervnc") and self.folder in self.command(p)
                      or f"-auth\0{env['XAUTHORITY']}" in self.command(p))
        sockets = {os.readlink(f) for f in (server / "fd").iterdir() if f.is_symlink()}
        for table in ("tcp", "tcp6"):
            with contextlib.suppress(OSError):
                for row in Path(f"/proc/net/{table}").read_text().splitlines()[1:]:
                    self.assertNotIn(f"socket:[{row.split()[9]}]", sockets)

    @staticmethod
    def command(process: Path) -> str:
        try:
            return (process / "cmdline").read_text(errors="replace")
        except OSError:
            return ""


def command_line(pid: str) -> bytes:
    with contextlib.suppress(OSError):
        return Path(f"/proc/{pid}/cmdline").read_bytes()
    return b""


class Viewer:
    """`t3-screens view ID`, used like VPSAgent does it, with a small VNC client on top."""

    def __init__(self, folder: str, screen: str) -> None:
        self.program = subprocess.Popen(
            [sys.executable, str(SCREENS), "view", screen], env={**os.environ, "T3_SCREENS_FOLDER": folder},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.notes: queue.Queue = queue.Queue()
        self.picture: queue.Queue = queue.Queue()
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self) -> None:
        out = self.program.stdout
        while len(head := out.read(5)) == 5:
            kind, length = struct.unpack(">BI", head)
            content = out.read(length)
            self.picture.put(content) if kind == 0 else self.notes.put(json.loads(content))

    def send(self, content: bytes, kind: int = 0) -> None:
        self.program.stdin.write(struct.pack(">BI", kind, len(content)) + content)
        self.program.stdin.flush()

    def ask(self, request: bytes) -> dict:
        self.send(request, kind=1)
        return self.notes.get(timeout=15)

    def start_vnc(self) -> None:
        for answer in (b"RFB 003.008\n", b"\1", b"\1"):
            self.picture.get(timeout=5)
            self.send(answer)
        self.picture.get(timeout=5)

    def key(self, code: int, *downs: bool) -> None:
        for down in downs or (True, False):
            self.send(struct.pack(">BBHI", 4, down, 0, code))

    def end(self) -> int:
        with contextlib.suppress(OSError):
            self.program.stdin.close()
        code = self.program.wait(timeout=10)
        self.reader.join(timeout=5)
        self.program.stdout.close()
        return code


@unittest.skipUnless(CAN_RUN, "needs the programs of the T3 Code image")
class ViewerTests(ScreensCase):
    def listed(self) -> dict:
        out = subprocess.run([sys.executable, str(SCREENS), "list"], capture_output=True, text=True, timeout=20,
                             env={**os.environ, "T3_SCREENS_FOLDER": self.folder})
        self.assertEqual((out.returncode, out.stderr), (0, ""))
        return json.loads(out.stdout)

    def viewer(self, screen: str) -> Viewer:
        viewer = Viewer(self.folder, screen)
        self.addCleanup(viewer.end)
        return viewer

    def agent_that_types(self) -> Agent:
        path = Path(self.folder, "page.html")
        path.write_text("""<title>loading</title><textarea autofocus style="width:600px;height:200px"
            oninput="document.title=JSON.stringify(value)"></textarea>
            <script>onload=()=>setTimeout(()=>document.title='start',200)</script>""")
        agent = self.agent()
        agent.do("open_url", url=f"file://{path}")
        agent.wait_for_window("start")
        return agent

    def test_lists_open_screens_and_never_uses_an_id_again(self):
        self.assertEqual(self.listed(), {"version": 1, "limit": 2, "screens": []})
        one, two = self.agent(), self.agent()
        one.do("screen_info")
        two.do("screen_info")
        first, second = self.listed()["screens"]
        self.assertEqual((first["screen"], second["screen"], first["folder"]), (1, 2, os.getcwd()))
        self.assertRegex(first["id"], r"^[A-Za-z0-9_-]{22}$")
        self.assertAlmostEqual(first["startedAt"], time.time(), delta=60)
        self.assertFalse(first["controlled"])

        watching = self.viewer(first["id"])
        self.assertEqual(watching.notes.get(timeout=5), {"type": "open"})
        self.assertTrue(watching.picture.get(timeout=5).startswith(b"RFB 003.008"))
        one.do("close_screen")
        self.assertEqual(watching.notes.get(timeout=5), {"type": "closed"})
        self.assertEqual(watching.program.wait(timeout=5), 0)
        # The next session gets the same number, but the old id does not lead to it.
        one.do("screen_info")
        self.assertEqual([s["screen"] for s in self.listed()["screens"]], [1, 2])
        self.assertNotIn(first["id"], [s["id"] for s in self.listed()["screens"]])
        for wrong in (first["id"], "1", "", "../1", "A" * 22):
            late = self.viewer(wrong)
            self.assertEqual(late.notes.get(timeout=5), {"type": "closed"}, wrong)
            self.assertTrue(late.picture.empty())

    def test_a_killed_host_is_not_listed_and_cannot_be_viewed(self):
        agent = self.agent()
        agent.do("screen_info")
        screen = self.listed()["screens"][0]["id"]
        hosts = [int(pid) for pid in filter(str.isdigit, os.listdir("/proc"))
                 if RealScreenTests.parent(pid) == agent.server.pid]
        self.assertEqual(len(hosts), 1)
        watching = self.viewer(screen)
        self.assertEqual(watching.notes.get(timeout=5), {"type": "open"})
        os.kill(hosts[0], signal.SIGKILL)
        self.assertEqual(watching.notes.get(timeout=5), {"type": "closed"})
        self.assertTrue(Path(self.folder, "1/session.json").exists())  # it could not clean up
        self.assertEqual(self.listed()["screens"], [])
        self.assertEqual(self.viewer(screen).notes.get(timeout=5), {"type": "closed"})

    def test_the_agent_keeps_its_hands_off_while_the_user_has_control(self):
        agent = self.agent_that_types()
        screen = self.listed()["screens"][0]["id"]
        user, other = self.viewer(screen), self.viewer(screen)
        for viewer in (user, other):
            self.assertEqual(viewer.notes.get(timeout=5), {"type": "open"})
        user.start_vnc()
        self.assertEqual(user.ask(b"take"), {"type": "control", "on": True})
        self.assertEqual(other.ask(b"take"), {"type": "control", "on": False, "problem": "in_use"})
        self.assertTrue(self.listed()["screens"][0]["controlled"])
        for name, arguments in (("click", {"x": 5, "y": 5}), ("move", {"x": 5, "y": 5}), ("scroll", {"x": 5, "y": 5}),
                                ("drag", {"x1": 5, "y1": 5, "x2": 9, "y2": 9}), ("type_text", {"text": "agent"}),
                                ("key", {"keys": "F5"}), ("launch", {"command": "true"}),
                                ("open_url", {"url": "about:blank"}), ("close_screen", {})):
            result = agent.call(name, **arguments)
            self.assertTrue(result.get("isError"), name)
            self.assertIn("Your user is using the mouse and keyboard", result["content"][0]["text"])
        self.assertFalse(agent.call("screenshot").get("isError"))
        user.key(ord("h"))
        user.key(ord("i"))
        agent.wait_for_window('"hi"')
        # Caps Lock was on at the user's side. The agent must not type in the wrong case later.
        user.key(ord("Q"))
        agent.wait_for_window('"hiQ"')
        self.assertEqual(user.ask(b"give back"), {"type": "control", "on": False})
        agent.do("type_text", text="done")
        agent.do("key", keys="x")
        agent.wait_for_window('"hiQdonex"')
        self.assertEqual(other.ask(b"take"), {"type": "control", "on": True})

    def test_control_ends_with_the_viewer_however_it_ends(self):
        agent = self.agent()
        agent.do("screen_info")
        screen = self.listed()["screens"][0]["id"]
        for how in ("input ends", "killed"):
            with self.subTest(how=how):
                user = self.viewer(screen)
                self.assertEqual(user.notes.get(timeout=5), {"type": "open"})
                self.assertEqual(user.ask(b"take"), {"type": "control", "on": True})
                self.assertTrue(agent.call("click", x=5, y=5)["isError"])
                if how == "killed":
                    user.program.kill()
                user.end()
                agent.do("click", x=5, y=5)

    def test_a_screen_does_not_close_under_a_user_who_just_got_control(self):
        agent = self.agent()
        agent.do("screen_info")
        user = self.viewer(self.listed()["screens"][0]["id"])
        self.assertEqual(user.notes.get(timeout=5), {"type": "open"})
        screens = load_screens()
        with open(f"{self.folder}/1/input.lock", "a") as other_action:  # so that closing has to wait
            screens.fcntl.flock(other_action, screens.fcntl.LOCK_EX)
            answers: list[dict] = []
            closing = threading.Thread(target=lambda: answers.append(agent.call("close_screen")))
            closing.start()
            time.sleep(0.5)
            user.send(b"take", kind=1)
            deadline = time.monotonic() + 7
            while screens.lock_free(f"{self.folder}/1/control.lock") and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(screens.lock_free(f"{self.folder}/1/control.lock"))
            self.assertEqual(answers, [])
        self.assertEqual(user.notes.get(timeout=5), {"type": "control", "on": True})
        closing.join(timeout=10)
        self.assertIn("Your user is using", answers[0]["content"][0]["text"])
        self.assertEqual(user.ask(b"give back"), {"type": "control", "on": False})
        self.assertEqual(agent.do("close_screen"), "closed")
        self.assertEqual(agent.do("close_screen"), "closed")

    def test_an_unused_screen_closes_but_not_under_a_user(self):
        screens = load_screens()
        with mock.patch.object(screens, "FOLDER", self.folder), mock.patch.object(screens, "IDLE_SECONDS", 0), \
                mock.patch.dict(os.environ, T3_SCREENS_FOLDER=self.folder):
            self.addCleanup(screens.screen.close)
            screens.screen.env()
            user = self.viewer(self.listed()["screens"][0]["id"])
            self.assertEqual(user.notes.get(timeout=5), {"type": "open"})
            # The user takes control after the first look at it, while closing waits for its turn.
            with open(f"{self.folder}/1/input.lock", "a") as other_action:
                screens.fcntl.flock(other_action, screens.fcntl.LOCK_EX)
                time.sleep(0.01)
                closing = threading.Thread(target=screens.screen.close_if_idle)
                closing.start()
                time.sleep(0.3)
                user.send(b"take", kind=1)
                deadline = time.monotonic() + 7
                while screens.lock_free(f"{self.folder}/1/control.lock") and time.monotonic() < deadline:
                    time.sleep(0.02)
            closing.join(timeout=10)
            self.assertEqual(user.notes.get(timeout=5), {"type": "control", "on": True})
            self.assertTrue(screens.screen.is_open())
            self.assertEqual(user.ask(b"give back"), {"type": "control", "on": False})
            screens.screen.used -= 1
            screens.screen.close_if_idle()
            self.assertFalse(screens.screen.is_open())
            self.assertEqual(user.notes.get(timeout=5), {"type": "closed"})

    def test_a_screen_that_hangs_delays_neither_the_list_nor_the_end_of_a_viewer(self):
        agent = self.agent()
        agent.do("screen_info")
        user = self.viewer(self.listed()["screens"][0]["id"])
        user.start_vnc()
        self.assertEqual(user.notes.get(timeout=5), {"type": "open"})
        self.assertEqual(user.ask(b"take"), {"type": "control", "on": True})
        servers = [int(pid) for pid in filter(str.isdigit, os.listdir("/proc"))
                   if f"{self.folder}/1/vnc.sock".encode() in command_line(pid)]
        self.assertEqual(len(servers), 1)
        os.kill(servers[0], signal.SIGSTOP)
        try:
            self.assertEqual(self.listed()["screens"][0]["window"], "")
            threading.Thread(target=self.flood, args=(user,), daemon=True).start()
            self.assertEqual(user.program.wait(timeout=20), 0)
            self.assertFalse(self.listed()["screens"][0]["controlled"])
        finally:
            os.kill(servers[0], signal.SIGCONT)

    @staticmethod
    def flood(user: Viewer) -> None:
        with contextlib.suppress(OSError, ValueError):
            while True:
                user.send(b"\5\0\0\5\0\5" * 10_000)

    def test_control_starts_only_after_the_agents_current_action(self):
        agent = self.agent_that_types()
        user = self.viewer(self.listed()["screens"][0]["id"])
        self.assertEqual(user.notes.get(timeout=5), {"type": "open"})
        answers: list[dict] = []
        typing = threading.Thread(target=lambda: answers.append(agent.call("type_text", text="a" * 400)))
        typing.start()
        agent_is_busy = lambda: not load_screens().lock_free(f"{self.folder}/1/input.lock")
        deadline = time.monotonic() + 5
        while not agent_is_busy() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(user.ask(b"take"), {"type": "control", "on": True})
        self.assertFalse(agent_is_busy())
        typing.join(timeout=10)
        self.assertTrue(answers[0].get("isError"), answers)
        self.assertRegex(answers[0]["content"][0]["text"], r"Only the first \d+ characters were typed")


if __name__ == "__main__":
    unittest.main()
