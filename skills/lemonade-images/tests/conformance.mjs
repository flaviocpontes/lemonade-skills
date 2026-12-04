#!/usr/bin/env node
/**
 * Conformance and parity tests for the lemonade-images clients (Node.js runner).
 *
 *     node --test skills/lemonade-images/tests/conformance.mjs
 *     node skills/lemonade-images/tests/conformance.mjs
 *
 * This is the twin of tests/conformance.py: same cases.json, same checks. The
 * Node.js client (scripts/lemonade_images.mjs) always runs, under the node
 * running this file. The Python client (scripts/lemonade_images.py) runs when
 * `python3` is on PATH; without it its tests and the parity checks are skipped,
 * never failed. No network and no Lemonade Server is needed.
 *
 * The case format is described in the "_about" list of cases.json.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter as PATH_DELIMITER, dirname, join } from 'node:path';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = dirname(HERE);
const PY_CLIENT = join(SKILL_DIR, 'scripts', 'lemonade_images.py');
const NODE_CLIENT = join(SKILL_DIR, 'scripts', 'lemonade_images.mjs');
const NODE_BIN = process.execPath;

function which(name) {
  for (const dir of (process.env.PATH ?? '').split(PATH_DELIMITER)) {
    if (!dir) continue;
    for (const file of [name, `${name}.exe`]) {
      const full = join(dir, file);
      try {
        accessSync(full, constants.X_OK);
        return full;
      } catch { /* not here */ }
    }
  }
  return null;
}

const PY_BIN = which('python3');
const NO_PY = 'python3 is not on PATH: the Python client and parity checks are skipped';

// The usage text both clients print before "error: ..." on a usage failure.
const USAGE = 'usage: lemonade_images <command> [options]\ncommands: models, generate, edit, variation, upscale\n';

const CASES = JSON.parse(await readFile(join(HERE, 'cases.json'), 'utf8')).cases;

// ---------------------------------------------------------------- fixtures
// Tiny images embedded as base64 so that no binary file lives in the repository.
// "@big" keeps only the header of a 1024x1024 PNG: the clients read dimensions
// from the header and never decode pixels. Identical to the constants in conformance.py.

const JPEG_8X8 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl'
  + '4x9lnN+gXz/wAALCAAIAAgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQR'
  + 'BRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4'
  + 'eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEB'
  + 'AAA/AN2v/9k=';
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

