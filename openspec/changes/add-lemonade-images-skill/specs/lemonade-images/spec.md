## Purpose

Lets agents call Lemonade Server's image generation, editing, variation and upscaling API correctly from any machine that has Python or Node.js: reference images passed the way the API expects, models chosen by discovery rather than guesswork, and identical behavior whichever runtime runs the client.

## ADDED Requirements

### Requirement: Runtime-selected single-file client
The skill SHALL ship one self-contained client file per runtime, one for Python and one for Node.js, each free of third-party packages, and the two files SHALL expose the same commands, options, output and exit codes.

#### Scenario: Only Python is installed
- **WHEN** the machine has `python3` and no `node`
- **THEN** the skill runs the Python client and every command behaves as specified in this document

#### Scenario: Only Node.js is installed
- **WHEN** the machine has `node` and no `python3`
- **THEN** the skill runs the Node.js client and every command behaves as specified in this document

#### Scenario: Both runtimes are installed
- **WHEN** both `python3` and `node` are available and `LEMONADE_SKILL_RUNTIME` is unset
- **THEN** the skill runs the Python client

#### Scenario: Runtime override
- **WHEN** `LEMONADE_SKILL_RUNTIME` is set to `node` or `python`
- **THEN** the skill runs that runtime's client, and if that runtime is not installed it reports the mismatch instead of falling back to the other one

#### Scenario: No supported runtime
- **WHEN** neither Python 3.8+ nor Node.js 18+ is available
- **THEN** the skill states the requirement and makes no request

### Requirement: Server connection configuration
The client SHALL read the server base URL from `LEMONADE_URL` (default `http://localhost:13305`), the API key from `LEMONADE_API_KEY`, and the request timeout in seconds from `LEMONADE_TIMEOUT` (default `1200`; any other value SHALL be a number from 0.0001 to 9007199254740991, or it is a usage error).

#### Scenario: Defaults
- **WHEN** none of the three variables is set
- **THEN** requests go to `http://localhost:13305` with no `Authorization` header and a 1200-second timeout

#### Scenario: API key is sent only when configured
- **WHEN** `LEMONADE_API_KEY` is set
- **THEN** every request carries `Authorization: Bearer <key>`, and when it is unset no `Authorization` header is sent

#### Scenario: Trailing slash in the URL
- **WHEN** `LEMONADE_URL` ends with one or more slashes
- **THEN** the client strips them so request paths are never doubled

#### Scenario: Server does not answer in time
- **WHEN** the server has not responded within the configured timeout
- **THEN** the client exits with code 1, names the URL and the timeout on stderr, and leaves no output file behind

### Requirement: Command-line surface
The client SHALL offer exactly these commands and options, and reject anything else as a usage error (exit code 2):

- `models [--all] [--json]`
- `generate --model ID (--prompt TEXT | --prompt-file FILE) [--size WIDTHxHEIGHT] [--steps N] [--cfg X] [--seed S] [--n K] [--out FILE | --out-dir DIR] [--json]`
- `edit` with the same options as `generate` plus `--image FILE` (repeatable, at least one) and `[--mask FILE]`
- `variation --model ID --image FILE [--size WIDTHxHEIGHT] [--n K] [--out FILE | --out-dir DIR] [--json]`
- `upscale --model ID --image FILE [--out FILE | --out-dir DIR] [--json]`

`--prompt` and `--prompt-file` SHALL be accepted only by `generate` and `edit`, which require exactly one of them. `--out` and `--out-dir` SHALL be mutually exclusive.

#### Scenario: Prompt from a file
- **WHEN** `--prompt-file` names a readable UTF-8 file
- **THEN** the file's content with trailing whitespace removed is used as the prompt, so prompts too long for a command line still work

#### Scenario: Conflicting options
- **WHEN** both `--prompt` and `--prompt-file` are given, or both `--out` and `--out-dir`, or neither prompt option is given to `generate` or `edit`
- **THEN** the client exits with code 2 and explains the conflict without sending a request

