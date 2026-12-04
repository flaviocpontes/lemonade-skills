#!/usr/bin/env node
/**
 * lemonade_images.mjs - single-file client for Lemonade Server's image API.
 *
 * Needs only Node.js 18+ and its built-in modules (no npm install).
 * scripts/lemonade_images.py is its Python twin; the two behave identically,
 * which tests/conformance.mjs checks.
 *
 *   node lemonade_images.mjs models [--all] [--json]
 *   node lemonade_images.mjs generate --model ID (--prompt TEXT | --prompt-file FILE)
 *                                   [--size WxH] [--steps N] [--cfg X] [--seed S] [--n K]
 *                                   [--out FILE | --out-dir DIR] [--json]
 *   node lemonade_images.mjs edit     (same options as generate) --image FILE [--image FILE ...] [--mask FILE]
 *   node lemonade_images.mjs variation --model ID --image FILE [--size WxH] [--n K] [--out FILE | --out-dir DIR] [--json]
 *   node lemonade_images.mjs upscale  --model ID --image FILE [--out FILE | --out-dir DIR] [--json]
 *
 * Configuration comes from the environment:
 *   LEMONADE_URL       base URL of the server       (default http://localhost:13305)
 *   LEMONADE_API_KEY   sent as a Bearer token       (default: none)
 *   LEMONADE_TIMEOUT   seconds to wait per request  (default 1200; a model loads on first use)
 *
 * Output: one absolute path per image on stdout, or a single JSON object with
 * --json. Errors go to stderr as "ERROR: ...". Exit codes: 0 success, 1 runtime
 * or server error, 2 usage or validation error (nothing is sent in that case).
 */
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const VERSION = '1.0';
const DEFAULT_URL = 'http://localhost:13305';
const DEFAULT_TIMEOUT = 1200;
const COMMANDS = ['models', 'generate', 'edit', 'variation', 'upscale'];
const IMAGE_LABELS = ['image', 'edit', 'upscaling'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const USAGE = 'usage: lemonade_images <command> [options]\ncommands: models, generate, edit, variation, upscale';
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
// Numbers are accepted only where both runtimes write them identically: integers
// up to 2^53 - 1, and fractions from 0.0001 up (below that Python switches to
// exponent notation and this runtime does not).
const MAX_SAFE = 9007199254740991;
const SMALLEST_FRACTION = 0.0001;
const MODEL_REQUIRED = '--model is required; list model ids with: lemonade_images models';
const USER_AGENT = `lemonade-images/${VERSION} (node.js)`;
const HELP = `${USAGE}

Client for Lemonade Server's image API. Configuration: LEMONADE_URL, LEMONADE_API_KEY, LEMONADE_TIMEOUT.

commands:
  models      list the models that can generate, edit or upscale images
  generate    create an image from a text prompt
  edit        edit reference images as a prompt describes (repeat --image, in prompt order)
  variation   render a new take on one image (no prompt, no seed)
  upscale     enlarge one image with an upscaling model

options per command:
  models       [--all] [--json]
  generate     --model ID (--prompt TEXT | --prompt-file FILE) [--size WxH] [--steps N] [--cfg X]
               [--seed S] [--n K] [--out FILE | --out-dir DIR] [--json]
  edit         the options of generate, plus --image FILE (repeat for several references) [--mask FILE]
  variation    --model ID --image FILE [--size WxH] [--n K] [--out FILE | --out-dir DIR] [--json]
  upscale      --model ID --image FILE [--out FILE | --out-dir DIR] [--json]

  --model ID     model id, taken from the models command
  --image FILE   PNG or JPEG image; for edit, one --image per reference in prompt order
  --mask FILE    PNG mask: white is edited, black is kept
  --size WxH     output size; omitted, the server decides
  --n K          number of images, 1 to 10
  --steps N      denoising steps      --cfg X  guidance scale      --seed S  seed
  --out FILE     write the image to this exact path (only with --n 1)
  --out-dir DIR  write auto-named images here (default: current directory)
  --all          also list models that are not downloaded
  --json         print JSON instead of one line per model / per image
  -h, --help     show this help message
`;

// Which options each command takes. `values` take an argument, `flags` do not.
const GRAMMAR = {
  models: { flags: ['all', 'json'], values: [], required: [] },
  generate: {
    flags: ['json'],
    values: ['model', 'prompt', 'prompt-file', 'size', 'steps', 'cfg', 'seed', 'n', 'out', 'out-dir'],
    required: ['model'], promptRequired: true,
  },
  edit: {
    flags: ['json'],
    values: ['model', 'prompt', 'prompt-file', 'image', 'mask', 'size', 'steps', 'cfg', 'seed', 'n', 'out', 'out-dir'],
    required: ['model', 'image'], promptRequired: true,
  },
  variation: {
    flags: ['json'],
    values: ['model', 'image', 'size', 'n', 'out', 'out-dir'],
    required: ['model', 'image'],
  },
  upscale: {
    flags: ['json'],
    values: ['model', 'image', 'out', 'out-dir'],
    required: ['model', 'image'],
  },
};
const KEY_OF = { 'prompt-file': 'promptFile', 'out-dir': 'outDir' };

let baseUrl = DEFAULT_URL;
let apiKey = '';
let timeoutSeconds = DEFAULT_TIMEOUT;

// ---------------------------------------------------------------- failures and output

class UsageError extends Error {} // exit 2, before anything is sent
class RuntimeError extends Error {} // exit 1

function usageError(message) {
  throw new UsageError(message);
}

function runtimeError(message) {
  throw new RuntimeError(message);
}

function out(text) {
  process.stdout.write(`${text}\n`);
}

const quoted = (text) => `'${text}'`;

// ---------------------------------------------------------------- the grammar

const looksLikeOption = (token) =>
  token.length > 1 && token[0] === '-' && !/^-(?:\d+|\d*\.\d+)$/.test(token); // "-5" is a value

function convert(name, raw) {
  const bad = (text) => usageError(`argument --${name}: ${text}`);
  const int = () => {
    if (!/^[+-]?\d+$/.test(raw)) bad(`invalid int value: ${quoted(raw)}`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) bad(`must be between -${MAX_SAFE} and ${MAX_SAFE}`);
    return value;
  };
  switch (name) {
    case 'seed': return int();
    case 'steps': { const value = int(); if (value < 1) bad('must be 1 or more'); return value; }
    case 'n': { const value = int(); if (value < 1 || value > 10) bad('must be between 1 and 10'); return value; }
    case 'cfg': {
      if (!NUMBER.test(raw)) bad(`invalid float value: ${quoted(raw)}`);
      const value = Number(raw);
      if (!Number.isFinite(value) || value < SMALLEST_FRACTION) bad(`must be ${SMALLEST_FRACTION} or more`);
      if (value > MAX_SAFE) bad(`must be ${MAX_SAFE} or less`);
      return value;
    }
    case 'size':
      if (!/^[1-9]\d*x[1-9]\d*$/.test(raw)) bad(`invalid size value: ${quoted(raw)}`);
      return raw;
    default: return raw;
  }
}

function checkConflicts(name, args) {
  for (const [first, second] of [['prompt', 'prompt-file'], ['out', 'out-dir']]) {
    const other = name === first ? second : name === second ? first : null;
    if (other && (KEY_OF[other] ?? other) in args) {
      usageError(`argument --${name}: not allowed with argument --${other}`);
    }
  }
}

function parseArgv(argv) {
  if (argv.length === 0) usageError('the following arguments are required: command');
  const [command, ...tokens] = argv;
  if (!COMMANDS.includes(command)) {
    usageError(`argument command: invalid choice: ${quoted(command)} (choose from ${COMMANDS.join(', ')})`);
  }
  const spec = GRAMMAR[command];
  const args = { command };
  const extras = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    let name = null;
    let inline;
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      name = equals === -1 ? token.slice(2) : token.slice(2, equals);
      inline = equals === -1 ? undefined : token.slice(equals + 1);
    }
    if (name === null || !(spec.flags.includes(name) || spec.values.includes(name))) {
      extras.push(token);
      continue;
    }
    if (spec.flags.includes(name)) {
      if (inline !== undefined) usageError(`argument --${name}: ignored explicit argument ${quoted(inline)}`);
      args[KEY_OF[name] ?? name] = true;
      continue;
    }
    let raw = inline;
    if (raw === undefined) {
      const next = tokens[i + 1];
      if (next === undefined || looksLikeOption(next)) usageError(`argument --${name}: expected one argument`);
      raw = next;
      i += 1;
    }
    const value = convert(name, raw);
    checkConflicts(name, args);
    if (name === 'image') (args.image ??= []).push(value);
    else args[KEY_OF[name] ?? name] = value;
  }
  // Required options, in the same order as the Python client. --model has its own
  // message so that it points at the models command.
  if (spec.required.includes('model') && !('model' in args)) usageError(MODEL_REQUIRED);
  if (spec.required.includes('image') && !args.image) {
    usageError('the following arguments are required: --image');
  }
  if (spec.promptRequired && !('prompt' in args) && !('promptFile' in args)) {
    usageError('one of the arguments --prompt --prompt-file is required');
  }
  if (extras.length > 0) usageError(`unrecognized arguments: ${extras.join(' ')}`);
  if (!('outDir' in args)) args.outDir = '.';
  return args;
}

