'use strict';
// Codex rollout sessions: path -> target derivation, incremental sync/discover, and the delete containment guard.

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// config reads these at import -> point every root at a throwaway dir BEFORE requiring any src module,
// so nothing here touches the real ~/.claude, ~/.codex or backend/data.
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-codex-'));
const projectsDir = path.join(tmpBase, 'projects');
const codexDir = path.join(tmpBase, 'sessions');
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(codexDir, { recursive: true });
process.env.RECENSA_PROJECTS_DIR = projectsDir;
process.env.RECENSA_CODEX_SESSIONS_DIR = codexDir;
process.env.RECENSA_DATA_DIR = path.join(tmpBase, 'data');

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { open, close } = require('../src/storage/db');
const { deriveTarget, syncOne, discover } = require('../src/ingestion/indexer');
const { deleteSession } = require('../src/repositories/sessionRepo');

after(() => {
  close();
  fs.rmSync(tmpBase, { recursive: true, force: true });
});

const dayDir = path.join(codexDir, '2026', '01', '02');
const rolloutName = (id) => `rollout-2026-01-02T03-04-05-${id}.jsonl`;

const message = (role, text, second) => JSON.stringify({
  timestamp: `2026-01-02T03:04:0${second}.000Z`,
  type: 'response_item',
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});

function writeRollout(id) {
  fs.mkdirSync(dayDir, { recursive: true });
  const file = path.join(dayDir, rolloutName(id));
  const meta = JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/work/demo' } });
  fs.writeFileSync(file, `${meta}\n${message('user', 'hello codex', 1)}\n`, 'utf8');
  return file;
}

const sessionRow = (id) => open().prepare('SELECT * FROM sessions WHERE id = ?').get(id);

test('deriveTarget maps a rollout path to a codex target named by the UUID in the file name', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  const file = path.join(dayDir, rolloutName(id));
  const t = deriveTarget(file);
  assert.equal(t.source, 'codex');
  assert.equal(t.sessionId, id);
  assert.equal(t.file, file);
});

test('deriveTarget rejects wrong depth, non-jsonl, outside the root and a same-prefix sibling', () => {
  const name = rolloutName('11111111-2222-3333-4444-555555555555');
  const rejected = [
    path.join(codexDir, '2026', '01', name),
    path.join(dayDir, 'extra', name),
    path.join(dayDir, 'rollout.txt'),
    path.join(tmpBase, 'elsewhere', '01', '02', name),
    path.join(`${codexDir}-evil`, '2026', '01', '02', name),
  ];
  for (const p of rejected) assert.equal(deriveTarget(p), null, p);
});

test('deriveTarget keeps the Claude main and subagent layouts', () => {
  const main = deriveTarget(path.join(projectsDir, 'proj', 'abc.jsonl'));
  assert.equal(main.source, 'claude');
  assert.equal(main.kind, 'main');
  assert.equal(main.sessionId, 'abc');
  assert.equal(main.project, 'proj');

  const sub = deriveTarget(path.join(projectsDir, 'proj', 'abc', 'subagents', 'agent-1.jsonl'));
  assert.equal(sub.source, 'claude');
  assert.equal(sub.kind, 'subagent');
  assert.equal(sub.sessionId, 'abc:agent-1');
  assert.equal(sub.parentSession, 'abc');
});

test('deriveTarget rejects a four-segment path on another drive', { skip: process.platform !== 'win32' }, () => {
  const drive = path.parse(codexDir).root.toUpperCase().startsWith('Q') ? 'R:' : 'Q:';
  assert.equal(deriveTarget(`${drive}\\2026\\01\\02\\${rolloutName('11111111-2222-3333-4444-555555555555')}`), null);
});

test('syncOne ingests complete lines only and skips unchanged or half-written appends', () => {
  const id = '22222222-2222-3333-4444-555555555555';
  const file = writeRollout(id);

  assert.equal(syncOne(file), id);
  const first = sessionRow(id).msg_count;
  assert.equal(syncOne(file), null, 'unchanged file');

  fs.appendFileSync(file, `${message('assistant', 'hi', 2)}\n`, 'utf8');
  assert.equal(syncOne(file), id);
  const second = sessionRow(id).msg_count;
  assert.ok(second > first, `msg_count ${first} -> ${second}`);

  const line = message('user', 'one more', 3);
  const cut = Math.floor(line.length / 2);
  fs.appendFileSync(file, line.slice(0, cut), 'utf8');
  assert.equal(syncOne(file), null, 'partial line');
  assert.equal(syncOne(file), null, 'partial line, nothing new since');
  assert.equal(sessionRow(id).msg_count, second);

  fs.appendFileSync(file, `${line.slice(cut)}\n`, 'utf8');
  assert.equal(syncOne(file), id);
  assert.equal(sessionRow(id).msg_count, second + 1);
});

test('discover drops the index of a deleted rollout', () => {
  const id = '33333333-2222-3333-4444-555555555555';
  const file = writeRollout(id);
  discover();
  assert.ok(sessionRow(id), 'indexed before the delete');

  fs.rmSync(file);
  const { removed } = discover();
  assert.ok(removed.includes(id));
  assert.equal(sessionRow(id), undefined);
  assert.equal(open().prepare('SELECT COUNT(*) AS n FROM files WHERE path = ?').get(file).n, 0);
});

function insertCodexSession(id, file) {
  open()
    .prepare('INSERT INTO sessions (id, kind, project, file, source) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'main', 'demo', file, 'codex');
}

test('deleteSession removes a Codex session inside the sessions root', () => {
  const id = '44444444-2222-3333-4444-555555555555';
  const file = writeRollout(id);
  insertCodexSession(id, file);

  const res = deleteSession(id);
  assert.equal(res.ok, true);
  assert.deepEqual(res.ids, [id]);
  assert.equal(fs.existsSync(file), false);
});

test('deleteSession refuses a Codex row pointing outside the root or at a non-jsonl file', () => {
  const victims = [
    path.join(tmpBase, 'outside', 'victim.jsonl'),
    path.join(`${codexDir}-evil`, '2026', '01', '02', 'victim.jsonl'),
    path.join(dayDir, 'victim.txt'),
  ];
  victims.forEach((victim, i) => {
    const id = `5555555${i}-2222-3333-4444-555555555555`;
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'keep', 'utf8');
    insertCodexSession(id, victim);

    const res = deleteSession(id);
    assert.equal(res.ok, false, victim);
    assert.equal(res.code, 400, victim);
    assert.equal(fs.existsSync(victim), true, victim);
  });
});
