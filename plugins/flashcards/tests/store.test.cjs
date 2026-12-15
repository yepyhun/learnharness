'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { openStore, defaults, DEFAULT_RETENTION } = require('../src/store.cjs');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-store-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('failed mutation and atomic write leave memory and persisted store unchanged', t => {
  const dir = directory(t), file = path.join(dir, 'flashcards.json');
  const store = openStore(dir);
  store.change(s => s.decks.push({ id: 'kept', name: 'Kept', propositionIds: [], newLimit: 20 }));
  const before = structuredClone(store.get()), bytes = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.change(s => { s.decks.length = 0; throw new Error('Invalid update'); }), /Invalid update/);
  assert.deepEqual(store.get(), before);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('Synthetic rename failure'); });
  try {
    assert.throws(() => store.change(s => { s.decks.length = 0; }), /Synthetic rename failure/);
  } finally { rename.mock.restore(); }
  assert.deepEqual(store.get(), before);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(dir), ['flashcards.json']);
  assert.deepEqual(openStore(dir).get(), before);
  store.change(s => { s.decks[0].name = 'Next successful write'; });
  assert.equal(openStore(dir).get().decks[0].name, 'Next successful write');
  assert.equal(store.get().revision, before.revision + 1);
});

test('converted sources use UUID-only private paths and never embed Markdown in the store state', t => {
  const dir = directory(t), store = openStore(dir), id = randomUUID(), markdown = '# Converted Markdown\n\nA supported fact.';
  const before = structuredClone(store.get());
  store.writeSource(id, markdown);
  assert.deepEqual(store.get(), before); assert.equal(fs.existsSync(path.join(dir, 'flashcards.json')), false);
  assert.equal(store.readSource(id), markdown);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sources')), [`${id}.md`]);
  assert.equal(fs.statSync(path.join(dir, 'sources', `${id}.md`)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'sources')).mode & 0o777, 0o700);
  for (const unsafe of ['../outside', '/tmp/outside', 'notes.md', '', null]) {
    assert.throws(() => store.writeSource(unsafe, markdown), /Invalid file source ID/);
    assert.throws(() => store.readSource(unsafe), /Invalid file source ID/);
    assert.throws(() => store.removeSource(unsafe), /Invalid file source ID/);
  }
  assert.equal(openStore(dir).readSource(id), markdown);
  store.removeSource(id); store.removeSource(id);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sources')), []);
});

test('failed source replacement retains accepted bytes and removes temporary files', t => {
  const dir = directory(t), store = openStore(dir), id = randomUUID();
  store.writeSource(id, 'Accepted converted Markdown');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('Source rename unavailable'); });
  try { assert.throws(() => store.writeSource(id, 'Unaccepted replacement'), /Source rename unavailable/); }
  finally { rename.mock.restore(); }
  assert.equal(store.readSource(id), 'Accepted converted Markdown');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sources')), [`${id}.md`]);
});

test('legacy cleanup is atomic, retains live manual cues and text-free receipts, and removes only deleted card text and review snapshots', t => {
  const dir = directory(t), file = path.join(dir, 'flashcards.json'), original = openStore(dir);
  original.change(s => {
    s.decks.push({ id: 'd', name: 'Kept container', propositionIds: ['p'], newLimit: 20 });
    s.propositions.p = { id: 'p', name: 'Live target', version: 1, learningCueId: 'gone', cues: [
      { id: 'kept', question: 'Kept question', answer: 'Kept answer', creation: { requestId: 'create-kept', hash: 'hash-kept' } },
      { id: 'gone', question: 'DELETED QUESTION', answer: 'DELETED ANSWER', deleted: true, creation: { requestId: 'create-gone', hash: 'hash-gone' } },
    ] };
    s.reviews.push({ id: 'r', propositionId: 'p', cueId: 'gone', question: 'OLD REVIEW QUESTION', answer: 'OLD REVIEW ANSWER', rating: 3, at: 123 });
  });
  const bytes = fs.readFileSync(file, 'utf8'), rename = t.mock.method(fs, 'renameSync', () => { throw new Error('Migration save unavailable'); });
  try { assert.throws(() => openStore(dir), /Migration save unavailable/); }
  finally { rename.mock.restore(); }
  assert.equal(fs.readFileSync(file, 'utf8'), bytes); assert.deepEqual(fs.readdirSync(dir), ['flashcards.json']);
  const migrated = openStore(dir).get(); assert.equal(migrated.revision, original.get().revision + 1);
  assert.deepEqual(migrated.propositions.p.cues, [{ id: 'kept', question: 'Kept question', answer: 'Kept answer' }]);
  assert.equal(migrated.propositions.p.learningCueId, null); assert.equal(migrated.propositions.p.version, 2);
  assert.deepEqual(migrated.reviews, [{ id: 'r', propositionId: 'p', cueId: 'gone', rating: 3, at: 123 }]);
  assert.deepEqual(migrated.creationReceipts.map(r => r.requestId), ['create-kept', 'create-gone']);
  assert.deepEqual(openStore(dir).get(), migrated);
});

