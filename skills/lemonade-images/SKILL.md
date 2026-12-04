---
name: lemonade-images
description: Call the Lemonade Server image API correctly through a self-contained single-file client that exists as both a Python and a Node.js script (nothing to install; whichever runtime the machine has is used). Lists image models, generates images from text, edits with one or SEVERAL reference images (a face, an outfit, several pictures in prompt order), makes variations and upscales. Use this whenever someone asks to generate, edit, vary or upscale an image with Lemonade, lemonade-server, a local Lemonade Server (default http://localhost:13305) or its /v1/images endpoints, to pass reference pictures to an image model, or to run image, edit or upscaling models such as Qwen-Image, FLUX.2 Klein, Z-Image, Krea, RealESRGAN on Lemonade. Not for chat, speech, 3D or model lifecycle (those belong to the lemonade-server skill) and not for checking whether a face was preserved.
---

# Lemonade images

One client, two files, one identical command line: `scripts/lemonade_images.py`
(Python 3.8+, standard library only) and `scripts/lemonade_images.mjs`
(Node.js 18+, built-in modules only). Both talk to Lemonade Server's image API:
`GET /v1/models`, `POST /v1/images/generations`, `/v1/images/edits`,
`/v1/images/variations`, `/v1/images/upscale`.

The server address comes from `LEMONADE_URL` (default `http://localhost:13305`).
A key, if the server wants one, comes from `LEMONADE_API_KEY`; the wait per
request from `LEMONADE_TIMEOUT` (seconds, default 1200, because a model loads
on its first request).

## 1. Pick the runtime

`SKILL_DIR` is the base directory of this skill, shown as "Base directory for
this skill" when the skill loads (for example `~/.config/opencode/skills/lemonade-images`).

```bash
# $LEMONADE_SKILL_RUNTIME (python|node) wins; otherwise Python first, then Node.js.
S="${LEMONADE_SKILL_RUNTIME:-}"
if [ -z "$S" ]; then
  if command -v python3 >/dev/null 2>&1; then S=python
  elif command -v node >/dev/null 2>&1; then S=node; fi
fi
case "$S" in
  python) if command -v python3 >/dev/null 2>&1; then LM=(python3 "$SKILL_DIR/scripts/lemonade_images.py")
          else echo "LEMONADE_SKILL_RUNTIME=python but python3 is not installed" >&2; fi ;;
  node)   if command -v node   >/dev/null 2>&1; then LM=(node "$SKILL_DIR/scripts/lemonade_images.mjs")
          else echo "LEMONADE_SKILL_RUNTIME=node but node is not installed" >&2; fi ;;
  *) echo "lemonade-images needs Python 3.8+ or Node.js 18+ (LEMONADE_SKILL_RUNTIME='$S')" >&2 ;;
esac
```

If `LM` is unset after this, stop and report the message: nothing can be sent.
After that every command is `"${LM[@]}" <command>`. The rest of this document
assumes `LM` is set.

## 2. Then always list models first

```bash
"${LM[@]}" models            # downloaded models that can generate, edit or upscale
"${LM[@]}" models --all      # including models that are not downloaded yet
"${LM[@]}" models --json     # id, recipe, size, labels, downloaded, recipe_options
```

Model ids belong to the server's registry and they drift; never type one from
memory or from an older document. A line looks like
`* Qwen-Image-2.1-Turbo-INT8    thenoise    16.1GB  [image,edit]`: `*` means
downloaded, the bracket holds the labels that tell you what the model can do.
`--model` is mandatory in every other command for exactly this reason; without
it the client stops and says `--model is required; list model ids with: lemonade_images models`.

## 3. Commands

```bash
"${LM[@]}" generate --model ID (--prompt TEXT | --prompt-file FILE)
                     [--size WxH] [--steps N] [--cfg X] [--seed S] [--n K]
                     [--out FILE | --out-dir DIR] [--json]

"${LM[@]}" edit       (the options of generate) --image FILE [--image FILE ...] [--mask FILE]

"${LM[@]}" variation  --model ID --image FILE [--size WxH] [--n K] [--out FILE | --out-dir DIR] [--json]

"${LM[@]}" upscale    --model ID --image FILE [--out FILE | --out-dir DIR] [--json]
```

| | |
|---|---|
| `generate` | text to image; `--model` needs the `image` label |
| `edit` | reference images plus an instruction; `--model` needs the `edit` label |
| `variation` | a new render of one picture, no prompt, no seed |
| `upscale` | a larger copy of one picture; `--model` needs the `upscaling` label |

Output: one absolute path per image, or with `--json` one object
`{"model", "created", "files": [{"path", "width", "height"}]}`. Without
`--out`, files are named `lemonade-<command>-<UTC timestamp>-<n>.png` in
`--out-dir` (default: the current directory) and never overwrite anything;
`--out` writes exactly that file and replaces it (only allowed with `--n 1`).
`--prompt-file` takes a UTF-8 file and strips trailing whitespace, which is how
very long prompts avoid the command line.

Numbers are accepted only where both runtimes write them identically:
`--steps` and `--seed` up to 9007199254740991 in size, `--cfg` and
`LEMONADE_TIMEOUT` from 0.0001 to 9007199254740991; anything else is a usage
error. Options are spelled in full: `--js` is not `--json`.

Exit codes: `0` success, `1` runtime, server or network failure (stderr starts
with `ERROR:`, for example `ERROR: 404 POST /v1/images/generations: {...}` or
`ERROR: cannot reach http://localhost:13305: connection refused`),
`2` usage or validation failure (stderr is a usage line plus `error: ...`, and
nothing was sent). stdout is empty whenever the exit code is not 0.

## 4. Passing images correctly

Each rule comes with the reason, because the reasons are what transfers to a
new model or server version.

**One reference or several: repeat `--image` in prompt order.** The client
sends a single picture as the `image` field and several as repeated `image[]`
parts in the order you gave them. Order is the only thing the API guarantees:
the first picture is picture 1 in the prompt, and the first one also sets the
output size. Never try to send both field names yourself; the server rejects it.

**Two full-body references tend to come back as two people.** Asked for "the
woman from `<image1>` wearing the outfit from `<image2>`" with two full-body
pictures, the model drew both women side by side (verified). To put one
person into another picture's outfit, make picture 1 a tight crop of the face
and picture 2 the outfit photo (verified the same way). Say plainly what
comes from which picture.

**How the prompt names the pictures is a model convention, not part of the
API.** Use the wording the model was trained with:

| Model family | Refer to pictures as | Status |
|---|---|---|
| Qwen-Image-2.1 on TheNoise (`thenoise` recipe) | `<image1>`, `<image2>` | verified live |
| FLUX.2 Klein | "the woman from image 1", "the outfit from image 2" | per Black Forest Labs docs |
| Qwen-Image-Edit 2509 / 2511 | plain roles or "Figure 1" | per Qwen's examples |

"Verified live" means it was run against the reference server; the other rows
were not. `references/image-api.md` has the details and the dates.

**PNG or JPEG only.** The server forwards reference bytes untouched, so a
WebP, AVIF or HEIC file would reach the model as the wrong thing. The client
reads the type from the file's first bytes (a `.jpg` that is really a PNG is
fine) and refuses anything else with exit 2, because it cannot convert:
convert first, then call.