const FIXTURES = new Map([ // token -> [file name in the fixture directory, base64]
  ['@png', ['ref.png', PNG_1X1]],
  ['@png2', ['ref2.png', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNk+M/wn4GBgQEADAYCAIT7C4AAAAAASUVORK5CYII=']],
  ['@png3', ['ref3.png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGNgYPj/n4mBgYEBAA0HAgFq0sgnAAAAAElFTkSuQmCC']],
  ['@big', ['big.png', 'iVBORw0KGgoAAAANSUhEUgAABAAAAAQACAIAAADwf7zU']],
  ['@mask', ['mask.png', 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAAAAADhZOFXAAAAEElEQVR4nGP8zwABTAwUMQBJQQEPeWDz+AAAAABJRU5ErkJggg==']],
  ['@jpg', ['ref.jpg', JPEG_8X8]],
  ['@jpgmask', ['mask.jpg', JPEG_8X8]],
  ['@photo', ['photo.jpg', PNG_1X1]], // PNG bytes under a .jpg name
  ['@gif', ['bad.gif', 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7']],
  // trailing whitespace the client must strip:
  ['@promptfile', ['prompt.txt', 'ICBsaW5lIG9uZSAgCiBsaW5lIHR3byAgCgo=']],
]);
const FIXTURE_DIR = await mkdtemp(join(tmpdir(), 'lemonade-images-fixtures-'));
process.on('exit', () => rmSync(FIXTURE_DIR, { recursive: true, force: true }));
const FIXTURE_PATHS = new Map();
for (const [token, [name, base64]] of FIXTURES) {
  const path = join(FIXTURE_DIR, name);
  await writeFile(path, Buffer.from(base64, 'base64'));
  FIXTURE_PATHS.set(token, path);
}

const fixtureBytes = (token) => Buffer.from(FIXTURES.get(token)[1], 'base64');
const fixtureSha = (token) => createHash('sha256').update(fixtureBytes(token)).digest('hex');

const PRE_FILE = 'previous content'; // what a "pre_files" entry contains
const PRE_FILE_SHA = createHash('sha256').update(PRE_FILE).digest('hex');

// A digest expectation: a fixture token, "@pre" (a pre-created file) or hex.
const expectedDigest = (token) => (FIXTURES.has(token) ? fixtureSha(token) : token === '@pre' ? PRE_FILE_SHA : token);

function globRegex(pattern) {
  // Regex for a pattern in which "*" stands for one or more of any character.
  return new RegExp(`^${pattern.split('*').map(escapeRegex).join('.+')}$`);
}

// Longest tokens first, so that "@png2" is not read as "@png" followed by "2".
// Longest tokens first, so that "@png2" is not read as "@png" followed by "2".
// "@ts" on its own is not a token: it stays in expectations as a wildcard.
const TOKEN_RE = new RegExp(
  `@(${[...FIXTURES.keys()].sort((a, b) => b.length - a.length).map((token) => token.slice(1)).join('|')}|url|x2000|ts0|ts1|ts2)(?![A-Za-z0-9_])`,
  'g');

function stamp(now, offset = 0) {
  // A UTC timestamp as the clients write it in default file names.
  return new Date((now + offset) * 1000).toISOString().replace(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}).*$/, '$1$2$3-$4$5$6');
}

function expand(text, url, now = null) {
  // Resolve tokens inside a string: fixture paths, @url, @x2000, and the
  // timestamps @ts0 / @ts1 / @ts2 (a UTC second and the two after it).
  return text.replace(TOKEN_RE, (token) => {
    if (token === '@url') return url;
    if (token === '@x2000') return 'x'.repeat(2000);
    if (token.startsWith('@ts')) return stamp(now ?? Date.now() / 1000, Number(token.slice(3)));
    return FIXTURE_PATHS.get(token);
  });
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function matches(want, got) {
  // "@ts" inside an expected string stands for a UTC timestamp YYYYMMDD-HHMMSS.
  if (!want.includes('@ts')) return want === got;
  const pattern = want.split('@ts').map(escapeRegex).join('\\d{8}-\\d{6}');
  return new RegExp(`^${pattern}$`).test(got);
}

// ---------------------------------------------------------------- mock server

function respond(behavior) {
  const status = behavior.status ?? 200;
  if ('images' in behavior) {
    const data = behavior.images.map((token) => ({ b64_json: FIXTURES.get(token)[1] }));
    return [status, JSON.stringify({ created: 1700000000, data, output_format: 'png' })];
  }
  if ('json' in behavior) return [status, JSON.stringify(behavior.json)];
  if ('raw_json' in behavior) return [status, behavior.raw_json];
  if ('body' in behavior) return [status, behavior.body];
  if ('body_repeat' in behavior) return [status, behavior.body_repeat[0].repeat(behavior.body_repeat[1])];
  throw new Error('mock needs images, json, raw_json, body or body_repeat');
}

class MockServer {
  constructor(behavior) {
    this.behavior = behavior;
    this.requests = [];
    this.sockets = new Set();
    this.server = createHttpServer((req, res) => this.handle(req, res));
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
  }

  handle(req, res) {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      this.requests.push({ method: req.method, target: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (this.behavior.hang) return; // never answer: the client must give up by itself
      const [status, payload] = respond(this.behavior);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': payload.length, Connection: 'close' });
      res.end(payload);
    });
  }

  get url() {
    return `http://127.0.0.1:${this.server.address().port}`;
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

async function closedPortUrl(host = '127.0.0.1') {
  // A URL nobody listens on: the port is taken and released at once.
  const server = createNetServer();
  await new Promise((resolve) => server.listen(0, host, resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://${host}:${port}`;
}

// ---------------------------------------------------------------- running a client

const runFile = promisify(execFile);

function clientCommand(runtime) {
  if (runtime === 'node') {
    if (!existsSync(NODE_CLIENT)) throw new AssertionError(`client script not found: ${NODE_CLIENT}`);
    return [NODE_BIN, NODE_CLIENT];
  }
  if (!PY_BIN) throw new AssertionError(NO_PY);
  if (!existsSync(PY_CLIENT)) throw new AssertionError(`client script not found: ${PY_CLIENT}`);
  return [PY_BIN, PY_CLIENT];
}

async function listFiles(directory, base = directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(full, base));
    else if (entry.isFile()) {
      // path relative to the working directory, forward slashes
      files.push([full.slice(base.length + 1).split('\\').join('/'),
        createHash('sha256').update(await readFile(full)).digest('hex')]);
    }
  }
  return files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

async function runCase(testCase, runtime) {
  // Run one case with one client and return everything the checks need.
  let mock = null;
  let url;
  if (testCase.mock.refused) {
    url = await closedPortUrl(testCase.mock.refused === 'localhost' ? 'localhost' : '127.0.0.1');
  } else {
    mock = new MockServer(testCase.mock);
    await mock.start();
    url = mock.url;
  }
  const cwd = await mkdtemp(join(tmpdir(), 'lemonade-images-run-'));
  const now = Date.now() / 1000; // the instant the @ts0 / @ts1 / @ts2 tokens count from
  try {
    for (const name of testCase.pre_files ?? []) {
      const full = join(cwd, expand(name, url, now));
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, PRE_FILE);
    }
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmpdir(), LEMONADE_URL: url };
    for (const [key, value] of Object.entries(testCase.env ?? {})) env[key] = expand(value, url, now);
    const argv = testCase.args.map((arg) => expand(arg, url, now));
    let exit;
    let stdout;
    let stderr;
    try {
      const [program, ...prefix] = clientCommand(runtime);
      ({ stdout, stderr } = await runFile(program, prefix.concat(argv),
        { cwd, env, encoding: 'buffer', timeout: 120000 }));
      exit = 0;
    } catch (error) {
      if (typeof error.code !== 'number') throw error; // could not start the client at all
      ({ code: exit, stdout, stderr } = error);
    }
    return {
      exit, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'),
      files: await listFiles(cwd), requests: mock ? mock.requests : [], cwd, url, now,
    };
  } finally {
    await rm(cwd, { recursive: true, force: true });
    if (mock) await mock.stop();
  }
}

const RESULTS = new Map();

async function execute(testCase, runtime) {
  // Run a (case, runtime) pair once; conformance and parity share the run.
  const key = `${testCase.name}|${runtime}`;
  if (!RESULTS.has(key)) RESULTS.set(key, await runCase(testCase, runtime));
  return RESULTS.get(key);
}

// ---------------------------------------------------------------- normalizing requests

function parseMultipart(body, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let position = body.indexOf(delimiter);
  while (position !== -1) {
    const start = position + delimiter.length;
    const next = body.indexOf(delimiter, start);
    const chunk = body.subarray(start, next === -1 ? body.length : next);
    if (chunk.equals(Buffer.from('--')) || chunk.equals(Buffer.from('--\r\n'))) break;
    if (chunk.length < 4 || chunk[0] !== 13 || chunk[1] !== 10 || chunk[chunk.length - 2] !== 13 || chunk[chunk.length - 1] !== 10) {
      throw new AssertionError(`malformed multipart part near ${JSON.stringify(chunk.subarray(0, 40).toString('latin1'))}`);
    }
    const headEnd = chunk.indexOf('\r\n\r\n', 2);
    const headers = {};
    for (const line of chunk.subarray(2, headEnd).toString('utf8').split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon !== -1) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const disposition = headers['content-disposition'] ?? '';
    const name = /name="([^"]*)"/.exec(disposition);
    const filename = /filename="([^"]*)"/.exec(disposition);
    const data = chunk.subarray(headEnd + 4, chunk.length - 2);
    const part = { name: name ? name[1] : null };
    if (filename) {
      part.filename = filename[1];
      part.type = headers['content-type'] ?? null;
      part.sha256 = createHash('sha256').update(data).digest('hex');
      part.size = data.length;
    } else {
      part.value = data.toString('utf8');
    }
    parts.push(part);
    position = next;
  }
  return parts;
}

function normalizeRequest(req) {
  // The request as a comparable value; file content becomes a digest.
  const headers = req.headers;
  const queryAt = req.target.indexOf('?');
  const out = {
    method: req.method,
    path: queryAt === -1 ? req.target : req.target.slice(0, queryAt),
    query: queryAt === -1 ? null : req.target.slice(queryAt + 1),
    auth: headers.authorization ?? null,
  };
  const contentType = headers['content-type'] ?? '';
  if (contentType.startsWith('application/json')) {
    out.json = JSON.parse(req.body.toString('utf8'));
    out.raw_body = req.body.toString('utf8');
  } else if (contentType.startsWith('multipart/form-data')) {
    const found = /boundary=("([^"]+)"|[^;]+)/.exec(contentType);
    if (!found) throw new AssertionError('multipart request without boundary');
    out.multipart = parseMultipart(req.body, (found[2] ?? found[1]).trim());
  } else {
    out.content_type = contentType;
    out.raw_body = req.body.toString('utf8');
  }
  return out;
}

// ---------------------------------------------------------------- comparisons

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function deepMatch(expected, actual) {
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = Object.keys(expected);
    return keys.length === Object.keys(actual).length && keys.every((key) => deepMatch(expected[key], actual[key]));
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return expected.length === actual.length && expected.every((item, index) => deepMatch(item, actual[index]));
  }
  return expected === actual; // strict: true is not 1
}