// ---------------------------------------------------------------- configuration

function loadConfig() {
  const rawUrl = (process.env.LEMONADE_URL ?? '').trim();
  baseUrl = (rawUrl || DEFAULT_URL).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(baseUrl)) {
    usageError(`LEMONADE_URL must be an http:// or https:// URL, got ${quoted(rawUrl)}`);
  }
  const rawTimeout = (process.env.LEMONADE_TIMEOUT ?? '').trim();
  timeoutSeconds = DEFAULT_TIMEOUT;
  if (rawTimeout) {
    timeoutSeconds = NUMBER.test(rawTimeout) ? Number(rawTimeout) : NaN;
    if (!(SMALLEST_FRACTION <= timeoutSeconds && timeoutSeconds <= MAX_SAFE)) {
      usageError(`LEMONADE_TIMEOUT must be between ${SMALLEST_FRACTION} and ${MAX_SAFE} seconds, got ${quoted(rawTimeout)}`);
    }
  }
  apiKey = (process.env.LEMONADE_API_KEY ?? '').trim();
}

// ---------------------------------------------------------------- HTTP

function reasonOf(error) {
  // Why a connection failed, in the words both clients use. fetch reports the
  // cause under error.cause; for a host with several addresses (localhost, the
  // default) that cause is an AggregateError whose own message is empty, and the
  // code is what says what happened.
  const KNOWN = {
    ECONNREFUSED: 'connection refused', ECONNRESET: 'connection reset', ECONNABORTED: 'connection aborted',
    EHOSTUNREACH: 'no route to host', ENETUNREACH: 'network unreachable',
    ENOTFOUND: 'host not found', EAI_AGAIN: 'name resolution failed',
  };
  const code = error?.cause?.code ?? error?.code;
  if (KNOWN[code]) return KNOWN[code];
  const nested = Array.isArray(error?.cause?.errors) ? error.cause.errors : [];
  return nested.find((item) => item?.message)?.message || error?.cause?.message || error?.message || String(error);
}

