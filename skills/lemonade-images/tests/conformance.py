#!/usr/bin/env python3
"""Conformance and parity tests for the lemonade-images clients.

Every case in cases.json is executed against each installed client, in its own
empty working directory, against a local mock server:

    python3 skills/lemonade-images/tests/conformance.py [-v]
    python3 -m unittest discover -s skills/lemonade-images/tests -p conformance.py

The Python client (scripts/lemonade_images.py) always runs, under the
interpreter running this file. The Node.js client (scripts/lemonade_images.mjs)
runs when `node` is on PATH; without it those tests and the parity checks are
skipped, never failed. No network and no Lemonade Server is needed.

The case format is described in the "_about" list of cases.json. In short: a
case gives CLI arguments, a mock response and what must happen (exit code,
captured request, stdout, stderr, files left on disk). "Parity" asserts that
both clients produce the same request, the same stdout and the same exit code.
"""
import ast
import atexit
import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.dirname(HERE)
PY_CLIENT = os.path.join(SKILL_DIR, "scripts", "lemonade_images.py")
NODE_CLIENT = os.path.join(SKILL_DIR, "scripts", "lemonade_images.mjs")
NODE_BIN = shutil.which("node")
NO_NODE = "node is not on PATH: the Node.js client and parity checks are skipped"
BASH = shutil.which("bash")
NO_BASH = "bash is not available: the SKILL.md runtime snippet is not run"

# The usage text both clients print before "error: ..." on a usage failure.
USAGE = ("usage: lemonade_images <command> [options]\n"
         "commands: models, generate, edit, variation, upscale\n")

with open(os.path.join(HERE, "cases.json"), encoding="utf-8") as _fh:
    CASES = json.load(_fh)["cases"]

# ---------------------------------------------------------------- fixtures
# Tiny images embedded as base64 so that no binary file lives in the repository.
# "@big" keeps only the header of a 1024x1024 PNG: the clients read dimensions
# from the header and never decode pixels.


def _b64(text):
    return base64.b64decode(text)


JPEG_8X8 = _b64(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl"
    "4x9lnN+gXz/wAALCAAIAAgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQR"
    "BRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4"
    "eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEB"
    "AAA/AN2v/9k=")

