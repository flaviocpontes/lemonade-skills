## Context

See `proposal.md` — Why, for the motivation. What shapes the approach:

- **The repo is empty.** It holds only OpenSpec scaffolding: no commits, no code, no specs (`openspec list --specs` is empty). Everything here is new, so there is nothing to stay compatible with and no existing test convention to follow. The nearest convention is the unversioned `lemonade-server` skill, whose tests are plain `assert` scripts and whose client prints `ERROR: ...` on stderr and exits 1.
- **API facts this design relies on**, each taken from Lemonade's current API reference or verified live on the exploration server (version `2026.49.0`):
  - `POST /v1/images/generations` takes JSON: `model`, `prompt`, `response_format` (`b64_json` only), optional `size`, `steps`, `cfg_scale`, `seed`, `n`.
  - `POST /v1/images/edits` takes `multipart/form-data`: one reference as `image`, several as `image[]` repeated in order, both together is a 400; optional `mask` (PNG), same sampling fields. References are "forwarded without re-encoding" and must be PNG or JPEG. An omitted `size` defaults to the first reference's size, scaled down to the model's `soft_pixel_cap`.
  - `POST /v1/images/variations` takes multipart: `model`, one source as `image` (the API also lists `image[]`, without defining what a variation of several sources is), optional `size` and `n`, `response_format`. A `prompt` is ignored and no sampling field exists. The documented example runs on stable-diffusion.cpp.
  - `POST /v1/images/upscale` takes JSON: `model` and `image` (base64), plus an optional `upscale_factor` that only TheNoise upscalers honor. The model must carry the `upscaling` label and sets the factor itself. Both of these endpoints are documented as PNG-only input.
  - Responses are `{created, data: [{b64_json, generation_info?}], output_format?}`.
  - `GET /v1/models?show_all=true` lists `{object: "list", data: [{id, downloaded, labels, recipe, size, recipe_options, ...}]}`.
  - Error statuses carry a JSON explanation in the body.
- **What the probes showed for the two newer routes.** Upscale returned a faithful 4× image from `RealESRGAN-x4plus` in 3 s and accepted JPEG. Variation returned a 1024×1024 render on `Flux-2-Klein-9B-GGUF` (stable-diffusion.cpp) in about 55 s per image, honored `n = 2`, accepted JPEG, was refused by name by `thenoise` ("Image variations not supported by thenoise"), and on `Z-Image-Turbo` left sd-server unresponsive until the backend watchdog reset it. A variation keeps the source's layout but renders new details, so it is a re-renderer, not a fidelity tool.
- **Runtime facts**, checked against current runtime documentation: Node.js exposes global `fetch` and `FormData` without a flag from v18.0.0 (marked non-experimental in v21); Python's `urllib.error.HTTPError` exposes the status code and a readable response body. On this machine Python 3.14.4 and Node 24.18.0 are installed, with `fetch`, `FormData`, `Blob` and `File` all present as globals.
- **How prompts point at pictures is a model convention, not an API contract.** The API guarantees only upload order. The Qwen-Image-2.1 page of the TheNoise backend shows `<image1>`/`<image2>` and that wording worked live; Black Forest Labs documents "image 1", "image 2" for FLUX.2 (Klein: up to 4 references). The scripts therefore enforce order and nothing about wording; the reference document recommends wording per family and labels each as verified or unverified.

## Goals / Non-Goals

**Goals:**

- Any agent with Python or Node.js can issue a correct generation, edit, variation or upscale call, including multi-reference edits, without installing anything.
- A caller reading only SKILL.md gets the rules right: discover first, one `--image` per reference in prompt order, the right field shape, explicit steps/cfg where defaults are untrustworthy, and the right kind of model for a variation or an upscale.
- The two clients are provably interchangeable: same grammar, same bytes on stdout, same exit codes, same request shape.
- Every claim in the reference document carries its evidence status.

**Non-Goals:**

- Prompt engineering beyond how to refer to uploaded pictures; tuning generation quality.
- Image conversion, resizing, cropping or any pixel processing (the client forwards files and writes bytes; nothing more).
- Image identity verification, review sheets, gallery or filing workflows.
- An `--upscale-factor` option (honored by TheNoise upscalers only, and none is installed to verify it against).
- Health, load/unload or any lifecycle command.
- A repo-level installer, README or release packaging for the distribution repo.
- Any change to the live `lemonade-server` skill or to server-side model configuration.

