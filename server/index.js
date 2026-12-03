import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseTestStepsJson } from '../src/test-steps.js';
import { buildScript } from './script.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(ROOT, 'ui', 'dist');
const SAVED = path.join(ROOT, 'saved-tests');
const PORT = Number(process.env.UI_PORT) || 4173;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

class BadRequest extends Error {}

const text = (value) => (typeof value === 'string' ? value : '');

async function readBody(request) {
  let body = '';
  for await (const chunk of request.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 4_000_000) throw new BadRequest('The request is too large.');
  }
  try {
    return JSON.parse(body) ?? {};
  } catch {
    throw new BadRequest('The request must be JSON.');
  }
}

/** Credentials travel only through the child's environment, never argv or disk. */
function credentialEnv(body) {
  const username = text(body.username).trim();
  const password = text(body.password);
  if (!username && !password) return {};
  if (!username || !password) throw new BadRequest('Enter both a username and a password, or leave both empty.');
  return { SAP_USERNAME: username, SAP_PASSWORD: password, USERNAME: username, PASSWORD: password };
}

function parseMeta(source) {
  const meta = JSON.parse(/^\/\/ @meta (.*)$/m.exec(source)[1]);
  return { ...meta, needsCredentials: /env\("(SAP_)?(USERNAME|PASSWORD)"\)/.test(source) };
}