#### Scenario: An option the command does not take
- **WHEN** a prompt option is passed to `variation` or `upscale`, `--steps`, `--cfg` or `--seed` is passed to `variation` or `upscale`, or `--size` or `--n` is passed to `upscale`
- **THEN** the client exits with code 2 naming the option as unsupported for that command and sends nothing

#### Scenario: Model is never guessed
- **WHEN** `--model` is omitted
- **THEN** the client exits with code 2 with the message `--model is required; list model ids with: lemonade_images models`; it does not pick a model on its own

#### Scenario: Unknown option or command
- **WHEN** an option or command outside this surface is passed
- **THEN** the client exits with code 2, prints a short usage line followed by the reason to stderr, and sends nothing

#### Scenario: Abbreviated option
- **WHEN** an option is shortened, as in `models --js` or `generate --mod M --prompt p`
- **THEN** the client exits with code 2 without sending anything: it never completes an option's name, so the first is reported as an unrecognized argument and the second as a missing `--model`

### Requirement: Model discovery
The `models` command SHALL list models from `GET /v1/models`. By default it SHALL show only downloaded models carrying an `image`, `edit` or `upscaling` label; with `--all` it SHALL also list catalog models that are not downloaded. Each entry SHALL show the model id, its recipe, its size and its labels.

#### Scenario: Default listing
- **WHEN** `models` is run without options
- **THEN** one line is printed per downloaded model with an `image`, `edit` or `upscaling` label, in the server's order, containing id, recipe, size and labels

#### Scenario: Including undownloaded models
- **WHEN** `models --all` is run
- **THEN** the request asks the server for undownloaded models too, and entries that are not downloaded are marked so they can be told apart

#### Scenario: Machine-readable listing
- **WHEN** `models --json` is run
- **THEN** one JSON array is printed on stdout with one object per listed model holding `id`, `recipe`, `size`, `labels`, `downloaded` and `recipe_options`

#### Scenario: Server unreachable
- **WHEN** the models request fails
- **THEN** the client exits with code 1 and reports the failure on stderr with nothing on stdout

### Requirement: Text-to-image generation
The `generate` command SHALL send `POST /v1/images/generations` with a JSON body containing `model`, `prompt` and `response_format` set to `b64_json`, and containing `size`, `steps`, `cfg_scale`, `seed` and `n` only when the corresponding option was given, so that omitted options leave the model's own defaults in force.

#### Scenario: Minimal request
- **WHEN** `generate --model M --prompt "a fox in the snow"` is run
- **THEN** the request body has exactly the keys `model`, `prompt` and `response_format`

#### Scenario: Explicit sampling options
- **WHEN** `--size 1024x768 --steps 8 --cfg 2.5 --seed 42 --n 3` are given
- **THEN** the body carries `size` as the given string and `steps`, `cfg_scale`, `seed`, `n` as the given numbers

#### Scenario: Option values are validated before sending
- **WHEN** `--size` is not `WIDTHxHEIGHT` with positive integers, `--steps` is below 1 or above 9007199254740991, `--cfg` is not a number from 0.0001 to 9007199254740991, `--seed` is not an integer within -9007199254740991 and 9007199254740991, or `--n` is outside 1 to 10
- **THEN** the client exits with code 2, names the offending option, and sends nothing

#### Scenario: Numbers at the limits are written the same way by both clients
- **WHEN** `--cfg 0.0001`, `--steps 9007199254740991` and `--seed -9007199254740991` are given
- **THEN** both clients send exactly `0.0001`, `9007199254740991` and `-9007199254740991`, as numbers in a JSON body and as text in a multipart field

### Requirement: Image editing with reference images
The `edit` command SHALL send `POST /v1/images/edits` as multipart form data containing `model`, `prompt` and `response_format` set to `b64_json`. Exactly one reference image SHALL be uploaded under the field name `image`; two or more reference images SHALL be uploaded as the field name `image[]`, repeated once per image in the order given on the command line. An optional `mask` and the sampling options SHALL follow the same rules as `generate`, with `mask` uploaded under the field name `mask`.