## Decisions

### 1. Skill lives at `skills/lemonade-images/`, installed as a copy

One directory per skill under `skills/`, so the repo root stays read-able as more skills arrive and an installer can later iterate over it. On this machine `~/.config/opencode/skills/lemonade-images` holds a copy of it. A symlink was tried first: the skill loads just as well through it, but OpenCode lists a skill's files only for a real directory (checked on 2026-12-04), so the installed directory is a copy, refreshed by hand after an edit.

Alternatives: a skill directory at the repo root (works for one skill, clutters the root for many); the repo's `.opencode/skills/` (project-scoped, but these skills are meant to be available everywhere); migrating the existing `lemonade-server` skill in (worth doing, but a separate change with a real blast radius).

### 2. Two independent single-file implementations, held together by tests

`scripts/lemonade_images.py` and `scripts/lemonade_images.mjs` are written by hand against one grammar and one behavior contract (the spec), with no shared source and no build step.

Alternatives: generating one from the other or from a common definition (adds a toolchain and breaks "self-contained single file"); a shared request-builder module both scripts import (no longer a single file); a thin wrapper over the existing `lm.py` (machine-specific, needs Pillow and `requests`, single reference only).

Trade-off: the logic exists twice. Drift is caught by the shared conformance cases and the parity assertions (decision 12), not by discipline.

### 3. One hand-specified grammar, mirrored in both parsers

| | |
|---|---|
| `models` | `[--all] [--json]` |
| `generate` | `--model ID` (required), `--prompt TEXT` or `--prompt-file FILE`, `[--size WxH] [--steps N] [--cfg X] [--seed S] [--n K]`, `[--out FILE | --out-dir DIR]`, `[--json]` |
| `edit` | as `generate`, plus `--image FILE` (repeatable, ≥ 1), `[--mask FILE]` |
| `variation` | `--model ID` (required), `--image FILE` (exactly one), `[--size WxH] [--n K]`, `[--out FILE | --out-dir DIR]`, `[--json]` |
| `upscale` | `--model ID` (required), `--image FILE` (exactly one), `[--out FILE | --out-dir DIR]`, `[--json]` |

Each command accepts only the options listed for it, spelled in full: `--js` is not `--json`. Python parses with `argparse`, with `allow_abbrev=False` set on the root parser and on every subparser, because a subparser does not inherit it; Node parses with a small hand-written parser that implements the same table. `util.parseArgs` was considered and set aside: its option-table behavior and generated help differ across Node versions, and the grammar is small enough that mirroring it explicitly is cheaper than reconciling two parsers. `--help` text is deliberately outside the parity contract.

### 4. Exit codes and error line

`0` success, `1` anything that went wrong at runtime (network, timeout, non-2xx response, unusable response), `2` usage or validation. Errors go to stderr prefixed `ERROR: `, server errors as `ERROR: <status> <METHOD> <path>: <body up to 2000 chars>`. A connection that fails is reported in words both clients share, whatever the operating system or runtime calls it: `ERROR: cannot reach <base URL>: connection refused`, or `host not found`, `connection reset`, `connection aborted`, `no route to host`, `network unreachable`, `name resolution failed`. This mirrors the `die()` shape the existing skill uses, so agents that already read its output feel at home.

### 5. Configuration by environment only

`LEMONADE_URL` (default `http://localhost:13305` — the distributable default, not the homelab address), `LEMONADE_API_KEY`, `LEMONADE_TIMEOUT` (default 1200 s, because a first request pays the model load), plus `LEMONADE_SKILL_RUNTIME` for the skill's runtime choice. No `--url` flag.

Alternative: adding `--url`/`--api-key` flags. Rejected to keep the surface minimal and identical in both runtimes; an agent can prefix a command with the variable as easily as pass a flag.

### 6. `--model` is required

The client never chooses a model.

Alternative: default to the first downloaded model carrying the `edit` (or `image`) label. Rejected: the server's list order is not a ranking — on the exploration server the first `edit` model is one pinned to a 256×256 default — and a hidden default makes a call harder to reproduce from a transcript.

