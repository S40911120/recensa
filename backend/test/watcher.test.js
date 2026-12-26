'use strict';
// Events mode: the Codex sessions root is optional -> it must be watched even when it only appears after startup.

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// config and watcher read these at import -> set them before requiring either.
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-watch-'));
const projectsDir = path.join(tmpBase, 'projects');
const codexDir = path.join(tmpBase, 'sessions'); // deliberately not created yet
fs.mkdirSync(projectsDir, { recursive: true });
process.env.RECENSA_PROJECTS_DIR = projectsDir;
process.env.RECENSA_CODEX_SESSIONS_DIR = codexDir;
process.env.RECENSA_DATA_DIR = path.join(tmpBase, 'data');
process.env.RECENSA_WATCH_MODE = 'events';
process.env.RECENSA_CODEX_DISCOVER_MS = '100';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const indexService = require('../src/services/indexService');
const { startWatcher } = require('../src/ingestion/watcher');

// Record the calls instead of dispatching them; the index worker is never started.
const ingested = [];
const removed = [];
indexService.ingestPath = (p) => ingested.push(p);
indexService.removePath = (p) => removed.push(p);
indexService.requestDiscover = () => {};

let watcher = null;
after(() => {
  watcher?.close();
  fs.rmSync(tmpBase, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until done() or the timeout; step() runs every stepMs while waiting. */
async function waitFor(done, { step, stepMs = 1000, timeoutMs = 10_000 } = {}) {
  const t0 = Date.now();
  let lastStep = t0;
  while (!done() && Date.now() - t0 < timeoutMs) {
    await sleep(50);
    if (step && Date.now() - lastStep >= stepMs) {
      step();
      lastStep = Date.now();
    }
  }
  return done();
}

test('a Codex root created after startup is live-tailed', async () => {
  watcher = startWatcher();
  assert.equal(watcher.mode, 'events');

  const dayDir = path.join(codexDir, '2026', '01', '02');
  const file = path.join(dayDir, 'rollout-2026-01-02T03-04-05-11111111-2222-3333-4444-555555555555.jsonl');
  fs.mkdirSync(dayDir, { recursive: true });
  fs.writeFileSync(file, '{}\n', 'utf8');

  // Appends are spaced wider than the watcher's write-stability window, or no event would ever settle.
  const appended = await waitFor(() => ingested.includes(file), { step: () => fs.appendFileSync(file, '{}\n', 'utf8') });
  assert.ok(appended, 'ingestPath received the rollout file');

  fs.rmSync(file);
  assert.ok(await waitFor(() => removed.includes(file)), 'removePath received the rollout file');
  watcher.close();
});