function matchJson(expected, actual, cwd) {
  // deepMatch, plus "@out:<relative path>" and "@b64:<fixture>" strings.
  if (typeof expected === 'string' && expected.startsWith('@out:')) {
    return typeof actual === 'string' && matches(join(cwd, expected.slice(5)), actual);
  }
  if (typeof expected === 'string' && expected.startsWith('@b64:') && FIXTURES.has(expected.slice(5))) {
    return actual === FIXTURES.get(expected.slice(5))[1];
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const keys = Object.keys(expected);
    return keys.length === Object.keys(actual).length && keys.every((key) => matchJson(expected[key], actual[key], cwd));
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return expected.length === actual.length && expected.every((item, index) => matchJson(item, actual[index], cwd));
  }
  return deepMatch(expected, actual);
}

function show(value, cwd) {
  // JSON for messages, raw bodies reduced to their size and the working directory folded into "@cwd".
  return JSON.stringify(value, (key, item) => (typeof item === 'string' && key === 'raw_body' ? `<${item.length} chars>` : item),
    2).replaceAll(cwd, '@cwd');
}

// ---------------------------------------------------------------- the checks

async function checkBehavior(testCase, runtime) {
  // Everything one client must do for one case.
  const exp = testCase.expect;
  const res = await execute(testCase, runtime);
  const { cwd, url, now } = res;
  const where = `[${runtime}] ${testCase.name}`;

  // 1. exit code
  assert.equal(res.exit, exp.exit, `${where}: exit code\nstderr:\n${res.stderr}`);

  // 2. stdout
  assert.ok(!res.stdout.includes('\r'), `${where}: stdout contains a carriage return`);
  if ('stdout' in exp) {
    const wantLines = exp.stdout.map((line) => (line.startsWith('@out:') ? join(cwd, line.slice(5)) : expand(line, url, now)));
    const gotLines = res.stdout.split('\n');
    if (wantLines.length > 0) {
      assert.equal(gotLines.length, wantLines.length + 1, `${where}: stdout lines\n${res.stdout}`);
      wantLines.forEach((want, index) => assert.ok(matches(want, gotLines[index]),
        `${where}: stdout line\nexpected: ${want}\ngot:      ${gotLines[index]}`));
    } else {
      assert.equal(res.stdout, '', `${where}: stdout must be empty`);
    }
  }
  if ('stdout_json' in exp) {
    let parsed;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      assert.fail(`${where}: stdout is not JSON:\n${res.stdout}`);
    }
    assert.ok(matchJson(exp.stdout_json, parsed, cwd),
      `${where}: stdout JSON\nexpected:\n${JSON.stringify(exp.stdout_json, null, 2)}\nactual:\n${show(parsed, cwd)}`);
    assert.equal(res.stdout, `${JSON.stringify(parsed, null, 2)}\n`,
      `${where}: JSON output must be pretty-printed with two-space indent`);
  }
  for (const text of exp.stdout_contains ?? []) assert.ok(res.stdout.includes(text), `${where}: stdout must contain ${JSON.stringify(text)}`);
  for (const text of exp.stdout_not_contains ?? []) assert.ok(!res.stdout.includes(text), `${where}: stdout must not contain ${JSON.stringify(text)}`);
  if (exp.exit !== 0) assert.equal(res.stdout, '', `${where}: stdout must stay empty on failure`);

  // 3. stderr
  if ('error' in exp) {
    assert.equal(res.stderr, `${USAGE}error: ${expand(exp.error, url, now)}\n`, `${where}: usage error text`);
  }
  if ('stderr' in exp) assert.equal(res.stderr, `${expand(exp.stderr, url, now)}\n`, `${where}: stderr`);
  if ('stderr_prefix' in exp) {
    const prefix = expand(exp.stderr_prefix, url, now);
    assert.ok(res.stderr.startsWith(prefix), `${where}: stderr must start with ${JSON.stringify(prefix)}, got:\n${res.stderr}`);
  }
  if ('stderr_glob' in exp) {
    // "*" must match at least one character: the pattern cannot pass on an empty reason.
    const pattern = expand(exp.stderr_glob, url, now);
    assert.ok(globRegex(pattern).test(res.stderr.replace(/\n$/, '')),
      `${where}: stderr must match ${JSON.stringify(exp.stderr_glob)}, got:\n${res.stderr}`);
  }

  // 4. the request that arrived
  const requests = res.requests.map(normalizeRequest);
  const want = exp.request ?? null;
  if (want === null) {
    if ('request' in exp || exp.exit === 2 || testCase.mock.refused) {
      assert.equal(requests.length, 0, `${where}: no request may be sent, got ${show(requests, cwd)}`);
    } else {
      assert.equal(requests.length, 1, `${where}: exactly one request expected before the failure, got ${requests.length}`);
    }
  } else {
    assert.equal(requests.length, 1, `${where}: exactly one request expected, got ${requests.length}`);
    const got = requests[0];
    for (const [key, value] of Object.entries(want)) {
      if (key === 'json') {
        assert.ok(matchJson(value, got.json, cwd),
          `${where}: JSON body\nexpected:\n${JSON.stringify(value, null, 2)}\nactual:\n${JSON.stringify(got.json, null, 2)}`);
      } else if (key === 'multipart') {
        assert.ok(Array.isArray(got.multipart), `${where}: request is not multipart`);
        const parts = got.multipart ?? [];
        assert.equal(parts.length, value.length, `${where}: multipart part count\nactual:\n${show(parts, cwd)}`);
        value.forEach((wantPart, index) => {
          for (const [partKey, partValue] of Object.entries(wantPart)) {
            assert.ok(partKey in parts[index], `${where}: part ${index} has no ${partKey}`);
            const expectedValue = partKey === 'sha256' && FIXTURES.has(partValue) ? fixtureSha(partValue) : partValue;
            assert.equal(parts[index][partKey], expectedValue, `${where}: multipart part ${index}, ${partKey}`);
          }
        });
      } else if (key === 'body_contains') {
        for (const text of value) assert.ok((got.raw_body ?? '').includes(text), `${where}: request body must contain ${JSON.stringify(text)}`);
      } else {
        assert.equal(got[key], value, `${where}: request ${key}`);
      }
    }
  }

  // 5. files left behind: exactly the expected ones, with the expected content
  const remaining = new Map(res.files);
  for (const wanted of exp.files ?? []) {
    const full = join(cwd, expand(wanted.name, url, now));
    const hits = [...remaining.keys()].filter((name) => matches(full, join(cwd, name)));
    assert.equal(hits.length, 1, `${where}: expected file ${wanted.name}, found ${JSON.stringify([...remaining.keys()])}`);
    if (hits.length === 1) {
      const digest = expectedDigest(wanted.sha256);
      assert.equal(remaining.get(hits[0]), digest, `${where}: content of ${hits[0]}`);
      remaining.delete(hits[0]);
    }
  }
  assert.deepEqual([...remaining.keys()], [], `${where}: unexpected files left behind`);
}

