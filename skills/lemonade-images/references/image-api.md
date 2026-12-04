# Lemonade image API reference

The details behind SKILL.md: what each endpoint takes, what comes back, and
which claims have been checked against a real server. "Verified" below means
run against the reference server, Lemonade Server `2026.49.0` with the TheNoise
(`thenoise`) and stable-diffusion.cpp (`sd-cpp`) backends, using the two
clients in `scripts/`. Everything else is quoted from the official
documentation and marked as such. Server behavior and model line-ups change
between versions: run `models` and trust what it prints over this file.

## Contents

1. Endpoints at a glance
2. Model discovery
3. Text-to-image generation
4. Editing with reference images
5. Variations
6. Upscaling
7. Responses
8. Errors
9. Prompt wording per model family
10. Per-model settings and the empty-defaults trap
11. Server behaviors
12. Live verification log
13. Known limits
14. Installation on the reference machine

## 1. Endpoints at a glance

| Client command | Method and path | Request body | Documentation status |
|---|---|---|---|
| `models` | `GET /v1/models` (`?show_all=true` with `--all`) | none | fully available |
| `generate` | `POST /v1/images/generations` | JSON | partially available |
| `edit` | `POST /v1/images/edits` | `multipart/form-data` | partially available |
| `variation` | `POST /v1/images/variations` | `multipart/form-data` | partially available |
| `upscale` | `POST /v1/images/upscale` | JSON | fully available |

Every request may carry `Authorization: Bearer <LEMONADE_API_KEY>` when the
server has a key configured; without a key none is sent.

## 2. Model discovery

`GET /v1/models` returns `{"object": "list", "data": [...]}`. Without
`show_all=true` only downloaded models are listed. The fields that matter:

| Field | Meaning |
|---|---|
| `id` | what every other command takes as `--model` |
| `recipe` | backend that runs it: `thenoise`, `sd-cpp`, `llamacpp`, ... |
| `size` | download size in GB |
| `downloaded` | whether it can run now |
| `labels` | capabilities; the client keeps models with `image`, `edit` or `upscaling` |
| `recipe_options` | the model's own defaults (see section 10) |

Labels seen on the reference server: `image` (generates), `edit` (takes
reference pictures), `upscaling` (serves `/v1/images/upscale`; the endpoint
answers 400 without it), `on-demand` (observed on `RealESRGAN-x4plus`, which
does not occupy the image slot between calls), `custom`.

## 3. Text-to-image generation

`POST /v1/images/generations`, JSON body:

| Field | Required | Notes |
|---|---|---|
| `model` | yes | needs the `image` label |
| `prompt` | yes | text |
| `size` | no | `WIDTHxHEIGHT`; "defaults to the model's own, else 512x512" |
| `steps` | no | model's default when omitted; the client accepts 1 to 9007199254740991 |
| `cfg_scale` | no | classifier-free guidance; model's default when omitted; the client accepts 0.0001 to 9007199254740991, the range both runtimes write identically |
| `seed` | no | "a negative value picks a random seed"; the documentation says an omitted seed falls back to the backend's fixed seed, so pass a new seed to get a new take; the client accepts -9007199254740991 to 9007199254740991 |
| `n` | no | number of images, default 1 |
| `response_format` | no | only `b64_json` is supported |

## 4. Editing with reference images

`POST /v1/images/edits`, `multipart/form-data`:

| Field | Required | Notes |
|---|---|---|
| `model` | yes | needs the `edit` label |
| `image` or `image[]` | yes | "For multiple references, repeat `image[]` in order. Files are forwarded without re-encoding." Sending both field names is a 400 |
| `prompt` | yes | the instruction; refers to pictures by position |
| `mask` | no | "A PNG mask: white areas are edited and black areas are kept". Accepted by the server, but on `thenoise` it did not confine the edit (section 12) |
| `size` | no | omitted: the first reference's size, "scaled down to fit the model's `soft_pixel_cap` option (2048x2048 pixels, about 4 MP, unless the model sets one). An explicit size skips that cap" |
| `steps`, `cfg_scale`, `seed` | no | as for generation |
| `n` | no | 1 to 10 |
| `response_format` | no | `b64_json` only |

PNG or JPEG references only, because the bytes are not re-encoded.

What the client sends, in this order: the text fields `model`, `prompt`,
`size`, `steps`, `cfg_scale`, `seed`, `n`, `response_format` (each optional one
only when given), then the file parts: `image`, or one `image[]` per reference
in command-line order, then `mask`.

How a backend uses the picture is its own decision. TheNoise distinguishes
`index` / `index_timestep_zero` (the picture becomes reference tokens and is
truly repainted) from `vision` (only the text encoder's vision tower sees it:
it steers the result and nothing of the picture survives). Lemonade's route
resolves this automatically; there is no request field for it. Krea 2 and
MOSS-Image have `vision` only.

