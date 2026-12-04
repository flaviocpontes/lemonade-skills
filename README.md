# lemonade-skills

Agent skills for [Lemonade Server](https://lemonade-server.ai/), the local AI runtime with a CLI and API endpoints. A skill is a `SKILL.md` that an AI agent loads when a request matches its description, together with the scripts and notes it points to. Each skill is one self-contained directory under `skills/`, and nothing in it needs installing: the clients run on the Python or Node.js standard library alone.

## Skills

| Skill | What it does |
|---|---|
| [`lemonade-images`](skills/lemonade-images/) | Calls the image API: list models, generate, edit with one or several reference images, vary, upscale. |

Chat, speech, 3D and model lifecycle are out of scope here: they belong to the separate `lemonade-server` skill, which is not in this repository.

## Requirements

- **One of** Python 3.8+ or Node.js 18+ to run a client. Only Python 3.14 and Node.js 24 have been executed so far; the lower limits hold by construction, not by test runs.
- **Both** runtimes for the test suites to check that the two clients behave identically.
- A reachable Lemonade Server for real calls. The tests need none: they run offline against a local mock server.
- The OpenSpec CLI (`npm install -g @fission-ai/openspec@latest`), only to work on specs and change proposals.

## Install a skill

There is no installer. Copy the skill directory into your agent's skills folder; for OpenCode that is `~/.config/opencode/skills/` (every project) or `.opencode/skills/` (one project):

```bash
mkdir -p ~/.config/opencode/skills/lemonade-images
cp -r skills/lemonade-images/. ~/.config/opencode/skills/lemonade-images/
```

Start a new session and the skill is there. After editing it in the repository, run the same two lines again: the installed copy is not live. Keep the directory named `lemonade-images`, because a skill's id is its directory name, and copy rather than symlink: OpenCode loads a symlinked skill but lists none of its files (checked on 2026-12-04).

## Quick start

Each script is a plain command-line tool, so a person can call the API without an agent. Both take the same arguments. Model ids belong to the server and drift, so take them from `models`, never from memory:

```bash
S=skills/lemonade-images/scripts

# 1. The models that can generate, edit or upscale (--all for the rest, --json for details)
python3 $S/lemonade_images.py models

# 2. Generate
python3 $S/lemonade_images.py generate --model <ID> --prompt "a red bicycle leaning on a stone wall" --out bicycle.png

# 3. Edit: one --image per reference, in prompt order
python3 $S/lemonade_images.py edit --model <ID> --image face.png --image outfit.png \
  --prompt "The woman from <image1> wearing the outfit from <image2>" --json

# 4. The Node.js twin
node $S/lemonade_images.mjs upscale --model <ID> --image small.png --out big.png
```

How a prompt refers to the pictures is a convention of the model family, not of the API; the table is in `SKILL.md`.

## Commands

| Command | Does | Needs |
|---|---|---|
| `models` | Lists the models that can generate, edit or upscale | |
| `generate` | Text to image | a model with the `image` label |
| `edit` | Reference images plus an instruction; repeat `--image` in prompt order | the `edit` label |
| `variation` | A new render of one picture; no prompt, no seed | a stable-diffusion.cpp model that also edits |
| `upscale` | A larger copy of one picture; the model sets the factor | the `upscaling` label |

`--model` is mandatory everywhere except `models`. On success the client prints one absolute path per image, or a JSON object with `--json`; without `--out`, images land in the current directory as `lemonade-<command>-<UTC timestamp>-<n>.png`. Exit codes: `0` success, `1` runtime or server failure (stderr starts with `ERROR:`), `2` usage error (a usage line plus `error: ...`, and nothing was sent). stdout is empty whenever the exit code is not 0.

## Configuration

| Variable | Default | |
|---|---|---|
| `LEMONADE_URL` | `http://localhost:13305` | Base URL of the server |
| `LEMONADE_API_KEY` | none | Sent as a Bearer token |
| `LEMONADE_TIMEOUT` | `1200` | Seconds to wait; the first request to a model pays its load time |
| `LEMONADE_SKILL_RUNTIME` | automatic | `python` or `node`; without it the skill takes Python, then Node.js |

The rules that make calls work, such as which settings to pass for which model and what the server does that surprises people, are in [`skills/lemonade-images/SKILL.md`](skills/lemonade-images/SKILL.md). The evidence behind them, with dates, is in [`references/image-api.md`](skills/lemonade-images/references/image-api.md).

## Tests

```bash
python3 -B -m unittest discover -s skills/lemonade-images/tests -p conformance.py
node --test skills/lemonade-images/tests/conformance.mjs
```

Both suites run offline. Each runs every case in `tests/cases.json` against every installed client and, when both runtimes are present, asserts that the two send the same request and print the same bytes; a missing runtime turns its tests into skips, never failures. `-B` keeps Python from leaving bytecode caches in the skill directory.

## Repository layout

```
skills/
  lemonade-images/
    SKILL.md                  the skill: when to use it, the commands, how to pass images
    references/image-api.md   endpoints, per-model notes, what was verified and when
    scripts/                  lemonade_images.py and lemonade_images.mjs
    tests/                    cases.json, conformance.py, conformance.mjs
openspec/                     specs and change proposals
  specs/                      what the skills must do
  changes/                    changes in progress; archive/ holds completed ones
.agents/ .claude/ .opencode/  OpenSpec's skills and commands for each AI tool
```

## OpenSpec

Work is planned with [OpenSpec](https://github.com/fission-ai/openspec). A change is written up first under `openspec/changes/<name>/` (proposal, design, spec deltas, tasks), then implemented, verified and archived, which merges its deltas into `openspec/specs/`. In a session with one of the configured tools, the `/opsx-*` commands lead through it (`/opsx-propose`, `/opsx-apply`, `/opsx-verify`, `/opsx-archive`). From the shell:

```bash
openspec list                        # changes in progress
openspec list --specs                # specs
openspec validate <change> --strict  # check a change's documents
openspec archive <change> -y         # archive a completed change and update the specs
openspec update                      # regenerate the tool files after upgrading the CLI
```

Commit `openspec/` together with `.agents/`, `.claude/` and `.opencode/`: those generated files are what tell each tool about the workflow, and `openspec update` refreshes them.

## Adding a skill

- One directory per skill under `skills/`, named after the skill.
- Keep the two clients of `lemonade-images` in step: a new option is one case in `tests/cases.json`, checked in both runtimes.
- Run both suites before committing, and refresh any installed copy afterwards.