function mask(text, cwd) {
  // stdout for comparison between runtimes: the working directory becomes "@cwd" and the
  // wall-clock timestamp inside default file names becomes "@ts". Each client's own
  // conformance check already pins that format; the two executions of a case may
  // legitimately fall into different seconds.
  return text.replaceAll(cwd, '@cwd').replace(/\d{8}-\d{6}/g, '@ts');
}

async function checkParity(testCase) {
  // Both clients must be indistinguishable for this case.
  const exp = testCase.expect;
  const py = await execute(testCase, 'python');
  const js = await execute(testCase, 'node');
  const where = `[parity] ${testCase.name}`;
  assert.equal(py.exit, js.exit, `${where}: exit codes differ`);
  assert.equal(mask(py.stdout, py.cwd), mask(js.stdout, js.cwd), `${where}: stdout differs`);
  // Where a case allows text that differs (a glob), both clients must still print the same fixed part.
  const common = exp.stderr_prefix ?? (exp.stderr_glob !== undefined ? exp.stderr_glob.split('*')[0] : undefined);
  if (common !== undefined) {
    assert.ok(py.stderr.startsWith(expand(common, py.url, py.now))
      && js.stderr.startsWith(expand(common, js.url, js.now)),
    `${where}: both clients must report the same failure`);
  } else {
    // Each run has its own mock URL, so fold it away before comparing.
    assert.equal(py.stderr.replaceAll(py.url, '@url'), js.stderr.replaceAll(js.url, '@url'), `${where}: stderr differs`);
  }
  // The order in which files are found is not something a client decides: compare as sets.
  const maskFiles = (res) => res.files.map(([name, digest]) => [mask(name, res.cwd), digest]).sort();
  assert.deepEqual(maskFiles(py), maskFiles(js), `${where}: files left behind differ`);
  const pyRequests = py.requests.map(normalizeRequest);
  const jsRequests = js.requests.map(normalizeRequest);
  if (pyRequests.length > 0 && jsRequests.length > 0 && 'raw_body' in pyRequests[0] && 'json' in pyRequests[0]) {
    assert.equal(pyRequests[0].raw_body, jsRequests[0].raw_body, `${where}: JSON request bodies differ byte for byte`);
  }
  assert.ok(deepMatch(pyRequests, jsRequests),
    `${where}: requests differ\npython:\n${show(pyRequests, py.cwd)}\nnode:\n${show(jsRequests, js.cwd)}`);
}

