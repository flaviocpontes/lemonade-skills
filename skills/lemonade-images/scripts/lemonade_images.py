#!/usr/bin/env python3
"""lemonade_images.py - single-file client for Lemonade Server's image API.

Needs only the Python standard library (3.8+). scripts/lemonade_images.mjs is
its Node.js twin; the two behave identically, which tests/conformance.py checks.

  lemonade_images.py models [--all] [--json]
  lemonade_images.py generate --model ID (--prompt TEXT | --prompt-file FILE)
                              [--size WxH] [--steps N] [--cfg X] [--seed S] [--n K]
                              [--out FILE | --out-dir DIR] [--json]
  lemonade_images.py edit     (same options as generate) --image FILE [--image FILE ...] [--mask FILE]
  lemonade_images.py variation --model ID --image FILE [--size WxH] [--n K] [--out FILE | --out-dir DIR] [--json]
  lemonade_images.py upscale  --model ID --image FILE [--out FILE | --out-dir DIR] [--json]

Configuration comes from the environment:
  LEMONADE_URL       base URL of the server       (default http://localhost:13305)
  LEMONADE_API_KEY   sent as a Bearer token       (default: none)
  LEMONADE_TIMEOUT   seconds to wait per request  (default 1200; a model loads on first use)

Output: one absolute path per image on stdout, or a single JSON object with
--json. Errors go to stderr as "ERROR: ...". Exit codes: 0 success, 1 runtime
or server error, 2 usage or validation error (nothing is sent in that case).
"""
import argparse
import base64
import binascii
import errno
import json
import math
import os
import re
import socket
import struct
import sys
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

VERSION = "1.0"
DEFAULT_URL = "http://localhost:13305"
DEFAULT_TIMEOUT = 1200.0
COMMANDS = ("models", "generate", "edit", "variation", "upscale")
IMAGE_LABELS = ("image", "edit", "upscaling")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
JPEG_SIGNATURE = b"\xff\xd8\xff"
USAGE = ("usage: lemonade_images <command> [options]\n"
         "commands: models, generate, edit, variation, upscale")
NUMBER = r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?"
# Numbers are accepted only where both runtimes write them identically: integers
# up to 2^53 - 1, and fractions from 0.0001 up (below that Python switches to
# exponent notation and Node.js does not).
MAX_SAFE = 9007199254740991
SMALLEST_FRACTION = 0.0001
MODEL_REQUIRED = "--model is required; list model ids with: lemonade_images models"
USER_AGENT = "lemonade-images/" + VERSION + " (python)"

BASE = DEFAULT_URL
KEY = ""
TIMEOUT = DEFAULT_TIMEOUT


# ---------------------------------------------------------------- output and failures

def say(text):
    sys.stdout.write(text + "\n")


def fail(message):
    """Runtime, server or network failure: exit 1."""
    sys.stderr.write("ERROR: %s\n" % message)
    sys.exit(1)


def usage_error(message):
    """Usage or validation failure: exit 2, before anything is sent."""
    sys.stderr.write(USAGE + "\nerror: %s\n" % message)
    sys.exit(2)


# ---------------------------------------------------------------- numbers and JSON

def num_str(value):
    """Write 1.0 and 1 the same way, as the Node.js client does."""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return str(value)


def canon(value):
    """Server JSON made to serialize exactly like JavaScript's JSON.stringify:
    a float that is a whole number becomes an integer (0.0 is written 0)."""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {key: canon(item) for key, item in value.items()}
    if isinstance(value, list):
        return [canon(item) for item in value]
    return value


def compact(obj):
    return json.dumps(canon(obj), ensure_ascii=False, separators=(",", ":"))


def pretty(obj):
    return json.dumps(canon(obj), ensure_ascii=False, indent=2)


# ---------------------------------------------------------------- argument types

def quoted(text):
    return "'%s'" % text


def int_value(text):
    if not re.fullmatch(r"[+-]?\d+", text):
        raise argparse.ArgumentTypeError("invalid int value: %s" % quoted(text))
    value = int(text)
    if not -MAX_SAFE <= value <= MAX_SAFE:
        raise argparse.ArgumentTypeError("must be between -%d and %d" % (MAX_SAFE, MAX_SAFE))
    return value


