'use strict';
// Upload endpoint against a real server process, so an escaped rejection shows up as a dead process, not a passing test.

const os = require('node:os');
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');

const tmpProjects = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-upload-'));
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-upload-data-'));
process.env.RECENSA_PROJECTS_DIR = tmpProjects;
process.env.RECENSA_DATA_DIR = tmpData;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { deriveTarget } = require('../src/ingestion/indexer');

const SERVER = path.join(__dirname, '..', 'src', 'server.js');
const UPLOADS = path.join(tmpData, 'uploads');
const BOUNDARY = 'recensa-test-boundary';
const MAX_BYTES = 64 * 1024;
const TAIL = `\r\n--${BOUNDARY}--\r\n`;

let server;
let base;

function transcript(text) {
  const message = { role: 'user', content: text };
  return `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', cwd: '/tmp/demo', message })}\n`;
}

function partHead(filename, field = 'file') {
  return `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n\r\n`;
}

function request(target, body, { headers = {}, onSocket } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${target}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`, Origin: target, ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    if (onSocket) onSocket(req);
    else req.end(body);
  });
}

const upload = (filename, content) => request(base, partHead(filename) + content + TAIL);
const storedFiles = () => (fs.existsSync(UPLOADS) ? fs.readdirSync(UPLOADS) : []);

async function waitFor(check, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function assertServerAlive() {
  assert.equal(server.exitCode, null, 'the server process must keep running');
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
}

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      SESSION_VIEWER_HOST: '127.0.0.1',
      SESSION_VIEWER_PORT: String(port),
      RECENSA_MAX_UPLOAD_BYTES: String(MAX_BYTES),
    },
    stdio: 'ignore',
  });
  await waitFor(() => fetch(`${base}/api/health`).then((res) => res.ok, () => false), 'the server to start');
});

after(async () => {
  if (server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  fs.rmSync(tmpProjects, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
});

test('a truncated body gets a 400, leaves no file behind and does not stop the server', async () => {
  const truncated = [
    partHead('cut.jsonl') + transcript('cut short'),
    partHead('cut.txt') + 'rejected name, then cut short',
    partHead('cut.jsonl', 'other') + 'wrong field, then cut short',
    `--${BOUNDARY}\r\nContent-Disposition: form-da`,
  ];
  for (const body of truncated) {
    assert.equal((await request(base, body)).status, 400);
    await assertServerAlive();
  }
  assert.deepEqual(storedFiles(), []);
});

test('a client that disconnects mid-upload leaves no temporary file behind', async () => {
  let clientRequest;
  const pending = request(base, null, {
    onSocket: (req) => {
      clientRequest = req;
      req.write(partHead('gone.jsonl') + transcript('never finished'));
    },
  });
  await waitFor(() => storedFiles().some((name) => name.endsWith('.part')), 'the temporary file');
  clientRequest.destroy();
  await assert.rejects(pending);
  await waitFor(() => storedFiles().length === 0, 'the temporary file to be removed');
  await assertServerAlive();
});

test('the size limit admits a file of exactly the maximum and reports the configured value beyond it', async () => {
  const line = transcript('limit');
  const exact = line + ' '.repeat(MAX_BYTES - line.length);
  assert.equal((await upload('exact.jsonl', exact)).status, 201);
  const before = storedFiles();
  const res = await upload('big.jsonl', `${exact} `);
  assert.equal(res.status, 413);
  assert.match(res.body.error, /65536 bytes/);
  assert.deepEqual(storedFiles(), before);
});

test('a missing or foreign Origin is refused before anything is written', async () => {
  const before = storedFiles();
  const body = partHead('csrf.jsonl') + transcript('csrf') + TAIL;
  const missing = await fetch(`${base}/api/upload`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
    body,
  });
  assert.equal(missing.status, 403);
  assert.equal((await request(base, body, { headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.deepEqual(storedFiles(), before);
});

test('an upload is stored in the data dir, indexed, readable, and removed by delete', async () => {
  const res = await upload('demo.jsonl', transcript('hello from an upload'));
  assert.equal(res.status, 201);
  const { sessionId } = res.body;
  const file = path.join(UPLOADS, `${sessionId}.jsonl`);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(fs.readdirSync(tmpProjects), [], 'the projects root stays untouched');

  const listed = await (await fetch(`${base}/api/sessions?project=uploads`)).json();
  const item = listed.find((session) => session.id === sessionId);
  assert.equal(item.is_uploaded, true);
  for (const view of ['messages', 'reconstructed/messages']) {
    const page = await (await fetch(`${base}/api/session/${sessionId}/${view}?from=0`)).json();
    assert.equal(page.messages.length, 1, view);
  }

  const deleted = await fetch(`${base}/api/session/${sessionId}`, { method: 'DELETE', headers: { Origin: base } });
  assert.equal(deleted.status, 200);
  assert.equal(fs.existsSync(file), false);
});

test('reconciliation keeps uploads that exist and drops the ones removed from disk', async () => {
  const kept = (await upload('kept.jsonl', transcript('kept'))).body.sessionId;
  const lost = (await upload('lost.jsonl', transcript('lost'))).body.sessionId;
  fs.rmSync(path.join(UPLOADS, `${lost}.jsonl`));
  await fetch(`${base}/api/reindex`, { method: 'POST', headers: { Origin: base } });
  await waitFor(async () => (await fetch(`${base}/api/session/${lost}`)).status === 404, 'the lost upload to be dropped');
  assert.equal((await fetch(`${base}/api/session/${kept}`)).status, 200);
});

test('hostile filenames stay inside the uploads directory', async () => {
  const hostile = ['../../escape.jsonl', '..\\\\..\\\\escape.jsonl', 'C:\\\\evil.jsonl', '...jsonl', '%2e%2e%2fescape.jsonl'];
  const dataEntries = fs.readdirSync(tmpData).sort();
  for (const name of hostile) {
    const before = storedFiles();
    const res = await upload(name, transcript('hostile'));
    assert.equal(res.status, 201, name);
    assert.equal(storedFiles().length, before.length + 1, name);
    assert.match(res.body.sessionId, /^[\w.-]+$/);
    const target = deriveTarget(path.join(UPLOADS, `${res.body.sessionId}.jsonl`));
    assert.equal(target?.project, 'uploads', name);
  }
  assert.equal((await upload('script.js', 'x')).status, 400);
  assert.deepEqual(fs.readdirSync(tmpData).sort(), dataEntries);
});

test('a failing disk write gets a 500 and the temporary file is removed', async (t) => {
  const createWriteStream = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (...args) => {
    const stream = createWriteStream(...args);
    stream._writev = null;
    stream._write = (_chunk, _encoding, callback) => callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    return stream;
  });
  const local = express().use(require('../src/routes/uploads')).listen(0, '127.0.0.1');
  await once(local, 'listening');
  try {
    const before = storedFiles();
    const body = partHead('full.jsonl') + 'x'.repeat(1024 * 1024) + TAIL;
    assert.equal((await request(`http://127.0.0.1:${local.address().port}`, body)).status, 500);
    assert.deepEqual(storedFiles(), before);
  } finally {
    local.closeAllConnections();
    local.close();
  }
});

test('an invalid RECENSA_MAX_UPLOAD_BYTES stops the server at startup with a clear message', () => {
  for (const value of ['abc', '0', '-1', '1.5']) {
    const res = spawnSync(process.execPath, [SERVER], {
      env: { ...process.env, RECENSA_MAX_UPLOAD_BYTES: value },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(res.status, 1, value);
    assert.match(res.stderr, /RECENSA_MAX_UPLOAD_BYTES must be a positive integer/);
  }
});