PNG_1X1 = _b64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==")
PNG_2X1 = _b64("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNk+M/wn4GBgQEADAYCAIT7C4AAAAAASUVORK5CYII=")
PNG_1X2 = _b64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGNgYPj/n4mBgYEBAA0HAgFq0sgnAAAAAElFTkSuQmCC")
PNG_1024_HEADER = _b64("iVBORw0KGgoAAAANSUhEUgAABAAAAAQACAIAAADwf7zU")
PNG_8X8 = _b64("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAAAAADhZOFXAAAAEElEQVR4nGP8zwABTAwUMQBJQQEPeWDz+AAAAABJRU5ErkJggg==")
GIF_1X1 = _b64("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
PROMPT_TEXT = _b64("ICBsaW5lIG9uZSAgCiBsaW5lIHR3byAgCgo=")  # trailing whitespace the client must strip

FIXTURES = {  # token -> (file name in the fixture directory, bytes)
    "@png": ("ref.png", PNG_1X1),
    "@png2": ("ref2.png", PNG_2X1),
    "@png3": ("ref3.png", PNG_1X2),
    "@big": ("big.png", PNG_1024_HEADER),
    "@mask": ("mask.png", PNG_8X8),
    "@jpg": ("ref.jpg", JPEG_8X8),
    "@jpgmask": ("mask.jpg", JPEG_8X8),
    "@photo": ("photo.jpg", PNG_1X1),  # PNG bytes under a .jpg name
    "@gif": ("bad.gif", GIF_1X1),
    "@promptfile": ("prompt.txt", PROMPT_TEXT),
}
FIXTURE_DIR = tempfile.mkdtemp(prefix="lemonade-images-fixtures-")
atexit.register(shutil.rmtree, FIXTURE_DIR, True)
FIXTURE_PATHS = {}
for _tok, (_name, _data) in FIXTURES.items():
    _path = os.path.join(FIXTURE_DIR, _name)
    with open(_path, "wb") as _fh:
        _fh.write(_data)
    FIXTURE_PATHS[_tok] = _path

# Longest tokens first, so that "@png2" is not read as "@png" followed by "2".
# "@ts" on its own is not a token: it stays in expectations as a wildcard.
_TOKEN_RE = re.compile(
    r"@(" + "|".join(token[1:] for token in sorted(FIXTURES, key=len, reverse=True))
    + r"|url|x2000|ts0|ts1|ts2)(?![A-Za-z0-9_])")


def fixture_bytes(token):
    return FIXTURES[token][1]


def fixture_sha(token):
    return hashlib.sha256(fixture_bytes(token)).hexdigest()


PRE_FILE = b"previous content"  # what a "pre_files" entry contains
PRE_FILE_SHA = hashlib.sha256(PRE_FILE).hexdigest()


def expected_digest(token):
    """A digest expectation: a fixture token, "@pre" (a pre-created file) or hex."""
    if token in FIXTURES:
        return fixture_sha(token)
    return PRE_FILE_SHA if token == "@pre" else token


def glob_regex(pattern):
    """Regex for a pattern in which "*" stands for one or more of any character."""
    return re.compile("^" + ".+".join(re.escape(part) for part in pattern.split("*")) + "$")


def stamp(now, offset=0):
    """A UTC timestamp as the clients write it in default file names."""
    return time.strftime("%Y%m%d-%H%M%S", time.gmtime(now + offset))


def expand(text, url, now=None):
    """Resolve tokens inside a string: fixture paths, @url, @x2000, and the
    timestamps @ts0 / @ts1 / @ts2 (a UTC second and the two after it)."""
    def repl(match):
        token = match.group(0)
        if token == "@url":
            return url
        if token == "@x2000":
            return "x" * 2000
        if token.startswith("@ts"):
            return stamp(time.time() if now is None else now, int(token[3]))
        return FIXTURE_PATHS[token]
    return _TOKEN_RE.sub(repl, text)


def regex_for(text):
    """Regex for an expected string in which "@ts" stands for a UTC timestamp
    YYYYMMDD-HHMMSS; None when the string has no token."""
    pieces = re.split(r"(@ts)", text)
    if len(pieces) == 1:
        return None
    return re.compile("^" + "".join(r"\d{8}-\d{6}" if p == "@ts" else re.escape(p) for p in pieces) + "$")


def matches(want, got):
    rx = regex_for(want)
    return bool(rx.match(got)) if rx else want == got


# ---------------------------------------------------------------- mock server


class MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):  # keep the test output quiet
        pass

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        self.server.requests.append(
            {"method": self.command, "target": self.path, "headers": self.headers, "body": body})
        behavior = self.server.behavior
        if behavior.get("hang"):
            time.sleep(60)  # a daemon thread: the client gives up long before this ends
            return
        if behavior.get("delay"):
            time.sleep(behavior["delay"])
        status, payload = self.server.respond(behavior)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _handle
    do_POST = _handle