def steps_value(text):
    value = int_value(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return value


def n_value(text):
    value = int_value(text)
    if not 1 <= value <= 10:
        raise argparse.ArgumentTypeError("must be between 1 and 10")
    return value


def cfg_value(text):
    if not re.fullmatch(NUMBER, text):
        raise argparse.ArgumentTypeError("invalid float value: %s" % quoted(text))
    value = float(text)
    if not math.isfinite(value) or value < SMALLEST_FRACTION:
        raise argparse.ArgumentTypeError("must be %s or more" % num_str(SMALLEST_FRACTION))
    if value > MAX_SAFE:
        raise argparse.ArgumentTypeError("must be %d or less" % MAX_SAFE)
    return value


def size_value(text):
    if not re.fullmatch(r"[1-9]\d*x[1-9]\d*", text):
        raise argparse.ArgumentTypeError("invalid size value: %s" % quoted(text))
    return text


# ---------------------------------------------------------------- the grammar

class Parser(argparse.ArgumentParser):
    """argparse, with every usage failure reported through usage_error()."""

    def error(self, message):
        usage_error(message)


HELP = {
    "models": "list the models that can generate, edit or upscale images",
    "generate": "create an image from a text prompt",
    "edit": "edit reference images as a prompt describes (repeat --image, in prompt order)",
    "variation": "render a new take on one image (no prompt, no seed)",
    "upscale": "enlarge one image with an upscaling model",
}


def build_parser():
    parser = Parser(prog="lemonade_images", allow_abbrev=False,
                    description="Client for Lemonade Server's image API. Configuration: "
                                "LEMONADE_URL, LEMONADE_API_KEY, LEMONADE_TIMEOUT.")
    sub = parser.add_subparsers(dest="command", metavar="command", parser_class=Parser)

    models = sub.add_parser("models", help=HELP["models"], allow_abbrev=False)
    models.add_argument("--all", action="store_true", help="also list models that are not downloaded")
    models.add_argument("--json", action="store_true", help="print a JSON array instead of one line per model")

    for name in ("generate", "edit", "variation", "upscale"):
        # allow_abbrev is not inherited from the root parser. Without it argparse
        # would take "--mod" for "--model", which the Node.js client rejects.
        # --model, --image and the prompt pair are not argparse-required: they are
        # checked after parsing (check_required), so that a missing --model can say
        # where model ids come from.
        cmd = sub.add_parser(name, help=HELP[name], allow_abbrev=False)
        cmd.add_argument("--model", metavar="ID",
                         help="model id, taken from the models command (required)")
        if name in ("generate", "edit"):
            prompt = cmd.add_mutually_exclusive_group()
            prompt.add_argument("--prompt", metavar="TEXT", help="what to generate or change")
            prompt.add_argument("--prompt-file", metavar="FILE",
                                help="read the prompt from a UTF-8 file (long prompts)")
        if name in ("generate", "edit", "variation"):
            cmd.add_argument("--size", type=size_value, metavar="WxH",
                             help="output size; omitted, the server decides")
            cmd.add_argument("--n", type=n_value, metavar="K", help="number of images, 1 to 10")
        if name in ("generate", "edit"):
            cmd.add_argument("--steps", type=steps_value, metavar="N", help="denoising steps")
            cmd.add_argument("--cfg", type=cfg_value, metavar="X", help="guidance scale")
            cmd.add_argument("--seed", type=int_value, metavar="S", help="seed; omitted, the server picks")
        if name != "generate":
            cmd.add_argument("--image", action="append", metavar="FILE",
                             help="PNG or JPEG image; " + ("repeat for several references" if name == "edit"
                                                           else "exactly one is required"))
        if name == "edit":
            cmd.add_argument("--mask", metavar="FILE", help="PNG mask: white is edited, black is kept")
        where = cmd.add_mutually_exclusive_group()
        where.add_argument("--out", metavar="FILE", help="write the image to this exact path")
        where.add_argument("--out-dir", metavar="DIR", default=".",
                           help="write auto-named images here (default: current directory)")
        cmd.add_argument("--json", action="store_true", help="print a JSON object instead of paths")
    return parser


# ---------------------------------------------------------------- configuration

def load_config():
    global BASE, KEY, TIMEOUT
    raw_url = os.environ.get("LEMONADE_URL", "").strip()
    BASE = (raw_url or DEFAULT_URL).rstrip("/")
    if not (BASE.startswith("http://") or BASE.startswith("https://")):
        usage_error("LEMONADE_URL must be an http:// or https:// URL, got %s" % quoted(raw_url))
    raw_timeout = os.environ.get("LEMONADE_TIMEOUT", "").strip()
    TIMEOUT = DEFAULT_TIMEOUT
    if raw_timeout:
        TIMEOUT = float(raw_timeout) if re.fullmatch(NUMBER, raw_timeout) else float("nan")
        if not SMALLEST_FRACTION <= TIMEOUT <= MAX_SAFE:
            usage_error("LEMONADE_TIMEOUT must be between %s and %d seconds, got %s"
                        % (num_str(SMALLEST_FRACTION), MAX_SAFE, quoted(raw_timeout)))
    KEY = os.environ.get("LEMONADE_API_KEY", "").strip()


# ---------------------------------------------------------------- HTTP

def reason_text(error):
    """Why a connection failed, in the words both clients use, whatever the
    operating system or runtime calls it."""
    if isinstance(error, socket.gaierror):
        return "name resolution failed" if error.errno == socket.EAI_AGAIN else "host not found"
    if isinstance(error, OSError) and error.errno is not None:
        known = {errno.ECONNREFUSED: "connection refused", errno.ECONNRESET: "connection reset",
                 errno.ECONNABORTED: "connection aborted", errno.EHOSTUNREACH: "no route to host",
                 errno.ENETUNREACH: "network unreachable"}
        if error.errno in known:
            return known[error.errno]
    return str(error)


def request(method, path, body=None, content_type=None, query=None):
    """Returns (status, body bytes); a non-2xx status is returned, not raised."""
    url = BASE + path + ("?" + query if query else "")
    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    if KEY:
        headers["Authorization"] = "Bearer " + KEY
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()
    except (socket.timeout, TimeoutError):
        fail("timeout after %s s waiting for %s %s on %s" % (num_str(TIMEOUT), method, path, BASE))
    except urllib.error.URLError as err:
        if isinstance(err.reason, (socket.timeout, TimeoutError)):
            fail("timeout after %s s waiting for %s %s on %s" % (num_str(TIMEOUT), method, path, BASE))
        fail("cannot reach %s: %s" % (BASE, reason_text(err.reason if err.reason is not None else err)))
    except OSError as err:
        fail("cannot reach %s: %s" % (BASE, reason_text(err)))


def call_json(method, path, **kwargs):
    status, data = request(method, path, **kwargs)
    text = data.decode("utf-8", "replace")
    if not 200 <= status < 300:
        fail("%s %s %s: %s" % (status, method, path, text[:2000]))
    try:
        return json.loads(text)
    except ValueError:
        fail("response was not JSON")


# ---------------------------------------------------------------- files

def image_type(data):
    if data.startswith(PNG_SIGNATURE):
        return "image/png"
    if data.startswith(JPEG_SIGNATURE):
        return "image/jpeg"
    return None


def read_image(option, path, mask=False):
    """Read a reference or mask file; exit 2 unless it exists and has the right type."""
    if not os.path.isfile(path):
        usage_error("%s file not found: %s" % (option, path))
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError:
        usage_error("%s file cannot be read: %s" % (option, path))
    kind = image_type(data)
    if mask and kind != "image/png":
        usage_error("--mask must be a PNG: %s" % path)
    if not mask and kind is None:
        usage_error("--image must be a PNG or JPEG; convert it first: %s" % path)
    return data, kind


def png_size(data):
    """(width, height) from the PNG header, or (None, None)."""
    if len(data) >= 24 and data[:8] == PNG_SIGNATURE and data[12:16] == b"IHDR":
        return struct.unpack(">II", data[16:24])
    return None, None


def write_images(images, command, out, out_dir):
    """Write every image; returns [(absolute path, bytes)]. Nothing is written
    unless all images could be decoded (they are decoded before this runs)."""
    written = []
    if out:
        target = os.path.abspath(out)
        parent = os.path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(images[0])
        written.append((target, images[0]))
        return written
    folder = os.path.abspath(out_dir or ".")
    os.makedirs(folder, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    for index, data in enumerate(images, 1):
        candidate = index
        while True:  # the next free index keeps names unique even within one second
            target = os.path.join(folder, "lemonade-%s-%s-%d.png" % (command, stamp, candidate))
            try:
                with open(target, "xb") as handle:
                    handle.write(data)
                break
            except FileExistsError:
                candidate += 1
        written.append((os.path.abspath(target), data))
    return written


# ---------------------------------------------------------------- requests

def response_images(payload):
    """Decode every image of a generation-style response, or exit 1."""
    entries = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(entries, list) or not entries:
        fail("response held no usable image")
    images = []
    for entry in entries:
        text = entry.get("b64_json") if isinstance(entry, dict) else None
        try:
            data = base64.b64decode(text, validate=True) if isinstance(text, str) else None
        except (binascii.Error, ValueError):
            data = None
        if not data:
            fail("response held no usable image")
        images.append(data)
    return images


def multipart(fields, files):
    """fields: [(name, value)]; files: [(name, filename, content type, bytes)].
    Returns (body, boundary)."""
    boundary = "lemonadeimages" + uuid.uuid4().hex
    chunks = []
    for name, value in fields:
        chunks.append(('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n' % (boundary, name)).encode("utf-8"))
        chunks.append(value.encode("utf-8") + b"\r\n")
    for name, filename, kind, data in files:
        chunks.append(('--%s\r\nContent-Disposition: form-data; name="%s"; filename="%s"\r\nContent-Type: %s\r\n\r\n'
                       % (boundary, name, filename, kind)).encode("utf-8"))
        chunks.append(data + b"\r\n")
    chunks.append(("--%s--\r\n" % boundary).encode("ascii"))
    return b"".join(chunks), boundary


def send_multipart(path, fields, files):
    body, boundary = multipart(fields, files)
    return call_json("POST", path, body=body, content_type="multipart/form-data; boundary=" + boundary)


def read_prompt(args, parser):
    if args.prompt is not None:
        return args.prompt
    try:
        with open(args.prompt_file, "rb") as handle:
            text = handle.read().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        parser.error("--prompt-file cannot be read as UTF-8: %s" % args.prompt_file)
    return text.rstrip()


def option(args, name):
    """An option that only some commands have (upscale has no --n, variation no --steps)."""
    return getattr(args, name, None)


def sampling_fields(args, as_text):
    """Optional sampling options in a fixed order, only those that were given."""
    out = []
    for name, value in (("size", option(args, "size")), ("steps", option(args, "steps")),
                        ("cfg_scale", option(args, "cfg")), ("seed", option(args, "seed")),
                        ("n", option(args, "n"))):
        if value is not None:
            out.append((name, num_str(value) if as_text else value))
    return out


# ---------------------------------------------------------------- commands

def cmd_models(args):
    payload = call_json("GET", "/v1/models", query="show_all=true" if args.all else None)
    entries = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(entries, list):
        fail("response was not a model list")
    listed = []
    for model in entries:
        if not isinstance(model, dict):
            continue
        labels = model.get("labels") if isinstance(model.get("labels"), list) else []
        if not any(label in IMAGE_LABELS for label in labels):
            continue
        if not model.get("downloaded") and not args.all:
            continue
        listed.append((model, labels))
    if args.json:
        items = []
        for model, labels in listed:
            size = model.get("size")
            options = model.get("recipe_options")
            items.append({
                "id": model.get("id"),
                "recipe": model.get("recipe"),
                "size": size if isinstance(size, (int, float)) and not isinstance(size, bool) else None,
                "labels": labels,
                "downloaded": bool(model.get("downloaded")),
                "recipe_options": options if isinstance(options, dict) else {},
            })
        say(pretty(items))
        return
    for model, labels in listed:
        size = model.get("size")
        size_text = num_str(size) if isinstance(size, (int, float)) and not isinstance(size, bool) else "?"
        say("%s %-44s %-10s %7sGB  [%s]" % (
            "*" if model.get("downloaded") else " ",
            "" if model.get("id") is None else str(model.get("id")),
            str(model.get("recipe") or "?"), size_text, ",".join(str(label) for label in labels)))


def cmd_generate(args):
    body = {"model": args.model, "prompt": read_prompt(args, args.parser)}
    for name, value in sampling_fields(args, as_text=False):
        body[name] = value
    body["response_format"] = "b64_json"
    payload = call_json("POST", "/v1/images/generations",
                        body=compact(body).encode("utf-8"), content_type="application/json")
    finish(args, payload, response_images(payload))


def cmd_edit(args):
    refs = [read_image("--image", path) for path in args.image]
    mask = read_image("--mask", args.mask, mask=True) if args.mask else None
    field = "image" if len(refs) == 1 else "image[]"
    files = [(field, os.path.basename(path), kind, data) for path, (data, kind) in zip(args.image, refs)]
    if mask:
        files.append(("mask", os.path.basename(args.mask), mask[1], mask[0]))
    fields = [("model", args.model), ("prompt", read_prompt(args, args.parser))]
    fields += sampling_fields(args, as_text=True)
    fields.append(("response_format", "b64_json"))
    payload = send_multipart("/v1/images/edits", fields, files)
    finish(args, payload, response_images(payload))


def cmd_variation(args):
    data, kind = read_image("--image", args.image[0])
    fields = [("model", args.model)] + sampling_fields(args, as_text=True) + [("response_format", "b64_json")]
    files = [("image", os.path.basename(args.image[0]), kind, data)]
    payload = send_multipart("/v1/images/variations", fields, files)
    finish(args, payload, response_images(payload))


def cmd_upscale(args):
    data, _kind = read_image("--image", args.image[0])
    body = {"model": args.model, "image": base64.b64encode(data).decode("ascii")}
    payload = call_json("POST", "/v1/images/upscale",
                        body=compact(body).encode("utf-8"), content_type="application/json")
    finish(args, payload, response_images(payload))


def finish(args, payload, images):
    written = write_images(images, args.command, args.out, args.out_dir)
    if args.json:
        files = []
        for path, data in written:
            width, height = png_size(data)
            files.append({"path": path, "width": width, "height": height})
        say(pretty({"model": args.model, "created": payload.get("created"), "files": files}))
        return
    for path, _data in written:
        say(path)


# ---------------------------------------------------------------- entry point

def check_required(args, extras):
    """Required options, checked after parsing so that a missing --model can
    point at the models command. Same order as the Node.js client."""
    if args.command != "models" and args.model is None:
        usage_error(MODEL_REQUIRED)
    if args.command in ("edit", "variation", "upscale") and not args.image:
        usage_error("the following arguments are required: --image")
    if args.command in ("generate", "edit") and args.prompt is None and args.prompt_file is None:
        usage_error("one of the arguments --prompt --prompt-file is required")
    if extras:
        usage_error("unrecognized arguments: %s" % " ".join(extras))


def validate(args, parser):
    """Checks argparse cannot make. Everything here exits 2 before any request."""
    count = option(args, "n")
    if args.out and count not in (None, 1):
        parser.error("--out can only be used when --n is 1")
    if args.command in ("variation", "upscale") and len(args.image) != 1:
        parser.error("%s takes exactly one --image" % args.command)
    if args.command in ("generate", "edit"):
        read_prompt(args, parser)


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):  # model ids and prompts are not always ASCII
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    parser = build_parser()
    args, extras = parser.parse_known_args(argv)
    args.parser = parser
    if args.command is None:
        parser.error("the following arguments are required: command")
    check_required(args, extras)
    load_config()
    if args.command in ("generate", "edit", "variation", "upscale"):
        validate(args, parser)
    {"models": cmd_models, "generate": cmd_generate, "edit": cmd_edit,
     "variation": cmd_variation, "upscale": cmd_upscale}[args.command](args)


if __name__ == "__main__":
    main()