What two references become depends on what they show. With two full-body
pictures and "the woman from `<image1>` wearing the outfit from `<image2>`",
the model drew both women side by side. With a tight face crop as picture 1
and the outfit photo as picture 2, it drew one woman wearing the outfit. Both
verified on `Qwen-Image-2.1-Turbo-INT8`.

## 5. Variations

`POST /v1/images/variations`, `multipart/form-data`:

| Field | Required | Notes |
|---|---|---|
| `model` | yes | see "which models serve it" below |
| `image` (or `image[]`) | yes | the source; documented as PNG, JPEG verified working |
| `prompt` | no | "Ignored; the variation depends only on the image" |
| `size` | no | "defaults to the model's own, else 512x512" |
| `n` | no | 1 to 10 |
| `response_format` | no | `b64_json` only |

There is no steps, guidance or seed field: every call is a new render.

Which models serve it: no label says so. Verified on the reference server:

- `Flux-2-Klein-9B-GGUF` (`sd-cpp`, labels `image, edit`) works.
- `thenoise` models refuse by name: `500 {"error": {"message": "Image variations
  not supported by thenoise", "type": "unsupported_operation"}}`.
- `Z-Image-Turbo` (`sd-cpp`, `image` only) left sd-server unresponsive: after
  about 20 s the server answered `500 backend_error` with
  `details.code = backend_watchdog_reset` and "The model will be reloaded
  automatically on retry."

The documentation's own example runs on stable-diffusion.cpp, which is where
the rule "an `sd-cpp` model that also carries `edit`" comes from. It is a rule
from one verified model, not a guarantee.

What comes back: a render that keeps the layout and re-draws the details (in
the verification a pearl headband and necklace came back as different designs).
Always pass `--size`: without it the model's registered default applies, which
is 256x256 for `Flux-2-Klein-9B-GGUF` on the reference server. With
`--size 1024x1024` a 256 source came back at 1024. Time on the reference
server: about 55 s per image at 1024x1024 (105 s for two), 14 s for two at
256x256.

## 6. Upscaling

`POST /v1/images/upscale`, JSON body:

| Field | Required | Notes |
|---|---|---|
| `model` | yes | "such as `RealESRGAN-x4plus` or `Remacri-4x-TheNoise`"; 400 without the `upscaling` label |
| `image` | yes | base64 of the file; documented as PNG, JPEG verified working |
| `upscale_factor` | no | "for TheNoise (up to the upscaler's native scale)"; not exposed by the client because no TheNoise upscaler was installed to verify it |

"The model sets the default upscale factor" and "is downloaded on first use".
`RealESRGAN-x4plus` applies 4x and took 3 s for a 256 source on the reference
server. Read the factor you actually got from the `--json` dimensions.

## 7. Responses

All four image endpoints answer:

```json
{
  "created": 1795370112,
  "data": [
    { "b64_json": "iVBORw0KGgo...", "generation_info": { "...": "optional" } }
  ],
  "output_format": "png"
}
```

`generation_info` is filled by stable-diffusion.cpp (`schema`, `seed`,
`sample_params`, `models`, `width`, `height`) and empty or absent from TheNoise
(observed). The clients do not pass it through; `--json` reports `model`,
`created` and, per file, `path`, `width`, `height` read from the PNG header.

## 8. Errors

A non-2xx answer is `ERROR: <status> <METHOD> <path>: <body up to 2000 characters>`
on stderr, exit code 1. A connection that fails is `ERROR: cannot reach <base URL>: <reason>`,
with the reason in words both clients share (`connection refused`, `host not found`,
`connection reset`, `connection aborted`, `no route to host`, `network unreachable`,
`name resolution failed`). The body of an error answer is JSON: `{"error": {"message": "...",
"type": "...", "details": {...}}}`.

| Status | `type` or condition | What it means here |
|---|---|---|
| 400 | `missing_argument`, `invalid_argument` | a required field is absent or malformed |
| 400 | not multipart | an edit or variation that was not `multipart/form-data` |
| 400 | | files under both `image` and `image[]` |
| 400 | | "model has no `upscaling` label", or its recipe cannot upscale |
| 404 | `model_not_found` | the id is not in the registry: run `models` |
| 409 | `slots_pinned_error` | every loaded model of that type is pinned, so none can be evicted |
| 500 | `unsupported_operation` | the model cannot serve this route (variations on `thenoise`) |
| 500 | `model_load_error`, `backend_error` | the model failed to load or the backend failed |
| 500 | `backend_error` with `details.code = backend_watchdog_reset` | the backend hung and was reset; `retryable: true` |

## 9. Prompt wording per model family

