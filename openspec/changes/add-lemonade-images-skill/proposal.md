## Why

This repo exists to distribute Lemonade skills, yet the only way an agent can call Lemonade Server's image API today is a machine-specific, unversioned script (`~/.config/opencode/skills/lemonade-server/scripts/lm.py`) that hardcodes a homelab URL, needs Pillow and `requests`, sends at most one reference image per edit, and names models that no longer exist on the server. Calling the image API *correctly* also encodes knowledge that is nowhere written down: one reference goes in `image`, several go in repeated `image[]` in order; the prompt points at them with model-specific wording; an omitted `size` is derived from the first reference; models registered without `recipe_options` fall back to backend defaults that suit few checkpoints.

The gap was confirmed live during exploration: `/v1/images/edits` accepted two references sent as `image[]` and composed them (face from `<image1>`, outfit from `<image2>`) on `Qwen-Image-2.1-Turbo-INT8` and `Qwen-Image-2.1-Uncensored-Omni`, and no existing client in this ecosystem can issue that request.

## What Changes

- Add a distributable skill at `skills/lemonade-images/` (SKILL.md, `references/image-api.md`, `scripts/`, `tests/`).
- Add a single-file client for Lemonade's image generation, editing, variation and upscaling API in **two runtimes with one identical CLI**: `scripts/lemonade_images.py` (Python 3.8+, standard library only) and `scripts/lemonade_images.mjs` (Node.js 18+, built-in modules only). Commands: `models` (discovery), `generate` (`POST /v1/images/generations`), `edit` (`POST /v1/images/edits`), `variation` (`POST /v1/images/variations`), `upscale` (`POST /v1/images/upscale`).
- `edit` sends one reference as `image` and several as repeated `image[]` in command-line order, with an optional `mask`; it never sends both field names.
- `variation` sends one source image as `image` with no prompt (the endpoint ignores prompts and accepts no sampling options); `upscale` sends the image bytes base64-encoded in a JSON body. Both were verified live: `upscale` returned a faithful 4× image from `RealESRGAN-x4plus` in 3 s, and `variation` worked on the stable-diffusion.cpp model `Flux-2-Klein-9B-GGUF` while `thenoise` models refuse it outright.
- Both scripts read the server address, API key and timeout from `LEMONADE_URL` (default `http://localhost:13305`), `LEMONADE_API_KEY` and `LEMONADE_TIMEOUT`. Model ids are discovered from `/v1/models`, never hardcoded; `models` lists downloaded models carrying an `image`, `edit` or `upscaling` label.
- SKILL.md selects the runtime (Python first, Node fallback, `LEMONADE_SKILL_RUNTIME` override) and documents correct image passing, per-model prompt wording, per-model settings, which models can serve variations, and server behaviors that trip up callers.
- Add conformance tests driven by one shared case file: each runtime is run against a local mock server, and when both runtimes are installed their requests and output are asserted to be identical.
- On this machine, install the skill as a copy in `~/.config/opencode/skills/` (a symlink loads just as well but leaves the skill's file list empty in OpenCode) and verify OpenCode loads it.

Not in this change: image identity verification or human review loops, contact or verdict sheets, filing images into any gallery, an `--upscale-factor` option (the API offers it for TheNoise upscalers only and none is installed to verify it against), any modification of the live `lemonade-server` skill, and any server-side change (model recipe options, LoRAs).

## Capabilities

### New Capabilities

- `lemonade-images`: Calling Lemonade Server's image generation, editing, variation and upscaling API correctly through a runtime-selected, dependency-free single-file client, covering model discovery, reference-image passing rules, output handling, error reporting, and parity between the Python and Node.js implementations.

### Modified Capabilities

<!-- None. The project has no existing specs (openspec list --specs is empty). -->

## Impact

- **Code (new, first content in this repo):** `skills/lemonade-images/` with two scripts, one reference document, SKILL.md and tests. No existing code is modified.
- **External system:** Lemonade Server's HTTP API (`GET /v1/models`, `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/images/variations`, `POST /v1/images/upscale`), used as documented with one deliberate deviation: JPEG inputs are accepted on the variation and upscaling endpoints, which the documentation describes as PNG-only, because the server accepts them. No server configuration is changed by this change.
- **Dependencies:** none to install. Runtime needs are Python 3.8+ or Node.js 18+. Tests use only the standard-library runners (`unittest`, `node --test`) and skip the cross-runtime parity checks when one runtime is absent.
- **Compatibility:** nothing existing depends on this repo. The skill is independent of, and coexists with, the unversioned `lemonade-server` skill; its stale model names are a known separate issue and are not addressed here.
- **Assumptions recorded:** the skill directory is `skills/<name>/` at the repo root so future skills sit beside it; the skill and capability are named `lemonade-images` (renameable); Python is the preferred runtime when both are available; `variation` takes exactly one source image because the API never defines a variation of several.
- **Risks:** whether OpenCode loads a symlinked skill directory is unverified until applied; behavior of `n > 1` and of `mask` on the `thenoise` backend is unverified and is probed during implementation; `variation` is served only by some models (verified on one stable-diffusion.cpp model, refused by `thenoise`, and a model that cannot serve the route crashed the backend until its watchdog reset it) and it re-renders details rather than preserving them.