test('malformed and unsupported stores fail closed without overwriting original bytes', t => {
  const dir = directory(t), file = path.join(dir, 'flashcards.json');
  for (const bytes of ['{"broken":', JSON.stringify({ version: 99, revision: 0, decks: [], reviews: [], batches: [], propositions: {}, settings: {} })]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => openStore(dir), /Could not read Flashcards data|Unsupported or invalid/);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    assert.deepEqual(fs.readdirSync(dir), ['flashcards.json']);
  }
});

test('stores without customInstructions open without revision bump and customInstructions round-trip and delete atomically', t => {
  const dir = directory(t), file = path.join(dir, 'flashcards.json');
  const first = openStore(dir);
  first.change(s => { s.decks.push({ id: 'd1', name: 'Deck', propositionIds: [], newLimit: 20 }); });
  const baselineRevision = first.get().revision;
  const baselineBytes = fs.readFileSync(file, 'utf8');
  assert.equal(Object.hasOwn(first.get().settings, 'customInstructions'), false);

  const reopened = openStore(dir);
  assert.equal(reopened.get().revision, baselineRevision);
  assert.equal(fs.readFileSync(file, 'utf8'), baselineBytes);

  reopened.change(s => { s.settings.customInstructions = 'Focus on mechanisms.\nKeep answers concise.'; });
  const withInstructions = openStore(dir);
  assert.equal(withInstructions.get().settings.customInstructions, 'Focus on mechanisms.\nKeep answers concise.');
  assert.equal(withInstructions.get().revision, baselineRevision + 1);

  withInstructions.change(s => { delete s.settings.customInstructions; });
  const cleared = openStore(dir);
  assert.equal(Object.hasOwn(cleared.get().settings, 'customInstructions'), false);
  assert.equal(cleared.get().revision, baselineRevision + 2);
});

test('P2.2 default retention is 0.87 for new or missing-retention stores, while persisted explicit values stay untouched with zero revision bump', t => {
  assert.equal(DEFAULT_RETENTION, 0.87);
  assert.equal(defaults().retention, 0.87);

  // New store starts at 0.87
  const freshDir = directory(t);
  const fresh = openStore(freshDir);
  assert.equal(fresh.get().settings.retention, 0.87);

  // Persisted stores with explicit 0.9 or 0.93 preserve exact values with zero revision bump
  for (const explicit of [0.9, 0.93]) {
    const dir = directory(t), file = path.join(dir, 'flashcards.json');
    const persisted = {
      version: 1,
      revision: 7,
      settings: { retention: explicit, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null },
      decks: [],
      propositions: {},
      reviews: [],
      batches: [],
    };
    const bytes = JSON.stringify(persisted);
    fs.writeFileSync(file, bytes);
    const opened = openStore(dir);
    assert.equal(opened.get().settings.retention, explicit);
    assert.equal(opened.get().revision, 7);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }

  // Persisted store missing retention gets 0.87 backfilled cleanly
  const missingDir = directory(t), missingFile = path.join(missingDir, 'flashcards.json');
  const withoutRetention = {
    version: 1,
    revision: 3,
    settings: { learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null },
    decks: [{ id: 'd1', name: 'Topic deck', meta: { courseId: 'c1', topicId: 't1' }, newLimit: 20, propositionIds: ['freeze:1'] }],
    propositions: {
      'freeze:1': {
        id: 'freeze:1',
        origin: 'freeze',
        name: 'Threshold',
        statement: 'Critical value is 42.',
        freezeMeta: { sourceKind: 'session', courseId: 'c1', topicId: 't1', chatId: 'chat1', proposalId: 'prop1', mistakeId: 'm1' },
        cues: [{ id: 'cue1', question: 'What threshold triggers X?', answer: '42', latestRating: null }],
        schedule: { due: 0, stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, reps: 0, lapses: 0, learning_steps: 0, state: 0, last_review: null },
        firstReviewedAt: null,
        learningCueId: null,
        version: 1,
      },
    },
    reviews: [],
    batches: [],
  };
  fs.writeFileSync(missingFile, JSON.stringify(withoutRetention));
  const reopened = openStore(missingDir);
  assert.equal(reopened.get().settings.retention, 0.87);
  assert.deepEqual(reopened.get().decks[0].meta, { courseId: 'c1', topicId: 't1' });
  assert.deepEqual(reopened.get().propositions['freeze:1'].freezeMeta, {
    sourceKind: 'session', courseId: 'c1', topicId: 't1', chatId: 'chat1', proposalId: 'prop1', mistakeId: 'm1',
  });
});