The API guarantees only the order of uploads. How the prompt names them is a
training convention of the model:

| Model family | Wording | Status |
|---|---|---|
| Qwen-Image-2.1 on TheNoise (`thenoise` recipe) | `<image1>`, `<image2>`, ... | verified live: "the outfit from `<image2>`" took the outfit from the second upload |
| FLUX.2 Klein (4B and 9B) | "the woman from image 1", "the outfit from image 2"; up to 4 references | per Black Forest Labs documentation; not verified |
| Qwen-Image-Edit 2509 / 2511 | plain roles ("the magician bear is on the left") or "Figure 1" | per Qwen's own examples; not verified |

A prompt using `<image1>` was also accepted by FLUX.2 Klein, but whether the
tag did anything there was not checked.

## 10. Per-model settings and the empty-defaults trap

Omitted `--steps` and `--cfg` leave the server to apply the model's
`recipe_options`. When that object is `{}` the server falls back to the
backend's generic defaults, 20 steps and guidance 7.0, which suit few
checkpoints. `models --json` shows the object; the clients were built to make
you look.

Defaults registered on the reference server (from `models --json`):

| Model | Recipe | Registered defaults | Observed |
|---|---|---|---|
| `Qwen-Image-2.1-Turbo-INT8` | `thenoise` | 8 steps, cfg 1, 1440x1440, `soft_pixel_cap` 4194304 | edit about 37 s at 1024x1024 once loaded |
| `Qwen-Image-2.1-INT8`, `-BF16` | `thenoise` | `{}` | base (non-distilled) model; TheNoise's own recipe for it says 28 steps, cfg 1 |
| `Qwen-Image-2.1-Uncensored-Omni` | `thenoise` | `{}` | the fallback is wrong for it; its authors specify 35 steps, true CFG 5.0, sampler `er_sde`, negative prompt `" "`. Run at 35 steps: 101 s with cfg 1.0, 194 s with cfg 5.0 |
| `Flux-2-Klein-9B-TheNoise` | `thenoise` | 4 steps, cfg 1, 1024x1024 | edit about 40 s |
| `Flux-2-Klein-9B-GGUF` | `sd-cpp` | 4 steps, cfg 1, **256x256**, `soft_pixel_cap` 2097152 | serves variations; pass `--size` |
| `Krea-2-Turbo` | `thenoise` | 8 steps, cfg 1, 1024x1024 | reference is `vision`-only |
| `RealESRGAN-x4plus` | `sd-cpp` | none | upscaling, on demand, 4x |

Distilled models (Turbo, Klein) run with few steps and guidance 1: more
guidance mostly adds contrast and doubles the time (two branches per step).

`sampler` and `negative_prompt` exist only as per-model recipe options on
TheNoise; they are not request fields, and the clients do not set them.

## 11. Server behaviors

- **Auto-load.** The first request to a model loads it: seconds for a small
  model, up to a minute for a 20 GB one. `GET /v1/health` shows what is loaded.
- **One slot per type, often.** `max_models.image` was 1 on the reference
  server: requesting a second image model evicts the first, and each swap
  cost 60 to 100 s. Group work by model.
- **Caching.** TheNoise serves a request repeated verbatim from a cache with
  identical bytes; a request without a seed draws a fresh one. Change `--seed`
  when you want a different take.
- **Time.** A default timeout of 1200 s covers a cold load plus a slow edit.

## 12. Live verification log

Reference server `2026.49.0`, 2026-12-04, clients `lemonade_images.py` and
`lemonade_images.mjs` 1.0. This section records what was actually run; an
empty result means it was not run.