**An omitted `--size` follows the first reference**, scaled down to the
model's `soft_pixel_cap` when it is larger. Pass `--size` when the dimensions
matter; `--json` reports what you actually got.

**Give the model options it has no trustworthy defaults for.** `models --json`
shows each model's `recipe_options`. An empty `{}` means the server will run
the backend's generic fallback (20 steps, guidance 7.0), which suits few
checkpoints: pass `--steps` and `--cfg` yourself. Distilled "Turbo" models run
with few steps and `--cfg 1`.

**Use a model that can actually do it.** `edit` needs the `edit` label. A
model whose only reference method is `vision` (Krea 2, MOSS-Image) looks at
the picture and steers the result without repainting it. `variation` is served
by stable-diffusion.cpp models that also edit (`sd-cpp` recipe plus `edit`
label); `thenoise` models refuse it with "Image variations not supported by
thenoise", and a model that cannot serve the route can leave the backend
unresponsive for about 20 seconds until the server's watchdog resets it.
`upscale` needs the `upscaling` label (400 otherwise).

**`--mask` is accepted, but do not rely on it.** The API documents a PNG mask
("white areas are edited and black areas are kept"), yet on the reference
server the `thenoise` backend ignored it: a request to turn hair red did so
while the hair was black in the mask. Whether other backends honor it was not
checked. Say in the prompt what must stay unchanged.