### 7. Validate locally before touching the network

Both clients apply the same checks and fail with exit 2 before sending: prompt option exclusivity, `--model` present, `--size` matching `WIDTHxHEIGHT` with positive integers, `--steps` ≥ 1, `--cfg` > 0, `--seed` an integer no larger than 9007199254740991 in size, `--n` in 1..10, `--out` only with `--n 1`, and for `edit` at least one `--image`; the same size limit applies to `--steps`, and `--cfg` and `LEMONADE_TIMEOUT` must be from 0.0001 to 9007199254740991. `--model`, `--image` and the prompt pair are checked after parsing, in that order, so that a missing `--model` gets a message of its own that names the `models` command. `variation` and `upscale` each take exactly one `--image` and reject prompt, `--steps`, `--cfg` and `--seed`; `upscale` also rejects `--size` and `--n`. Every file must be present, with its type determined from the first bytes (PNG signature `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`), and a mask must be PNG. Anything else gets a message that says what to do (convert the file first).

Why magic bytes rather than extensions: the server forwards files untouched, so a mislabeled file would reach the backend as the wrong type.

### 8. Request construction

- `generate`: JSON body; options included only when given; numbers as JSON numbers.
- `edit`: multipart, text fields in a fixed order (`model`, `prompt`, `size`, `steps`, `cfg_scale`, `seed`, `n`, `response_format`), then file parts (`image`, or `image[]` per reference, then `mask`). File parts carry the base name and the content type from the magic-byte check.
- `variation`: the `edit` multipart builder with no `prompt` field; text fields in the order `model`, `size`, `n`, `response_format`, then the single `image` part.
- `upscale`: JSON body with exactly `model` and `image` (the file's bytes, base64); no `response_format`, because the endpoint documents none.

Python assembles multipart bodies by hand (`urllib` has no helper); Node uses the global `FormData` with `Blob` and lets `fetch` set the boundary. The boundary is random per request, which is why parity is asserted on the parsed structure.

Numbers are formatted canonically in both clients so `1`, `2.5` and `7` are written identically. The ranges in decision 7 are what make that true for every accepted value: Python switches to exponent notation below 0.0001 and Node.js cannot represent an integer above 2^53 - 1 exactly, so values there are refused instead of being sent differently.

### 9. Output handling

Each `b64_json` is decoded and written as-is (the API returns PNG). Default names `lemonade-<command>-<UTC YYYYMMDD-HHMMSS>-<index>.png` under `--out-dir` (default: current directory) never collide across runs, because each file is created exclusively and a name that is taken moves on to the next index; `--out` names one file exactly and replaces an existing one. Dimensions in `--json` come from the PNG header (bytes 16–23). The JSON object contains only what the client measured — `model`, `created`, `files[{path, width, height}]` — and deliberately does not pass the server's `generation_info` through, because float formatting there could not be made byte-identical across the two runtimes.

### 10. Timeouts

Python passes the timeout to `urlopen`; Node aborts the request with a timer-driven `AbortSignal`. A timeout is exit 1 with the URL and the wait stated, and no file is written, because files are only written after a complete response.

### 11. SKILL.md and the reference document

SKILL.md stays short and does four things: frontmatter with a description that names the triggers (image generation, image editing, reference images, edit models, variation, upscaling, Lemonade); a runtime-selection snippet; the command reference for all five commands; the rules for passing images, each with the reason behind it. Details live in `references/image-api.md`, which SKILL.md points to: endpoint and parameter tables, response and error shapes, the reference-passing rules, a per-family prompt-wording table with a verification column, per-model settings guidance (including the empty-`recipe_options` fallback of 20 steps / guidance 7.0), which models serve variations and what a variation returns, the `upscaling` label and the rule that the model sets the factor, and server behaviors (auto-load latency, single-slot eviction, cached identical requests).

### 12. Conformance tests from one shared case file

```
  tests/cases.json              single source of truth: CLI args + mock response -> expected request
  tests/conformance.py          unittest runner; mock server on the Python standard library
  tests/conformance.mjs         node --test runner; mock server on node:http
```

Each runner starts a local mock server, then for every case executes the client of each installed runtime as a subprocess against it, normalizes the captured request (method, path, `Authorization` header, JSON body or the ordered list of multipart parts with file digests), and asserts it equals the expected request. Where both runtimes are present it also asserts identical stdout and exit codes. A runtime that is missing turns its cases into skips. Fixtures are written to a temporary directory from embedded base64 constants (a 1×1 PNG, a minimal JPEG, a GIF header for the rejection case), so no binary files live in the repo. Validation cases (exit 2) are checked by running the client with the mock counting requests, which must stay at zero.

Beyond the cases, both runners do two things no case can: they run SKILL.md's runtime-selection snippet as written, under `PATH` values that hold only stub commands, and they load their own client as a module, without a server, to check its configuration defaults and environment handling, the words it uses for a failed connection, and that it imports nothing beyond its runtime's standard library.

Alternative: two independent suites, one per runtime. Rejected: expectations would drift exactly where parity matters most.

### 13. One source image for `variation`, no factor for `upscale`, JPEG everywhere

`variation` takes exactly one `--image`. The API lists `image[]` for that endpoint but never says what a variation of several sources would be, and it was not probed; passing several through untested would ship a behavior nobody can explain. `upscale` exposes no `--upscale-factor`: the API documents it for TheNoise upscalers, none is installed on the exploration server, so a flag could not be verified. A caller learns the factor that was applied from the dimensions in `--json`.

Both endpoints are documented as PNG-only input, and the server accepted JPEG on both. JPEG is accepted, as it already is for `edit`, and the reference document records the deviation with the server version it was verified on.

Alternatives: offering several `--image` for `variation` as an untested pass-through (rejected: an undocumented semantic is not a contract); offering `--upscale-factor` as an untested pass-through (rejected for the same reason); rejecting JPEG to match the documentation exactly (rejected: it would refuse inputs the server handles, and the client cannot convert them).

## Risks / Trade-offs

- [OpenCode may not load a skill reached through a symlink] → verified on 2026-12-04: it loads SKILL.md through a symlink but lists none of the skill's files, so the install is a copy (decision 1).
- [Backend behavior not yet verified: `n > 1`, `mask`, and size inference on the `thenoise` backend] → dedicated probe tasks during apply; findings go into the reference document with their status, and the client only passes these fields through.
- [Asking `variation` of a model that cannot serve it wastes about 20 s and can reset the backend] → no label marks the capability, so SKILL.md states the rule found by the probes (a stable-diffusion.cpp model that also carries `edit`) together with its verification status.
- [A variation renders new details, and no seed exists to repeat one] → the reference document describes it as a re-renderer, so nobody reaches for it expecting fidelity.
- [The upscale factor is whatever the model applies] → `--json` reports the resulting dimensions; the factor is never assumed.
- [Runtime floors are untested] — only Python 3.14 and Node 24 exist here → syntax is kept to constructs available in Python 3.8 / Node 18, and the floors are stated as such in SKILL.md.
- [The logic exists twice] → roughly 530–560 lines per client, held in step by the shared cases and by a differential check on inputs beyond them; any new option is one case away from being checked in both.
- [Non-ASCII file names in multipart parts] might be encoded differently by the two runtimes → a differential check on 2026-12-04 found both clients sending the same name for a file name with spaces and one with non-ASCII letters; the parity cases keep ASCII names, and the reference document says so.
- [Whole reference files are held in memory] → acceptable for the few-megabyte images this API takes; noted in the reference document.
- [Server behaviors and model line-ups change between server versions] → the reference document states the server version it was verified against and SKILL.md's first instruction is to run `models`.
- [A stray, empty `openspec/changes/add-lemonade-image-edit-skill/` directory exists in the repo] → created outside the CLI, left untouched by this change; its removal is the owner's call.

## Migration Plan

Nothing to migrate: the repo has no prior content and the live `lemonade-server` skill is not modified. Applying this change ends with installing a copy on this machine. Rollback is deleting `skills/lemonade-images/` and the installed copy.

## Open Questions

- Should `variation` accept several source images once the API defines what a variation of several sources is? Should `--upscale-factor` be added once a TheNoise upscaler is installed to verify it against? Both extend the grammar and the case file and change nothing decided here.
- Does the distribution repo want a root README and an install script that links every `skills/*` directory? Independent of this change; the `skills/<name>/` layout was chosen so that such a script stays trivial.