#### Scenario: Single reference
- **WHEN** `edit` is run with one `--image`
- **THEN** the request contains one file part named `image` and no part named `image[]`

#### Scenario: Multiple references keep their order
- **WHEN** `edit` is run with `--image a.png --image b.jpg`
- **THEN** the request contains exactly two file parts named `image[]`, `a.png` first and `b.jpg` second, and no part named `image`, so the prompt can refer to them as the first and second picture

#### Scenario: Mask
- **WHEN** `--mask m.png` is given
- **THEN** a file part named `mask` carrying that file is included after the reference images

#### Scenario: Edit without a reference
- **WHEN** `edit` is run without `--image`
- **THEN** the client exits with code 2 and sends nothing

#### Scenario: Output size is left to the server
- **WHEN** `--size` is omitted
- **THEN** no `size` is sent and the server decides the dimensions from the first reference image

### Requirement: Image variation
The `variation` command SHALL send `POST /v1/images/variations` as multipart form data containing `model` and `response_format` set to `b64_json`, exactly one source image under the field name `image`, and `size` and `n` only when the corresponding option was given. It SHALL NOT send a prompt, because the endpoint ignores one, and SHALL offer no steps, guidance or seed, because the endpoint accepts none.

#### Scenario: Request shape
- **WHEN** `variation --model M --image a.png` is run
- **THEN** the request is multipart with the text fields `model` and `response_format` and exactly one file part named `image`, and contains neither a `prompt` field nor a part named `image[]`

#### Scenario: Size and count
- **WHEN** `--size 1024x768 --n 2` are given
- **THEN** the request carries `size` as the given string and `n` as the given number, and two images are written

#### Scenario: More than one source image
- **WHEN** more than one `--image` is given
- **THEN** the client exits with code 2 stating that a variation takes exactly one source image, and sends nothing

#### Scenario: No seed is sent
- **WHEN** `variation` is run
- **THEN** no `seed` is sent, and the skill's guidance states that repeating the command gives a new render

### Requirement: Image upscaling
The `upscale` command SHALL send `POST /v1/images/upscale` a JSON body holding exactly two keys, `model` and `image`, the latter being the source file's bytes encoded as base64. It SHALL offer no size, count, steps, guidance, seed or upscale factor, because the upscale factor is set by the model. Exactly one image SHALL be written.

#### Scenario: Request body
- **WHEN** `upscale --model U --image a.png` is run
- **THEN** the JSON body has exactly the keys `model` and `image`, and decoding `image` gives back the bytes of `a.png`

#### Scenario: JPEG source
- **WHEN** `upscale --model U --image a.jpg` is run
- **THEN** the JPEG bytes are sent unchanged as `image`

#### Scenario: Resulting size is reported
- **WHEN** the server returns a 4096 by 4096 image for a 1024 by 1024 source
- **THEN** `--json` reports `width` 4096 and `height` 4096, which is how a caller learns the factor the model applied

#### Scenario: Model without the upscaling label
- **WHEN** the server answers 400 because the model has no `upscaling` label
- **THEN** the client exits with code 1 and passes the server's explanation through on stderr

### Requirement: Reference image validation
Before any request, the client SHALL check that every `--image` and `--mask` file exists and is readable, and SHALL determine its type from its first bytes, not from its file name. References SHALL be PNG or JPEG, for `edit`, `variation` and `upscale` alike; the mask SHALL be PNG. Each file part SHALL carry its base file name and the content type `image/png` or `image/jpeg` matching its actual content.

#### Scenario: Unsupported reference format
- **WHEN** a `--image` file is a GIF, WebP or any format other than PNG or JPEG
- **THEN** the client exits with code 2, states that only PNG and JPEG references are accepted and that the file must be converted first, and sends nothing

#### Scenario: Missing file
- **WHEN** an `--image` or `--mask` path does not exist
- **THEN** the client exits with code 2 naming that path and sends nothing