**Know what `variation` returns, and pass `--size`.** It keeps the layout and
re-renders every detail (a headband turns into a different headband), it has
no seed, so each call is a new render, and it takes about a minute per
1024x1024 image on the reference server. Without `--size` you get the model's
registered default, which for `Flux-2-Klein-9B-GGUF` is 256x256. Reach for
`upscale` when the picture must stay the same.

**Upscale takes its factor from the model** (`RealESRGAN-x4plus` is 4x). There
is no factor flag: the API's `upscale_factor` applies to TheNoise upscalers
only and could not be verified. `--json` gives the resulting width and height.

## 5. What the server does that surprises people

- The first request to a model pays its load time: seconds for a small model,
  up to a minute for a large one. That is a load, not a hang.
- A server configured with one image slot evicts the loaded image model when
  you ask for another, and each swap costs about a minute. Group work by
  model instead of alternating.
- A request repeated byte for byte may be answered from a cache with identical
  pixels. Change `--seed` when you want a different take from `generate` or
  `edit`.
- `LEMONADE_TIMEOUT` is the whole wait in the Node.js client and the wait per
  network operation in the Python one.

## 6. Examples

`FACE`, `SECOND` and `SMALL` are PNG or JPEG files you point at real pictures
(two different people for `FACE` and `SECOND`). The model ids are the ones of
the reference server; take yours from `models`.

```bash
# 1. one reference: keep the person, change the scene
"${LM[@]}" edit --model Qwen-Image-2.1-Turbo-INT8 --image "$FACE" \
  --prompt "The same woman as in <image1>, now seated on a red velvet sofa in an elegant hotel lobby" \
  --out seated.png

# 2. two references: the people from two pictures in one scene
"${LM[@]}" edit --model Qwen-Image-2.1-Turbo-INT8 --image "$FACE" --image "$SECOND" \
  --prompt "The woman from <image1> and the woman from <image2> standing side by side in a bright modern art gallery" \
  --json

# 3. a new render of one picture (stable-diffusion.cpp models only; --size because this one defaults to 256x256)
"${LM[@]}" variation --model Flux-2-Klein-9B-GGUF --image "$FACE" --size 1024x1024

# 4. a larger copy of one picture
"${LM[@]}" upscale --model RealESRGAN-x4plus --image "$SMALL" --out big.png --json
```

## 7. Tests and the deeper reference

Both test suites run offline against a local mock server and need no Lemonade
Server:

```bash
python3 -B -m unittest discover -s "$SKILL_DIR/tests" -p conformance.py
node --test "$SKILL_DIR/tests/conformance.mjs"
```

Each runs every case in `tests/cases.json` against every installed client and,
when both runtimes are present, asserts that the two clients send the same
request and print the same bytes. With one runtime missing the other's tests
are skipped, never failed. Adding an option? Add a case; it is then checked
in both clients.

The runners also run the runtime-selection snippet above as written, and
check their own client directly: configuration defaults, the words for a
failed connection, and that it imports nothing beyond its runtime's standard
library.

Read `references/image-api.md` when you need the endpoint and parameter tables,
the response and error shapes, the per-model settings, which models serve
variations, or the limits (non-ASCII file names, whole files held in memory,
the runtimes the clients were actually executed on).