async function request(method, path, { body = null, contentType = null, query = null } = {}) {
  // Returns { status, data }; a non-2xx status is returned, not thrown.
  const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (contentType) headers['Content-Type'] = contentType;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutSeconds * 1000);
  try {
    const response = await fetch(baseUrl + path + (query ? `?${query}` : ''), {
      method, headers, body, signal: controller.signal,
    });
    return { status: response.status, data: Buffer.from(await response.arrayBuffer()) };
  } catch (error) {
    if (timedOut) {
      runtimeError(`timeout after ${timeoutSeconds} s waiting for ${method} ${path} on ${baseUrl}`);
    }
    runtimeError(`cannot reach ${baseUrl}: ${reasonOf(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function callJson(method, path, options) {
  const { status, data } = await request(method, path, options);
  const text = data.toString('utf8');
  if (status < 200 || status >= 300) runtimeError(`${status} ${method} ${path}: ${text.slice(0, 2000)}`);
  try {
    return JSON.parse(text);
  } catch {
    runtimeError('response was not JSON');
  }
}

// ---------------------------------------------------------------- files

function imageType(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (data.length >= 3 && data.subarray(0, 3).equals(JPEG_SIGNATURE)) return 'image/jpeg';
  return null;
}

async function readImage(option, path, mask = false) {
  // Exit 2 unless the file exists and has the type the API expects.
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) usageError(`${option} file not found: ${path}`);
  const data = await readFile(path).catch(() => usageError(`${option} file cannot be read: ${path}`));
  const kind = imageType(data);
  if (mask && kind !== 'image/png') usageError(`--mask must be a PNG: ${path}`);
  if (!mask && kind === null) usageError(`--image must be a PNG or JPEG; convert it first: ${path}`);
  return { data, kind };
}

function pngSize(data) {
  // [width, height] from the PNG header, or [null, null].
  if (data.length >= 24 && data.subarray(0, 8).equals(PNG_SIGNATURE) && data.toString('latin1', 12, 16) === 'IHDR') {
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  return [null, null];
}

async function writeExclusive(path, data) {
  const handle = await open(path, 'wx'); // fails with EEXIST instead of replacing
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

async function writeImages(images, command, outPath, outDir) {
  // Returns [[absolute path, bytes]]. Nothing is written unless every image
  // could be decoded, because decoding happens before this runs.
  if (outPath) {
    const target = resolve(outPath);
    if (dirname(target)) await mkdir(dirname(target), { recursive: true });
    await writeFile(target, images[0]);
    return [[target, images[0]]];
  }
  const folder = resolve(outDir || '.');
  await mkdir(folder, { recursive: true });
  // UTC, formatted YYYYMMDD-HHMMSS exactly like the Python client's strftime
  const stamp = new Date().toISOString().replace(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}).*$/, '$1$2$3-$4$5$6');
  const written = [];
  for (let index = 0; index < images.length; index++) {
    let candidate = index + 1;
    let target;
    for (;;) { // the next free index keeps names unique even within one second
      target = join(folder, `lemonade-${command}-${stamp}-${candidate}.png`);
      try {
        await writeExclusive(target, images[index]);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        candidate += 1;
      }
    }
    written.push([resolve(target), images[index]]);
  }
  return written;
}

// ---------------------------------------------------------------- requests

function decodeBase64(text) {
  // Strict like Python's base64.b64decode(validate=True): no padding or character is forgiven.
  if (typeof text !== 'string' || text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    return null;
  }
  return Buffer.from(text, 'base64');
}

function responseImages(payload) {
  const entries = payload && typeof payload === 'object' && Array.isArray(payload.data) ? payload.data : null;
  if (!entries || entries.length === 0) runtimeError('response held no usable image');
  return entries.map((entry) => {
    const data = decodeBase64(entry && typeof entry === 'object' ? entry.b64_json : null);
    if (!data || data.length === 0) runtimeError('response held no usable image');
    return data;
  });
}

function multipartBody(fields, files) {
  // fields: [[name, value]]; files: [[name, filename, content type, bytes]].
  // fetch sets the multipart Content-Type, boundary included.
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value);
  for (const [name, filename, type, data] of files) form.append(name, new Blob([data], { type }), filename);
  return form;
}

async function readPrompt(args) {
  if (args.prompt !== undefined) return args.prompt;
  const bytes = await readFile(args.promptFile).catch(
    () => usageError(`--prompt-file cannot be read as UTF-8: ${args.promptFile}`));
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    usageError(`--prompt-file cannot be read as UTF-8: ${args.promptFile}`);
  }
  return text.replace(/\s+$/, '');
}

function samplingFields(args, asText) {
  // Optional sampling options in a fixed order, only those that were given.
  const given = [['size', args.size], ['steps', args.steps], ['cfg_scale', args.cfg],
    ['seed', args.seed], ['n', args.n]];
  return given.filter(([, value]) => value !== undefined).map(([name, value]) => [name, asText ? String(value) : value]);
}

// ---------------------------------------------------------------- commands

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function cmdModels(args) {
  const payload = await callJson('GET', '/v1/models', { query: args.all ? 'show_all=true' : null });
  const entries = isPlainObject(payload) && Array.isArray(payload.data) ? payload.data : null;
  if (!entries) runtimeError('response was not a model list');
  const listed = [];
  for (const model of entries) {
    if (!isPlainObject(model)) continue;
    const labels = Array.isArray(model.labels) ? model.labels : [];
    if (!labels.some((label) => IMAGE_LABELS.includes(label))) continue;
    if (!model.downloaded && !args.all) continue;
    listed.push([model, labels]);
  }
  if (args.json) {
    out(JSON.stringify(listed.map(([model, labels]) => ({
      id: model.id ?? null,
      recipe: model.recipe ?? null,
      size: typeof model.size === 'number' ? model.size : null,
      labels,
      downloaded: Boolean(model.downloaded),
      recipe_options: isPlainObject(model.recipe_options) ? model.recipe_options : {},
    })), null, 2));
    return;
  }
  for (const [model, labels] of listed) {
    const size = typeof model.size === 'number' ? String(model.size) : '?';
    out(`${model.downloaded ? '*' : ' '} ${String(model.id ?? '').padEnd(44)} `
      + `${String(model.recipe || '?').padEnd(10)} ${size.padStart(7)}GB  [${labels.join(',')}]`);
  }
}

async function finish(args, payload, images) {
  const written = await writeImages(images, args.command, args.out, args.outDir);
  if (args.json) {
    const files = written.map(([path, data]) => {
      const [width, height] = pngSize(data);
      return { path, width, height };
    });
    out(JSON.stringify({ model: args.model, created: payload.created ?? null, files }, null, 2));
    return;
  }
  for (const [path] of written) out(path);
}

async function cmdGenerate(args) {
  const body = { model: args.model, prompt: await readPrompt(args) };
  for (const [name, value] of samplingFields(args, false)) body[name] = value;
  body.response_format = 'b64_json';
  const payload = await callJson('POST', '/v1/images/generations', {
    body: JSON.stringify(body), contentType: 'application/json',
  });
  await finish(args, payload, responseImages(payload));
}

async function cmdEdit(args) {
  const references = [];
  for (const path of args.image) references.push(await readImage('--image', path));
  const mask = args.mask ? await readImage('--mask', args.mask, true) : null;
  const field = references.length === 1 ? 'image' : 'image[]';
  const files = args.image.map((path, index) => [field, basename(path), references[index].kind, references[index].data]);
  if (mask) files.push(['mask', basename(args.mask), mask.kind, mask.data]);
  const fields = [['model', args.model], ['prompt', await readPrompt(args)],
    ...samplingFields(args, true), ['response_format', 'b64_json']];
  const payload = await callJson('POST', '/v1/images/edits', { body: multipartBody(fields, files) });
  await finish(args, payload, responseImages(payload));
}

async function cmdVariation(args) {
  const source = await readImage('--image', args.image[0]);
  const fields = [['model', args.model], ...samplingFields(args, true), ['response_format', 'b64_json']];
  const files = [['image', basename(args.image[0]), source.kind, source.data]];
  const payload = await callJson('POST', '/v1/images/variations', { body: multipartBody(fields, files) });
  await finish(args, payload, responseImages(payload));
}

async function cmdUpscale(args) {
  const source = await readImage('--image', args.image[0]);
  const body = { model: args.model, image: source.data.toString('base64') };
  const payload = await callJson('POST', '/v1/images/upscale', {
    body: JSON.stringify(body), contentType: 'application/json',
  });
  await finish(args, payload, responseImages(payload));
}

const RUN = { models: cmdModels, generate: cmdGenerate, edit: cmdEdit, variation: cmdVariation, upscale: cmdUpscale };

// ---------------------------------------------------------------- entry point

async function validate(args) {
  // Checks the parser cannot make. Everything here exits 2 before any request.
  if (args.out && args.n !== undefined && args.n !== 1) usageError('--out can only be used when --n is 1');
  if ((args.command === 'variation' || args.command === 'upscale') && args.image.length !== 1) {
    usageError(`${args.command} takes exactly one --image`);
  }
  if (args.command === 'generate' || args.command === 'edit') await readPrompt(args);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(HELP);
    return;
  }
  const args = parseArgv(argv);
  loadConfig();
  if (args.command !== 'models') await validate(args);
  await RUN[args.command](args);
}

main().catch((error) => {
  if (error instanceof UsageError) {
    process.stderr.write(`${USAGE}\nerror: ${error.message}\n`);
    process.exitCode = 2;
  } else if (error instanceof RuntimeError) {
    process.stderr.write(`ERROR: ${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
});