async function listSaved() {
  const files = await fs.readdir(SAVED).catch(() => []);
  const tests = await Promise.all(files.filter((file) => file.endsWith('.mjs')).map(async (file) => {
    try {
      const source = await fs.readFile(path.join(SAVED, file), 'utf8');
      return { id: file.slice(0, -4), ...parseMeta(source), source };
    } catch {
      return null; // Not a script this UI saved.
    }
  }));
  return tests.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Runs a Node process and streams its output to the browser as JSON lines. */
async function stream(request, response, { args, env, password, finish }) {
  response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  const send = (event) => response.writable && response.write(`${JSON.stringify(event)}\n`);
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  response.on('close', () => child.kill());

  const lines = [];
  for (const [name, source] of [['out', child.stdout], ['err', child.stderr]]) {
    readline.createInterface({ input: source }).on('line', (line) => {
      const safe = password ? line.replaceAll(password, '••••') : line;
      lines.push(line);
      send({ type: 'line', stream: name, text: safe });
    });
  }
  const code = await new Promise((resolve) => {
    child.on('error', () => resolve(1));
    child.on('close', resolve);
  });
  send({ type: 'result', ...await finish(code, lines) });
  response.end();
}

async function runAgent(request, response) {
  const body = await readBody(request);
  const prompt = text(body.prompt).trim();
  const steps = text(body.steps);
  let url;
  try {
    url = new URL(text(body.url).trim());
  } catch {
    throw new BadRequest('Enter the full application URL, starting with https://.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new BadRequest('The application URL must start with http:// or https://.');
  if (Boolean(prompt) === Boolean(steps)) throw new BadRequest('Enter a prompt or attach a JSON file, not both.');
  const credentials = credentialEnv(body);
  let name = prompt;
  if (steps) {
    try {
      name = parseTestStepsJson(steps, 'The attached file')[0].testCaseName;
    } catch (error) {
      throw new BadRequest(error.message);
    }
  }

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'sap-agent-'));
  try {
    const recorderFile = path.join(temp, 'recording.jsonl');
    const stepsFile = path.join(temp, 'steps.json');
    await fs.writeFile(recorderFile, '');
    if (steps) await fs.writeFile(stepsFile, steps);
    await stream(request, response, {
      args: ['--import', pathToFileURL(path.join(ROOT, 'server', 'recorder.js')).href, path.join('src', 'index.js'), url.href, ...(prompt ? [prompt] : [])],
      env: {
        ...credentials,
        ...(credentials.SAP_USERNAME ? { SAP_AUTH_REQUIRED: 'true' } : {}),
        // Empty values stop .env from overriding what was entered in the UI.
        TEST_STEPS_JSON: '',
        TEST_STEPS_FILE: steps ? stepsFile : '',
        SAP_HOME_PAGE_URL: '',
        HOME_PAGE_URL: '',
        RECORDER_FILE: recorderFile
      },
      password: credentials.SAP_PASSWORD,
      finish: async (code, lines) => {
        const artifactDir = lines.map((line) => /^Test \w+\. Artifacts: (.+)$/.exec(line)?.[1]).findLast(Boolean);
        if (code !== 0) {
          const result = await fs.readFile(path.join(artifactDir ?? '', 'result.json'), 'utf8').then(JSON.parse).catch(() => ({}));
          return { ok: false, artifactDir, error: result.reason };
        }
        try {
          const saved = await saveScript({ name: name.replace(/\s+/g, ' ').slice(0, 80), url: url.href, artifactDir, recorderFile });
          return { ok: true, artifactDir, savedId: saved };
        } catch (error) {
          return { ok: true, artifactDir, saveError: error.message };
        }
      }
    });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function saveScript({ name, url, artifactDir, recorderFile }) {
  const readHistory = async (file) => JSON.parse(await fs.readFile(file, 'utf8')).history;
  const result = JSON.parse(await fs.readFile(path.join(artifactDir, 'result.json'), 'utf8'));
  const histories = [result.history];
  if (result.authentication) histories.unshift(await readHistory(path.join(artifactDir, 'login', 'result.json')));
  const recording = (await fs.readFile(recorderFile, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));

  const createdAt = new Date().toISOString();
  const source = buildScript({ meta: { name, url, createdAt }, recording, histories });
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'test';
  const id = `${slug}-${randomUUID().slice(0, 8)}`;
  await fs.mkdir(SAVED, { recursive: true });
  await fs.writeFile(path.join(SAVED, `${id}.mjs`), source);
  return id;
}

async function replay(request, response) {
  const body = await readBody(request);
  const test = (await listSaved()).find(({ id }) => id === body.id);
  if (!test) throw new BadRequest('That saved test no longer exists.');
  const credentials = credentialEnv(body);
  await stream(request, response, {
    args: [path.join(SAVED, `${test.id}.mjs`)],
    env: credentials,
    password: credentials.SAP_PASSWORD,
    finish: async (code) => ({ ok: code === 0 })
  });
}

async function serveFile(pathname, response) {
  const file = path.join(DIST, pathname === '/' ? 'index.html' : path.normalize(decodeURIComponent(pathname)));
  if (!file.startsWith(DIST + path.sep)) return response.writeHead(404).end();
  try {
    const content = await fs.readFile(file);
    response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(content);
  } catch {
    response.writeHead(404).end('Not found');
  }
}

const server = http.createServer(async (request, response) => {
  try {
    // The server can start browsers with SAP credentials, so only its own page
    // may call it: no other website, and no DNS name pointed at this machine.
    const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
    const { origin, host } = request.headers;
    if (!hosts.includes(host) || (origin && !hosts.some((allowed) => origin === `http://${allowed}`))) {
      return response.writeHead(403).end();
    }
    const { pathname } = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && pathname === '/api/tests') {
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await listSaved()));
    }
    if (request.method === 'POST' && pathname === '/api/run') return await runAgent(request, response);
    if (request.method === 'POST' && pathname === '/api/replay') return await replay(request, response);
    if (request.method === 'GET') return await serveFile(pathname, response);
    response.writeHead(404).end();
  } catch (error) {
    if (!(error instanceof BadRequest)) console.error(error);
    if (response.headersSent) return response.end();
    response.writeHead(error instanceof BadRequest ? 400 : 500, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: error instanceof BadRequest ? error.message : 'The server hit an unexpected error. See its terminal output.' }));
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`SAP Test Agent UI: http://localhost:${PORT}`));