| Probe | Result |
|---|---|
| multi-reference edit (`image[]`, 2 references, `<image1>`/`<image2>`), picture 1 a face crop | verified (2026-12-03, raw requests): `Qwen-Image-2.1-Turbo-INT8` and `Qwen-Image-2.1-Uncensored-Omni` each drew one woman with that face wearing the outfit of picture 2 |
| the same prompt with two full-body pictures | both women came back side by side (`Qwen-Image-2.1-Turbo-INT8`, both clients, 2026-12-04); see section 4 |
| single-reference edit, new scene | verified: `Qwen-Image-2.1-Turbo-INT8`, `Flux-2-Klein-9B-TheNoise` |
| upscale 256 to 1024, PNG and JPEG source | verified: `RealESRGAN-x4plus`, 3 s. Through both clients as well: 3 s and 4 s, both reporting 1024x1024 |
| variations `n = 2`, PNG and JPEG source | verified: `Flux-2-Klein-9B-GGUF`, 2 images (105 s at 1024x1024 with `--size`). Through both clients as well: 2 images each in 14 s and 9 s, at 256x256 because no `--size` was given |
| variations refused | verified: `thenoise` (`unsupported_operation`); `Z-Image-Turbo` reset by the watchdog |
| `models`, both clients | verified: byte-identical listings of 11 models (7 with `edit`, 1 with `upscaling`), in under a second each |
| edit `--n 2` on a `thenoise` model | verified: `Qwen-Image-2.1-Turbo-INT8` returned two 1024x1024 images in 62 s, listed in response order |
| edit with a mask on a `thenoise` model | accepted (200) but **not honored**: with only a corner of the background whitened, "replace the background" changed all of it; with the hair black (keep), "turn the hair red" turned it red exactly as the unmasked control did. Model `Qwen-Image-2.1-Turbo-INT8`. Other backends not checked |
| edit without `--size` on a 1024x512 reference | verified: came back 1024x512 (the first reference's size, below the model's `soft_pixel_cap`), 16 s |
| edit timings on `thenoise` (`Qwen-Image-2.1-Turbo-INT8`, loaded) | 27 s at 1024x1024, 16 s at 1024x512 |
| abbreviated options (`models --js`, `generate --mod M --prompt p`) | rejected with exit 2 by both clients (conformance cases). Verification had found the Python client accepting them; fixed |
| numbers outside the shared range (`--cfg 0.00001`, `--cfg 1e16`, `--seed 9007199254740992`) | refused with exit 2 by both clients (conformance cases); at the limits (`--cfg 0.0001`, `--steps 9007199254740991`, `--seed -9007199254740991`) both send byte-identical JSON |
| connection refused on `localhost` (the default URL) and on `127.0.0.1` | both clients print `ERROR: cannot reach <URL>: connection refused` (conformance cases). The Node.js client used to print no reason at all for `localhost`; fixed |
| a host name that does not resolve | both clients print `ERROR: cannot reach <URL>: host not found` (run by hand, since it needs a name lookup; the mapping is checked in both runners) |
| 65 further inputs beyond the case file (`=` forms, repeated options, empty values, spaces and non-ASCII letters in file names, odd environment values) | no difference between the two clients (differential run, 2026-12-04) |
| a default file name that is already taken | the client writes under the next index and leaves the existing file alone (conformance case, both clients) |
| SKILL.md examples 1 to 4, both clients | verified: all four ran exactly as written with both clients, eight runs, each exit 0 with a 1024x1024 image written. Time per client: example 1 about 27 s, example 2 31 to 56 s, example 3 55 to 60 s, example 4 3 s; both clients printed the same shape for each |

## 13. Known limits

- **Non-ASCII file names** in multipart parts: both clients sent the same
  name for a file name with spaces and one with non-ASCII letters in the
  differential run of 2026-12-04, but the conformance cases use ASCII names,
  so a later change there is not caught automatically.
- **Whole files are held in memory**: the reference is read, sent and the
  answer decoded in RAM. Fine for the few-megabyte images this API takes.
- **Timeout semantics differ slightly**: `LEMONADE_TIMEOUT` is the whole wait
  in the Node.js client and the wait per network operation in the Python one.
- **Runtimes actually executed**: Python 3.14.4 and Node.js 24.18.0 only. The
  floors (Python 3.8, Node.js 18) hold by construction: the Python file parses
  with 3.8 grammar and uses no `X | Y` annotations or `match`; the Node file
  uses no API newer than Node 18 (global `fetch`, `FormData` and `Blob`, which
  need no flag from 18.0.0 on). They were not run on the floor versions.
- **JPEG on variations and upscale** is accepted although the documentation
  lists PNG only; it worked on the reference server and may not elsewhere.
- **`--out` replaces** an existing file without asking.
- **Default file names** carry a UTC timestamp to the second; a second run in
  the same second and directory gets the next free index (covered by a
  conformance case).

## 14. Installation on the reference machine

The skill is installed there as a copy at
`~/.config/opencode/skills/lemonade-images`. It is a copy and not a symlink on
purpose: OpenCode lists a skill's files only for a real directory. Checked on
2026-12-04 with three installations side by side, a symlink to this directory
loaded fine but came back with an empty file list, a directory of symlinks
listed the three links and nothing inside them, and the copy listed all six
files.

The price is that an edit in the repository is not live until the copy is
refreshed, which the test suites do not do for you:

```bash
cp -r <repo>/skills/lemonade-images/. ~/.config/opencode/skills/lemonade-images/
```

The id of a skill is its directory name, so keep the directory named
`lemonade-images`. If live edits matter more to you than the file listing,
remove the directory and link it again
(`rm -r ~/.config/opencode/skills/lemonade-images && ln -s <repo>/skills/lemonade-images ~/.config/opencode/skills/lemonade-images`):
the skill still loads, and every file remains named in SKILL.md and reachable
under the base directory it prints.