// ---------------------------------------------------------------- test suites

function suite(name, body, skip) {
  if (skip) describe(name, { skip }, body);
  else describe(name, body);
}

suite('node client: scripts/lemonade_images.mjs against the shared cases', () => {
  for (const testCase of CASES) test(testCase.name, () => checkBehavior(testCase, 'node'));
});

suite('python client: scripts/lemonade_images.py against the same cases', () => {
  for (const testCase of CASES) test(testCase.name, () => checkBehavior(testCase, 'python'));
}, !PY_BIN && NO_PY);

suite('parity: both clients, same cases, same request, same output, same exit code', () => {
  for (const testCase of CASES) test(testCase.name, () => checkParity(testCase));
}, !PY_BIN && NO_PY);

// ---------------------------------------------------------------- checks beyond the case file

async function loadNodeClient() {
  // The Node.js client as a module, with its final main() call removed so that
  // loading it runs nothing. The bindings it keeps internally are exported for
  // the checks below (exports are live, so they follow loadConfig()).
  const source = (await readFile(NODE_CLIENT, 'utf8'))
    .replace(/^#![^\n]*\n/, '')
    .replace(/\nmain\(\)\.catch\([\s\S]*$/, '\n');
  const module = `${source}\nexport { DEFAULT_URL, DEFAULT_TIMEOUT, baseUrl, timeoutSeconds, apiKey, loadConfig, reasonOf };\n`;
  return import(`data:text/javascript;base64,${Buffer.from(module).toString('base64')}`);
}

const ENV_KEYS = ['LEMONADE_URL', 'LEMONADE_API_KEY', 'LEMONADE_TIMEOUT'];

describe('node client internals: configuration defaults, failure reasons, imports', () => {
  test('configuration defaults and environment handling', async () => {
    const client = await loadNodeClient();
    assert.equal(client.DEFAULT_URL, 'http://localhost:13305');
    assert.equal(client.DEFAULT_TIMEOUT, 1200);
    const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    try {
      for (const key of ENV_KEYS) delete process.env[key];
      client.loadConfig();
      assert.deepEqual([client.baseUrl, client.timeoutSeconds, client.apiKey], ['http://localhost:13305', 1200, '']);
      Object.assign(process.env, {
        LEMONADE_URL: ' http://example.invalid/// ', LEMONADE_API_KEY: ' k ', LEMONADE_TIMEOUT: ' 2.5 ',
      });
      client.loadConfig();
      assert.deepEqual([client.baseUrl, client.apiKey, client.timeoutSeconds], ['http://example.invalid', 'k', 2.5]);
      for (const bad of ['abc', '0', '0.00001', '1e300']) {
        process.env.LEMONADE_TIMEOUT = bad;
        assert.throws(() => client.loadConfig(), /LEMONADE_TIMEOUT must be between 0\.0001 and 9007199254740991 seconds/);
      }
      process.env.LEMONADE_TIMEOUT = ''; // an empty value means the default
      client.loadConfig();
      assert.equal(client.timeoutSeconds, 1200);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('connection failures are described in plain words', async () => {
    const { reasonOf } = await loadNodeClient();
    assert.equal(reasonOf({ message: 'fetch failed', cause: { code: 'ECONNREFUSED', message: '' } }), 'connection refused');
    // the shape Node reports for a host with several addresses, such as localhost
    assert.equal(reasonOf({
      message: 'fetch failed',
      cause: { code: 'ECONNREFUSED', message: '', errors: [{ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED ::1:13305' }] },
    }), 'connection refused');
    assert.equal(reasonOf({ message: 'fetch failed', cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND x' } }), 'host not found');
    assert.equal(reasonOf({ message: 'fetch failed', cause: { message: 'odd reason' } }), 'odd reason');
    assert.equal(reasonOf({ message: 'fetch failed' }), 'fetch failed');
  });

  test('the Node.js client imports only node: built-ins, and the skill has no package manifest', async () => {
    const source = await readFile(NODE_CLIENT, 'utf8');
    const specifiers = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
    assert.ok(specifiers.length > 0);
    assert.deepEqual(specifiers.filter((specifier) => !specifier.startsWith('node:')), []);
    assert.equal(existsSync(join(SKILL_DIR, 'package.json')), false);
    assert.equal(existsSync(join(SKILL_DIR, 'node_modules')), false);
  });
});

const BASH = which('bash');

if (BASH) {
  // The runtime-selection snippet of SKILL.md, run exactly as written under
  // PATHs that hold only stub commands (the snippet asks whether a command
  // exists; it never runs it).
  const PYTHON = 'LM=python3 /skill/dir/scripts/lemonade_images.py';
  const NODE = 'LM=node /skill/dir/scripts/lemonade_images.mjs';
  const skillMd = await readFile(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const start = skillMd.indexOf('```bash', skillMd.indexOf('## 1. Pick the runtime')) + '```bash'.length;
  const snippet = skillMd.slice(start, skillMd.indexOf('```', start));
  const home = await mkdtemp(join(tmpdir(), 'lemonade-images-snippet-'));
  process.on('exit', () => rmSync(home, { recursive: true, force: true }));
  const fakeBin = async (...names) => {
    const folder = join(home, names.join('-') || 'none');
    await mkdir(folder);
    for (const name of names) {
      const path = join(folder, name);
      await writeFile(path, '#!/bin/sh\nexit 0\n');
      await chmod(path, 0o755);
    }
    return folder;
  };
  const onlyPython = await fakeBin('python3');
  const onlyNode = await fakeBin('node');
  const both = await fakeBin('python3', 'node');
  const none = await fakeBin();
  const select = async (path, env = {}) => {
    const script = `SKILL_DIR=/skill/dir\n${snippet}\necho "LM=\${LM[*]-<unset>}"\n`;
    const { stdout, stderr } = await runFile(BASH, ['-c', script], { env: { PATH: path, ...env }, encoding: 'utf8' });
    return [stdout.trim(), stderr.trim()];
  };

  suite('SKILL.md runtime selection, run exactly as written', () => {
    test('Python first, then Node.js', async () => {
      assert.equal((await select(onlyPython))[0], PYTHON);
      assert.equal((await select(onlyNode))[0], NODE);
      assert.equal((await select(both))[0], PYTHON);
    });
    test('the override is honored', async () => {
      assert.equal((await select(both, { LEMONADE_SKILL_RUNTIME: 'node' }))[0], NODE);
      assert.equal((await select(both, { LEMONADE_SKILL_RUNTIME: 'python' }))[0], PYTHON);
    });
    test('an override naming an absent runtime never falls back', async () => {
      assert.deepEqual(await select(onlyPython, { LEMONADE_SKILL_RUNTIME: 'node' }),
        ['LM=<unset>', 'LEMONADE_SKILL_RUNTIME=node but node is not installed']);
      assert.deepEqual(await select(onlyNode, { LEMONADE_SKILL_RUNTIME: 'python' }),
        ['LM=<unset>', 'LEMONADE_SKILL_RUNTIME=python but python3 is not installed']);
    });
    test('without any runtime it says what it needs', async () => {
      assert.deepEqual(await select(none),
        ['LM=<unset>', "lemonade-images needs Python 3.8+ or Node.js 18+ (LEMONADE_SKILL_RUNTIME='')"]);
      assert.deepEqual(await select(both, { LEMONADE_SKILL_RUNTIME: 'ruby' }),
        ['LM=<unset>', "lemonade-images needs Python 3.8+ or Node.js 18+ (LEMONADE_SKILL_RUNTIME='ruby')"]);
    });
  });
} else {
  suite('SKILL.md runtime selection, run exactly as written', () => {
    test('the snippet is run', () => {});
  }, 'bash is not available: the SKILL.md runtime snippet is not run');
}