#### Scenario: File name disagrees with content
- **WHEN** a file named `photo.jpg` starts with the PNG signature
- **THEN** it is accepted and sent as `photo.jpg` with content type `image/png`

#### Scenario: Mask is not PNG
- **WHEN** `--mask` names a JPEG file
- **THEN** the client exits with code 2 stating that the mask must be a PNG and sends nothing

#### Scenario: JPEG on the variation and upscaling endpoints
- **WHEN** a JPEG file is passed as the `--image` of `variation` or `upscale`
- **THEN** it is accepted and sent unchanged, although the API documents those endpoints as PNG-only, because the reference server accepts JPEG

### Requirement: Output files
The client SHALL decode every image in the server response and write each one to disk as a file, printing one absolute path per line on stdout. With `--out FILE` and a single image, that exact path SHALL be used. Otherwise files SHALL be written under `--out-dir` (default: the current directory) with names that cannot collide between runs: `lemonade-<generate|edit|variation|upscale>-<UTC timestamp YYYYMMDD-HHMMSS>-<index starting at 1>.png`.

#### Scenario: Single image to a named file
- **WHEN** the server returns one image and `--out out.png` is given
- **THEN** the image is written to `out.png` (replacing an existing file) and its absolute path is printed

#### Scenario: Several images
- **WHEN** the server returns three images and no `--out` is given
- **THEN** three files are written to the output directory with indexes 1, 2 and 3, and their three absolute paths are printed in response order

#### Scenario: Named file with several images requested
- **WHEN** `--out` is combined with `--n` greater than 1
- **THEN** the client exits with code 2 and sends nothing

#### Scenario: Response holds no usable image
- **WHEN** the response has no image entries or an entry is not valid base64 image data
- **THEN** the client exits with code 1 saying the response held no image, and no empty or partial file is left on disk

#### Scenario: A name that is already taken
- **WHEN** a file with the name the client would use already exists in the output directory
- **THEN** the client writes under the next free index, leaves the existing file untouched, and prints the path it wrote

### Requirement: Machine-readable output
With `--json`, `generate`, `edit`, `variation` and `upscale` SHALL print one JSON object on stdout instead of paths, holding `model`, `created` (as returned by the server) and `files`, a list with one object per image holding `path`, `width` and `height` read from the written PNG. `models --json` SHALL print the array described under model discovery.

#### Scenario: JSON for one image
- **WHEN** `generate --json --model M --prompt "..." --out out.png` succeeds
- **THEN** stdout is a single JSON object with `model`, `created` and `files: [{path, width, height}]` and nothing else

#### Scenario: Dimensions reflect what the server produced
- **WHEN** `edit` is run without `--size` and the server returns a 1024 by 1024 image
- **THEN** the JSON reports `width` 1024 and `height` 1024, which is how a caller learns what size the first reference implied

### Requirement: Error reporting
A server response outside the 2xx range SHALL make the client exit with code 1 and write `ERROR: <status> <METHOD> <path>: <response body>` to stderr, truncating the body at 2000 characters. A network failure SHALL exit with code 1 with `ERROR: ` followed by the reason. Usage and validation failures SHALL exit with code 2 with the reason on stderr. In every failure case stdout SHALL stay empty.

#### Scenario: Unknown model
- **WHEN** the server answers 404 to a `generate` request
- **THEN** the client exits with code 1 and stderr begins with `ERROR: 404 POST /v1/images/generations:` followed by the server's message

#### Scenario: Server rejects a value
- **WHEN** the server answers 400 because it cannot serve a size
- **THEN** the client exits with code 1 and passes the server's explanation through on stderr

#### Scenario: Nothing listening
- **WHEN** the connection to the server is refused
- **THEN** the client exits with code 1 and stderr is exactly `ERROR: cannot reach <server base URL>: connection refused`

#### Scenario: Server name that does not resolve
- **WHEN** the server's host name cannot be resolved
- **THEN** the client exits with code 1 and stderr is exactly `ERROR: cannot reach <server base URL>: host not found`