class MockServer(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False  # never wait for a hung handler at shutdown

    def __init__(self, behavior):
        self.behavior = behavior
        self.requests = []
        super().__init__(("127.0.0.1", 0), MockHandler)

    @property
    def url(self):
        return "http://127.0.0.1:%d" % self.server_address[1]

    def start(self):
        # A short poll interval keeps shutdown() fast: the default of 0.5 s would
        # otherwise be paid once per case.
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def stop(self):
        self.shutdown()
        self.server_close()

    def respond(self, behavior):
        status = behavior.get("status", 200)
        if "images" in behavior:
            data = [{"b64_json": base64.b64encode(fixture_bytes(t)).decode()} for t in behavior["images"]]
            return status, json.dumps({"created": 1700000000, "data": data, "output_format": "png"}).encode()
        if "json" in behavior:
            return status, json.dumps(behavior["json"]).encode()
        if "raw_json" in behavior:
            return status, behavior["raw_json"].encode()
        if "body" in behavior:
            return status, behavior["body"].encode()
        if "body_repeat" in behavior:
            text, count = behavior["body_repeat"]
            return status, (text * count).encode()
        raise ValueError("mock needs images, json, raw_json, body or body_repeat")


def closed_port_url(host="127.0.0.1"):
    """A URL nobody listens on: the port is taken and released at once."""
    sock = socket.socket()
    sock.bind((host, 0))
    port = sock.getsockname()[1]
    sock.close()
    return "http://%s:%d" % (host, port)


# ---------------------------------------------------------------- running a client


def client_command(runtime):
    if runtime == "python":
        script = PY_CLIENT
    else:
        if not NODE_BIN:
            raise AssertionError(NO_NODE)
        script = NODE_CLIENT
    if not os.path.isfile(script):
        raise AssertionError("client script not found: %s" % script)
    return [sys.executable, script] if runtime == "python" else [NODE_BIN, script]


def run_case(case, runtime):
    """Run one case with one client and return everything the checks need."""
    mock = None
    if case["mock"].get("refused"):
        url = closed_port_url("localhost" if case["mock"]["refused"] == "localhost" else "127.0.0.1")
    else:
        mock = MockServer(case["mock"])
        mock.start()
        url = mock.url
    cwd = tempfile.mkdtemp(prefix="lemonade-images-run-")
    now = time.time()  # the instant the @ts0 / @ts1 / @ts2 tokens count from
    try:
        for name in case.get("pre_files", []):
            with open(os.path.join(cwd, expand(name, url, now)), "wb") as fh:
                fh.write(PRE_FILE)
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": os.environ.get("HOME") or tempfile.gettempdir(),
            "LEMONADE_URL": url,
        }
        for key, value in (case.get("env") or {}).items():
            env[key] = expand(value, url, now)
        argv = [expand(arg, url, now) for arg in case["args"]]
        proc = subprocess.run(client_command(runtime) + argv, cwd=cwd, env=env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
        files = []
        for root, _dirs, names in os.walk(cwd):
            for name in names:
                full = os.path.join(root, name)
                with open(full, "rb") as fh:
                    digest = hashlib.sha256(fh.read()).hexdigest()
                files.append((os.path.relpath(full, cwd).replace(os.sep, "/"), digest))
        return {
            "exit": proc.returncode,
            "stdout": proc.stdout.decode("utf-8", "replace"),
            "stderr": proc.stderr.decode("utf-8", "replace"),
            "files": sorted(files),
            "requests": list(mock.requests) if mock else [],
            "cwd": cwd,
            "url": url,
            "now": now,
        }
    finally:
        shutil.rmtree(cwd, True)
        if mock:
            mock.stop()


_RESULTS = {}


def execute(case, runtime):
    """Run a (case, runtime) pair once; conformance and parity share the run."""
    key = (case["name"], runtime)
    if key not in _RESULTS:
        _RESULTS[key] = run_case(case, runtime)
    return _RESULTS[key]


# ---------------------------------------------------------------- normalizing requests


def parse_multipart(body, boundary):
    delimiter = b"--" + boundary.encode("utf-8")
    parts = []
    for chunk in body.split(delimiter)[1:]:
        if chunk in (b"--", b"--\r\n"):
            break
        if not chunk.startswith(b"\r\n") or not chunk.endswith(b"\r\n"):
            raise AssertionError("malformed multipart part near %r" % chunk[:40])
        head, _sep, data = chunk[2:-2].partition(b"\r\n\r\n")
        headers = {}
        for line in head.split(b"\r\n"):
            name, _sep, value = line.decode("utf-8", "replace").partition(":")
            headers[name.strip().lower()] = value.strip()
        disposition = headers.get("content-disposition", "")
        name = re.search(r'name="([^"]*)"', disposition)
        filename = re.search(r'filename="([^"]*)"', disposition)
        part = {"name": name.group(1) if name else None}
        if filename:
            part["filename"] = filename.group(1)
            part["type"] = headers.get("content-type")
            part["sha256"] = hashlib.sha256(data).hexdigest()
            part["size"] = len(data)
        else:
            part["value"] = data.decode("utf-8", "replace")
        parts.append(part)
    return parts


def normalize_request(req):
    """The request as a comparable value; file content becomes a digest."""
    headers = {k.lower(): v for k, v in req["headers"].items()}
    path, _sep, query = req["target"].partition("?")
    out = {"method": req["method"], "path": path, "query": query or None,
           "auth": headers.get("authorization")}
    ctype = headers.get("content-type", "")
    if ctype.startswith("application/json"):
        out["json"] = json.loads(req["body"].decode("utf-8"))
        out["raw_body"] = req["body"]
    elif ctype.startswith("multipart/form-data"):
        found = re.search(r'boundary=("([^"]+)"|[^;]+)', ctype)
        if not found:
            raise AssertionError("multipart request without boundary")
        out["multipart"] = parse_multipart(req["body"], (found.group(2) or found.group(1)).strip())
    else:
        out["content_type"] = ctype
        out["raw_body"] = req["body"]
    return out


# ---------------------------------------------------------------- comparisons


def deep_match(expected, actual):
    """JSON equality where 1 and 1.0 are the same number but true is not 1."""
    if isinstance(expected, dict):
        return (isinstance(actual, dict) and set(expected) == set(actual)
                and all(deep_match(v, actual[k]) for k, v in expected.items()))
    if isinstance(expected, list):
        return (isinstance(actual, list) and len(expected) == len(actual)
                and all(deep_match(e, a) for e, a in zip(expected, actual)))
    if isinstance(expected, bool) or isinstance(actual, bool):
        return expected is actual
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
        return expected == actual
    return expected == actual


def match_json(expected, actual, cwd):
    """deep_match, plus "@out:<relative path>" strings matched against cwd and
    "@b64:<fixture>" strings matched against the fixture's base64 text."""
    if isinstance(expected, str) and expected.startswith("@out:"):
        return isinstance(actual, str) and matches(os.path.join(cwd, expected[5:]), actual)
    if isinstance(expected, str) and expected.startswith("@b64:") and expected[5:] in FIXTURES:
        return actual == base64.b64encode(fixture_bytes(expected[5:])).decode()
    if isinstance(expected, dict):
        return (isinstance(actual, dict) and set(expected) == set(actual)
                and all(match_json(v, actual[k], cwd) for k, v in expected.items()))
    if isinstance(expected, list):
        return (isinstance(actual, list) and len(expected) == len(actual)
                and all(match_json(e, a, cwd) for e, a in zip(expected, actual)))
    return deep_match(expected, actual)


def show(value, cwd):
    """JSON for messages, with the working directory folded into "@cwd" and
    raw bodies (bytes) reduced to their size."""
    def plain(item):
        if isinstance(item, bytes):
            return "<%d bytes>" % len(item)
        raise TypeError(type(item))
    return json.dumps(value, indent=2, ensure_ascii=False, default=plain).replace(cwd, "@cwd")


# ---------------------------------------------------------------- the checks


def check_behavior(test, case, runtime):
    """Everything one client must do for one case."""
    exp = case["expect"]
    res = execute(case, runtime)
    cwd, url, now = res["cwd"], res["url"], res["now"]
    where = "[%s] %s" % (runtime, case["name"])

    # 1. exit code
    test.assertEqual(res["exit"], exp["exit"], "%s: exit code\nstderr:\n%s" % (where, res["stderr"]))

    # 2. stdout
    test.assertNotIn("\r", res["stdout"], where + ": stdout contains a carriage return")
    if "stdout" in exp:
        want_lines = [os.path.join(cwd, line[5:]) if line.startswith("@out:") else expand(line, url, now)
                      for line in exp["stdout"]]
        got_lines = res["stdout"].split("\n")
        if want_lines:
            test.assertEqual(len(got_lines), len(want_lines) + 1,
                             "%s: stdout lines\n%s" % (where, res["stdout"]))
            for got, want in zip(got_lines, want_lines):
                test.assertTrue(matches(want, got), "%s: stdout line\nexpected: %s\ngot:      %s" % (where, want, got))
        else:
            test.assertEqual(res["stdout"], "", where + ": stdout must be empty")
    if "stdout_json" in exp:
        try:
            parsed = json.loads(res["stdout"])
        except ValueError:
            test.fail("%s: stdout is not JSON:\n%s" % (where, res["stdout"]))
        test.assertTrue(match_json(exp["stdout_json"], parsed, cwd),
                        "%s: stdout JSON\nexpected:\n%s\nactual:\n%s" % (
                            where, json.dumps(exp["stdout_json"], indent=2), show(parsed, cwd)))
        test.assertEqual(res["stdout"], json.dumps(parsed, indent=2, ensure_ascii=False) + "\n",
                         where + ": JSON output must be pretty-printed with two-space indent")
    for text in exp.get("stdout_contains", []):
        test.assertIn(text, res["stdout"], "%s: stdout must contain %r" % (where, text))
    for text in exp.get("stdout_not_contains", []):
        test.assertNotIn(text, res["stdout"], "%s: stdout must not contain %r" % (where, text))
    if exp["exit"] != 0:
        test.assertEqual(res["stdout"], "", where + ": stdout must stay empty on failure")

    # 3. stderr
    if "error" in exp:
        test.assertEqual(res["stderr"], USAGE + "error: " + expand(exp["error"], url, now) + "\n",
                         "%s: usage error text" % where)
    if "stderr" in exp:
        test.assertEqual(res["stderr"], expand(exp["stderr"], url, now) + "\n", "%s: stderr" % where)
    if "stderr_prefix" in exp:
        prefix = expand(exp["stderr_prefix"], url, now)
        test.assertTrue(res["stderr"].startswith(prefix),
                        "%s: stderr must start with %r, got:\n%s" % (where, prefix, res["stderr"]))
    if "stderr_glob" in exp:
        # "*" must match at least one character: an empty reason cannot pass.
        pattern = glob_regex(expand(exp["stderr_glob"], url, now))
        test.assertTrue(pattern.match(res["stderr"].rstrip("\n")),
                        "%s: stderr must match %r, got:\n%s" % (where, exp["stderr_glob"], res["stderr"]))

    # 4. the request that arrived
    requests = [normalize_request(r) for r in res["requests"]]
    want = exp.get("request")
    if want is None:
        if "request" in exp or exp["exit"] == 2 or case["mock"].get("refused"):
            test.assertEqual(requests, [], "%s: no request may be sent, got %s" % (where, show(requests, cwd)))
        else:
            test.assertEqual(len(requests), 1,
                             "%s: exactly one request expected before the failure, got %d" % (where, len(requests)))
    else:
        test.assertEqual(len(requests), 1, "%s: exactly one request expected, got %d" % (where, len(requests)))
        if requests:
            got = requests[0]
            for key, value in want.items():
                if key == "json":
                    test.assertTrue(match_json(value, got.get("json"), cwd),
                                    "%s: JSON body\nexpected:\n%s\nactual:\n%s" % (
                                        where, json.dumps(value, indent=2), json.dumps(got.get("json"), indent=2)))
                elif key == "multipart":
                    parts = got.get("multipart")
                    test.assertIsInstance(parts, list, where + ": request is not multipart")
                    test.assertEqual(len(parts or []), len(value),
                                     "%s: multipart part count\nactual:\n%s" % (where, show(parts, cwd)))
                    for index, (want_part, got_part) in enumerate(zip(value, parts or [])):
                        for pkey, pval in want_part.items():
                            test.assertIn(pkey, got_part, "%s: part %d has no %s" % (where, index, pkey))
                            expected_val = fixture_sha(pval) if (pkey == "sha256" and pval in FIXTURES) else pval
                            test.assertEqual(got_part[pkey], expected_val,
                                             "%s: multipart part %d, %s" % (where, index, pkey))
                elif key == "body_contains":
                    body = got.get("raw_body", b"").decode("utf-8", "replace")
                    for text in value:
                        test.assertIn(text, body, "%s: request body must contain %r" % (where, text))
                else:
                    test.assertEqual(got.get(key), value, "%s: request %s" % (where, key))

    # 5. files left behind: exactly the expected ones, with the expected content
    remaining = dict(res["files"])
    for wanted in exp.get("files", []):
        full = os.path.join(cwd, expand(wanted["name"], url, now))
        hits = [name for name in remaining if matches(full, os.path.join(cwd, name))]
        test.assertEqual(len(hits), 1, "%s: expected file %s, found %s" % (where, wanted["name"], sorted(remaining)))
        if len(hits) == 1:
            test.assertEqual(remaining.pop(hits[0]), expected_digest(wanted["sha256"]),
                             "%s: content of %s" % (where, hits[0]))
    test.assertEqual(sorted(remaining), [], "%s: unexpected files left behind" % where)


_TIMESTAMP = re.compile(r"\d{8}-\d{6}")


def mask(text, cwd):
    """stdout for comparison between runtimes: the working directory becomes
    "@cwd" and the wall-clock timestamp inside default file names becomes
    "@ts". Each client's own conformance check already pins that format; the
    two executions of a case may legitimately fall into different seconds."""
    return _TIMESTAMP.sub("@ts", text.replace(cwd, "@cwd"))


def check_parity(test, case):
    """Both clients must be indistinguishable for this case."""
    exp = case["expect"]
    py = execute(case, "python")
    js = execute(case, "node")
    where = "[parity] %s" % case["name"]
    test.assertEqual(py["exit"], js["exit"], where + ": exit codes differ")
    test.assertEqual(mask(py["stdout"], py["cwd"]), mask(js["stdout"], js["cwd"]),
                     where + ": stdout differs")
    # Where a case allows text that differs (a glob), both clients must still
    # print the same fixed part.
    common = exp.get("stderr_prefix")
    if common is None and "stderr_glob" in exp:
        common = exp["stderr_glob"].split("*")[0]
    if common is not None:
        test.assertTrue(py["stderr"].startswith(expand(common, py["url"], py["now"]))
                        and js["stderr"].startswith(expand(common, js["url"], js["now"])),
                        where + ": both clients must report the same failure")
    else:
        # Each run has its own mock URL, so fold it away before comparing.
        test.assertEqual(py["stderr"].replace(py["url"], "@url"), js["stderr"].replace(js["url"], "@url"),
                         where + ": stderr differs")
    # The order in which files are found is not something a client decides: compare as sets.
    test.assertEqual(sorted((mask(name, py["cwd"]), digest) for name, digest in py["files"]),
                     sorted((mask(name, js["cwd"]), digest) for name, digest in js["files"]),
                     where + ": files left behind differ")
    py_req = [normalize_request(r) for r in py["requests"]]
    js_req = [normalize_request(r) for r in js["requests"]]
    if py_req and js_req and "raw_body" in py_req[0] and "json" in py_req[0]:
        test.assertEqual(py_req[0]["raw_body"], js_req[0].get("raw_body"),
                         where + ": JSON request bodies differ byte for byte")
    test.assertTrue(deep_match(py_req, js_req), "%s: requests differ\npython:\n%s\nnode:\n%s" % (
        where, show(py_req, py["cwd"]), show(js_req, js["cwd"])))


# ---------------------------------------------------------------- checks beyond the case file

def load_python_client():
    """The Python client as a module, for checks that are easier directly than
    through a subprocess (its __main__ guard keeps main() from running)."""
    spec = importlib.util.spec_from_file_location("lemonade_images_client", PY_CLIENT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _InternalsBase(unittest.TestCase):
    maxDiff = None


class PythonClientInternals(_InternalsBase):
    """Configuration defaults, failure reasons and imports of the Python client."""

    KEYS = ("LEMONADE_URL", "LEMONADE_API_KEY", "LEMONADE_TIMEOUT")

    def setUp(self):
        self.client = load_python_client()
        self.saved = {key: os.environ.get(key) for key in self.KEYS}
        for key in self.KEYS:
            os.environ.pop(key, None)

    def tearDown(self):
        for key, value in self.saved.items():
            if value is not None:
                os.environ[key] = value

    def test_configuration_defaults(self):
        client = self.client
        equal = self.assertEqual
        # The rejected values below print a usage error; keep it out of the test output.
        with contextlib.redirect_stderr(io.StringIO()):
            equal((client.DEFAULT_URL, client.DEFAULT_TIMEOUT), ("http://localhost:13305", 1200.0))
            client.load_config()
            equal((client.BASE, client.TIMEOUT, client.KEY), ("http://localhost:13305", 1200.0, ""))
            os.environ.update(LEMONADE_URL=" http://example.invalid/// ", LEMONADE_API_KEY=" k ",
                              LEMONADE_TIMEOUT=" 2.5 ")
            client.load_config()
            equal((client.BASE, client.KEY, client.TIMEOUT), ("http://example.invalid", "k", 2.5))
            for bad in ("abc", "0", "0.00001", "1e300"):
                os.environ["LEMONADE_TIMEOUT"] = bad
                with self.assertRaises(SystemExit) as raised:
                    client.load_config()
                equal(raised.exception.code, 2)
            os.environ["LEMONADE_TIMEOUT"] = ""  # an empty value means the default
            client.load_config()
            equal(client.TIMEOUT, 1200.0)

    def test_connection_failures_are_described_in_plain_words(self):
        reason = self.client.reason_text
        self.assertEqual(reason(ConnectionRefusedError(111, "Connection refused")), "connection refused")
        self.assertEqual(reason(socket.gaierror(-2, "Name or service not known")), "host not found")
        self.assertEqual(reason(TimeoutError("timed out")), "timed out")
        self.assertEqual(reason("odd reason"), "odd reason")

    def test_python_client_imports_only_the_standard_library(self):
        stdlib = getattr(sys, "stdlib_module_names", None)
        if stdlib is None:
            self.skipTest("sys.stdlib_module_names needs Python 3.10 or later")
        imported = set()
        with open(PY_CLIENT, encoding="utf-8") as handle:
            tree = ast.parse(handle.read())
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        self.assertEqual(sorted(name for name in imported if name not in stdlib), [])


@unittest.skipUnless(BASH, NO_BASH)
class RuntimeSelection(_InternalsBase):
    """The runtime-selection snippet of SKILL.md, run exactly as written."""

    PYTHON = "LM=python3 /skill/dir/scripts/lemonade_images.py"
    NODE = "LM=node /skill/dir/scripts/lemonade_images.mjs"

    @classmethod
    def setUpClass(cls):
        with open(os.path.join(SKILL_DIR, "SKILL.md"), encoding="utf-8") as handle:
            text = handle.read()
        start = text.index("```bash", text.index("## 1. Pick the runtime")) + len("```bash")
        cls.snippet = text[start:text.index("```", start)]
        cls.home = tempfile.mkdtemp(prefix="lemonade-images-snippet-")
        cls.only_python = cls.fake_bin("python3")
        cls.only_node = cls.fake_bin("node")
        cls.both = cls.fake_bin("python3", "node")
        cls.none = cls.fake_bin()

    @classmethod
    def fake_bin(cls, *names):
        """A directory holding an executable stub for each name. The snippet only
        asks whether a command exists; it never runs it."""
        folder = os.path.join(cls.home, "-".join(names) or "none")
        os.mkdir(folder)
        for name in names:
            path = os.path.join(folder, name)
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("#!/bin/sh\nexit 0\n")
            os.chmod(path, 0o755)
        return folder

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.home, True)

    def select(self, path, **env):
        """What the snippet sets LM to under this PATH: (stdout, stderr)."""
        script = "SKILL_DIR=/skill/dir\n" + self.snippet + '\necho "LM=${LM[*]-<unset>}"\n'
        result = subprocess.run([BASH, "-c", script], env={"PATH": path, **env},
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        return result.stdout.strip(), result.stderr.strip()

    def test_python_first_then_node(self):
        self.assertEqual(self.select(self.only_python)[0], self.PYTHON)
        self.assertEqual(self.select(self.only_node)[0], self.NODE)
        self.assertEqual(self.select(self.both)[0], self.PYTHON)

    def test_override_is_honored(self):
        self.assertEqual(self.select(self.both, LEMONADE_SKILL_RUNTIME="node")[0], self.NODE)
        self.assertEqual(self.select(self.both, LEMONADE_SKILL_RUNTIME="python")[0], self.PYTHON)

    def test_an_override_naming_an_absent_runtime_never_falls_back(self):
        self.assertEqual(self.select(self.only_python, LEMONADE_SKILL_RUNTIME="node"),
                         ("LM=<unset>", "LEMONADE_SKILL_RUNTIME=node but node is not installed"))
        self.assertEqual(self.select(self.only_node, LEMONADE_SKILL_RUNTIME="python"),
                         ("LM=<unset>", "LEMONADE_SKILL_RUNTIME=python but python3 is not installed"))

    def test_without_any_runtime_it_says_what_it_needs(self):
        self.assertEqual(self.select(self.none),
                         ("LM=<unset>", "lemonade-images needs Python 3.8+ or Node.js 18+ (LEMONADE_SKILL_RUNTIME='')"))
        self.assertEqual(self.select(self.both, LEMONADE_SKILL_RUNTIME="ruby"),
                         ("LM=<unset>", "lemonade-images needs Python 3.8+ or Node.js 18+ (LEMONADE_SKILL_RUNTIME='ruby')"))


# ---------------------------------------------------------------- test suites


class _Base(unittest.TestCase):
    maxDiff = None


class PythonConformance(_Base):
    """scripts/lemonade_images.py against the shared cases."""


@unittest.skipUnless(NODE_BIN, NO_NODE)
class NodeConformance(_Base):
    """scripts/lemonade_images.mjs against the same cases."""


@unittest.skipUnless(NODE_BIN, NO_NODE)
class Parity(_Base):
    """Both clients, same cases: same request, same output, same exit code."""


def _add_case_tests(cls, check):
    for case in CASES:
        def method(self, case=case):
            check(self, case)
        method.__name__ = "test_" + re.sub(r"\W", "_", case["name"])
        setattr(cls, method.__name__, method)


_add_case_tests(PythonConformance, lambda t, c: check_behavior(t, c, "python"))
_add_case_tests(NodeConformance, lambda t, c: check_behavior(t, c, "node"))
_add_case_tests(Parity, check_parity)

if __name__ == "__main__":
    unittest.main()