### Requirement: Identical behavior across runtimes
For the same command line and the same server responses, both clients SHALL print byte-identical stdout, write the same stderr line and exit with the same code. The requests they send SHALL be identical in method, path, field names, field order, file order, file names, content types and file bytes; only the multipart boundary may differ. Numeric values SHALL be written the same way by both clients, so a guidance scale of 1, 2.5 and 7 is sent as `1`, `2.5` and `7`. The words for a failed connection are part of that line: both clients say `connection refused`, `host not found`, `connection reset`, `connection aborted`, `no route to host`, `network unreachable` or `name resolution failed`, and fall back to the runtime's own text only for a failure that is none of these.

#### Scenario: Same request from both clients
- **WHEN** both clients are run with `edit --model M --image a.png --image b.jpg --prompt "..." --steps 35 --cfg 1`
- **THEN** both send `POST /v1/images/edits` with the same text fields in the same order and the same two `image[]` parts in the same order

#### Scenario: Same output from both clients
- **WHEN** both clients receive the same successful response for the same command
- **THEN** their stdout lines and exit codes are identical

### Requirement: Skill guidance on passing images correctly
The skill's instructions SHALL direct an agent to run `models` before any generation call, explain the single-versus-multiple reference rule and the ordering guarantee, give the prompt wording that each documented model family expects for referring to uploaded pictures, and warn about the behaviors that make calls fail or mislead: references must be PNG or JPEG, an omitted `size` follows the first reference, the model must carry the `edit` label, models whose only reference method is `vision` steer the result without repainting the input, a model registered without `recipe_options` runs with the backend's generic defaults of 20 steps and guidance 7.0, the first request to a model pays its load time, and a server configured with a single image slot evicts the previous image model when another is requested. For variations and upscaling the instructions SHALL say which models can serve variations (the route is verified only with a stable-diffusion.cpp model that also edits; `thenoise` models refuse it, and asking a model that cannot serve it can reset the backend), that a variation keeps the layout but renders new details and cannot be seeded, and that upscaling needs a model carrying the `upscaling` label and takes its factor from that model.

#### Scenario: Agent follows the documented flow
- **WHEN** an agent asks the skill to edit with two reference pictures
- **THEN** it lists models first, passes both pictures with `--image` in the intended order, and writes the prompt with the wording given for that model family

#### Scenario: Agent chooses a model for a variation
- **WHEN** an agent asks the skill for a variation of a picture
- **THEN** it lists models first and picks a downloaded stable-diffusion.cpp model that also carries the `edit` label, and does not try a `thenoise` model

#### Scenario: Guidance distinguishes verified from unverified
- **WHEN** the skill documents a model family's prompt wording
- **THEN** each wording is marked as verified against a live server or as taken from the model's documentation and not yet verified, so an agent knows which claims it can rely on

### Requirement: Conformance tests without a server
The skill SHALL ship tests that run with each runtime's standard test runner, need no network and no Lemonade Server, exercise every command and every validation above through a local mock server, compare each client's request against shared expected-request cases, run SKILL.md's runtime-selection snippet as written, and check each client directly: its configuration defaults, the words it uses for a failed connection, and that it imports nothing beyond its runtime's standard library. When both runtimes are installed, the tests SHALL also assert that the two clients behave identically; when one is missing, those parity checks are skipped rather than failed.

#### Scenario: Tests with only one runtime
- **WHEN** the test runner of an installed runtime is executed on a machine without the other runtime
- **THEN** the tests for the installed client pass or fail on their own, and the parity checks are reported as skipped

#### Scenario: Tests with both runtimes
- **WHEN** both runtimes are installed
- **THEN** every shared case is executed against both clients and passes only if both produce the expected request and identical output

#### Scenario: Checks beyond the cases
- **WHEN** either runner is executed
- **THEN** SKILL.md's runtime-selection snippet is run under `PATH` values holding only stub commands, and the runner's own client is checked for its configuration defaults, its words for a failed connection and its imports, all without a server
