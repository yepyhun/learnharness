'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseHTML } = require('linkedom');

const prompts = require('../src/generation-prompts.cjs');
const backend = require('../src/backend.cjs');
const fileGeneration = require('../src/file-generation.cjs');
const { fixture } = require('./ui-fixture.cjs');

const flush = () => new Promise(resolve => setTimeout(resolve, 15));

function createBackendHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-bulk-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const handlers = new Map();
  const startedWorkers = [];
  const catalog = opts.catalog ?? {
    models: [
      { provider: 'test', id: 'strong', name: 'Test Strong', supportedLevels: ['low', 'medium', 'high', 'max'] },
    ],
    slots: { cheap: { model: { provider: 'test', id: 'strong' }, thinkingLevel: opts.thinkingLevel ?? 'medium' } },
  };
  const props = opts.propositions ?? [
    { id: 'p1', name: 'Fact 1', statement: 'Statement 1', provenance: [{ chatId: 's1' }] },
  ];
  const graph = { propositions: props, chains: [], sessions: { s1: 'Lecture 1' }, fileSources: {} };

  const ctx = {
    dataDirectory: dir,
    signal: controller.signal,
    cleanup(fn) { t.after(() => fn()); },
    handle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    events: { emit() {} },
    learning: { graph: () => graph },
    inference: { catalog: async () => structuredClone(catalog) },
    workers: {
      register: () => () => {},
      list: () => startedWorkers,
      get: id => startedWorkers.find(w => w.id === id),
      start: (workerId, payload) => {
        const rec = { id: randomUUID(), workerId, status: 'queued', turns: 0, activity: '', ...payload };
        startedWorkers.push(rec);
        return rec;
      },
      cancel: () => {},
      subscribe: () => () => {},
      wait: () => new Promise(() => {}),
    },
  };
  backend.activate(ctx);
  return {
    startedWorkers,
    call: (name, input = {}) => Promise.resolve(handlers.get(name)(input)),
  };
}

test('focus profiles (outline_traps default, concise, full) and customInstructions override precedence', () => {
  assert.equal(prompts.DEFAULT_FOCUS_PROFILE, 'outline_traps');
  assert.equal(prompts.normalizeFocusProfile(undefined), 'outline_traps');
  assert.equal(prompts.normalizeFocusProfile(null), 'outline_traps');
  assert.equal(prompts.normalizeFocusProfile('concise'), 'concise');
  assert.equal(prompts.normalizeFocusProfile('full'), 'full');
  assert.throws(() => prompts.normalizeFocusProfile('bogus'), /Unsupported focus profile/);

  const graphInput = { targets: ['p1'], propositions: [{ id: 'p1', name: 'A', statement: 'B' }], chains: [], cards: [{ propositionId: 'p1', active: [] }] };
  const fileInput = { name: 'deck.md', markdown: '# Pre-written cards\n\nQ: A\nA: B' };

  for (const profile of ['outline_traps', 'concise', 'full']) {
    const gp = prompts.graphPromptFor(graphInput, undefined, profile);
    const fp = prompts.filePromptFor(fileInput, undefined, profile);
    assert.ok(gp.includes(`## Focus profile (${profile})`));
    assert.ok(fp.includes(`## Focus profile (${profile})`));
  }

  // User Refinement #3: customInstructions appears AFTER focusProfile with explicit override directive
  const custom = 'This file contains pre-written 1:1 Q/A card blocks; convert every block 1:1 without dropping any.';
  const gpCustom = prompts.graphPromptFor(graphInput, custom, 'outline_traps');
  const fpCustom = prompts.filePromptFor(fileInput, custom, 'concise');
  for (const prompt of [gpCustom, fpCustom]) {
    const focusIdx = prompt.indexOf('## Focus profile');
    const customIdx = prompt.indexOf('## Learner card preferences');
    const dataIdx = prompt.indexOf('## Task and source data');
    assert.ok(focusIdx >= 0 && customIdx > focusIdx && dataIdx > customIdx, 'ordering: Focus profile -> Learner card preferences -> Task and source data');
    assert.match(prompt, /Custom instructions below override the focus profile above whenever they conflict/i);
    assert.ok(prompt.includes(JSON.stringify(custom)));
  }

  // prepareFileChunks threads focusProfile into chunk prompt
  const [chunk] = fileGeneration.prepareFileChunks({
    name: 'deck.md',
    markdown: '# Heading\n\nFact body.',
    chunkBudget: 4000,
    focusProfile: 'concise',
    customInstructions: custom,
  });
  assert.ok(chunk.prompt.includes('## Focus profile (concise)'));
  assert.ok(chunk.prompt.indexOf('## Learner card preferences') > chunk.prompt.indexOf('## Focus profile (concise)'));
});

test('preflight and preflight-file return chunkCount, thinkingLevel, focusProfile, estimatedCards, highCostWarning, and honor thinkingCap=medium', async t => {
  // High thinking triggers highCostWarning; thinkingCap: 'medium' clears it and forwards capped spec to worker
  const hHigh = createBackendHarness(t, { thinkingLevel: 'high' });
  const pfHigh = await hHigh.call('preflight', { propositionIds: ['p1'] });
  assert.equal(pfHigh.focusProfile, 'outline_traps');
  assert.equal(pfHigh.thinkingLevel, 'high');
  assert.equal(pfHigh.chunkCount, 1);
  assert.equal(pfHigh.highCostWarning, true);
  assert.ok(pfHigh.estimatedCards.min >= 1 && pfHigh.estimatedCards.max >= pfHigh.estimatedCards.min);

  const pfCapped = await hHigh.call('preflight', { propositionIds: ['p1'], focusProfile: 'concise', thinkingCap: 'medium' });
  assert.equal(pfCapped.focusProfile, 'concise');
  assert.equal(pfCapped.thinkingLevel, 'medium');
  assert.equal(pfCapped.highCostWarning, false);
  assert.equal(pfCapped.estimatedCards.min, 0);

  // Reject invalid thinkingCap values below medium (LH-03)
  for (const bad of ['low', 'minimal', 'off', 'high']) {
    await assert.rejects(hHigh.call('preflight', { propositionIds: ['p1'], thinkingCap: bad }), /Thinking cap/);
  }

  // Start generation with capped preflight passes staleness check and sends medium thinking + 120s timeout
  await hHigh.call('start-generation', { preflightId: pfCapped.id, requestId: randomUUID() });
  await flush();
  assert.equal(hHigh.startedWorkers.length, 1);
  assert.equal(hHigh.startedWorkers[0].model.thinkingLevel, 'medium');
  assert.equal(hHigh.startedWorkers[0].options.timeoutMs, 120000);
  assert.ok(hHigh.startedWorkers[0].prompt.includes('## Focus profile (concise)'));

  // >= 40 propositions triggers highCostWarning even at medium thinking
  const manyProps = Array.from({ length: 42 }, (_, i) => ({
    id: `p${i}`, name: `Fact ${i}`, statement: `Statement ${i}`, provenance: [{ chatId: 's1' }],
  }));
  const hMany = createBackendHarness(t, { thinkingLevel: 'medium', propositions: manyProps });
  const pfMany = await hMany.call('preflight', { propositionIds: manyProps.map(p => p.id) });
  assert.equal(pfMany.highCostWarning, true);
  assert.equal(pfMany.propositionCount, 42);

  // File preflight with >= 5 chunks triggers highCostWarning
  const hFile = createBackendHarness(t, { thinkingLevel: 'medium' });
  await hFile.call('save-settings', { chunkBudget: 100 });
  const bigMd = Array.from({ length: 12 }, (_, i) => `## Section ${i}\n\n${'Detailed medical fact. '.repeat(25)}`).join('\n\n');
  const pfFile = await hFile.call('preflight-file', { name: 'big.md', markdown: bigMd, focusProfile: 'full' });
  assert.ok(pfFile.chunkCount >= 5);
  assert.equal(pfFile.highCostWarning, true);
  assert.equal(pfFile.focusProfile, 'full');
  assert.ok(pfFile.estimatedCards.max > pfFile.estimatedCards.min);
});

test('frontend bulk confirmation, settings chunkBudget hint, freeze entrypoints, and silent Mistracker bridge work end-to-end', async () => {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const prev = { window: global.window, document: global.document, Event: global.Event, HTMLElement: global.HTMLElement, fetch: global.fetch };
  global.window = document.defaultView;
  global.document = document;
  global.Event = document.defaultView.Event;
  global.HTMLElement = document.defaultView.HTMLElement;
  // Default: Mistracker unavailable (fetch fails silently)
  global.fetch = async () => { throw new Error('Network unavailable'); };

  try {
    const { activate } = await import(`../src/main.js?bulk-test=${Date.now()}`);
    const h = fixture(document);
    h.overrides.preflight = async input => {
      const thinkingLevel = input.thinkingCap === 'medium' ? 'medium' : 'high';
      const chunkCount = 6;
      return {
        id: `pf-${input.focusProfile || 'outline_traps'}-${thinkingLevel}`,
        propositionCount: input.propositionIds.length,
        chunkCount,
        estimatedTokens: input.focusProfile === 'concise' ? 200 : 300,
        modelLabel: 'Strong Model',
        thinkingLevel,
        focusProfile: input.focusProfile || 'outline_traps',
        estimatedCards: { min: 2, max: 5 },
        highCostWarning: chunkCount >= 5 || thinkingLevel === 'high',
      };
    };
    h.overrides['propose-freeze'] = async input => ({
      proposals: input.sessionId === 'empty-sess' ? [] : [
        { name: 'NKCC2', statement: 'Apical TAL', question: 'Where is NKCC2 located?', answer: 'TAL apical membrane', evidence: 'R5 reveal' },
      ],
      suggestedDeck: { name: 'Session Deck', sourceId: input.sessionId },
      skippedDuplicateCount: 1,
      modelLabel: 'Test Fast',
      thinkingLevel: 'medium',
    });
    h.overrides['commit-freeze'] = async input => ({
      state: h.state,
      deckId: input.deckId || 'new-deck',
      addedCount: input.cards.length,
      skippedDuplicateCount: 0,
      propositionIds: input.cards.map((_, i) => `freeze:${i}`),
      cueIds: input.cards.map((_, i) => `cue:${i}`),
    });

    activate(h.ctx);
    h.mount();
    await flush();

    // 1. Freeze actions registered (top-bar + selection)
    assert.ok(h.registrations.some(r => r.id === 'freeze-session'));
    const topBarPlacement = h.registrations.find(r => r.id === 'freeze-session-topbar');
    assert.equal(topBarPlacement.location, 'top-bar');
    assert.deepEqual(topBarPlacement.sessions, ['teaching', 'practice']);
    const selAction = h.registrations.find(r => r.id === 'freeze-selection');
    assert.ok(selAction && selAction.label === 'Freeze card');

    // 2. Silent Mistracker absence renders NO button and NO error
    assert.equal([...h.app.querySelectorAll('button')].some(b => /Mistracker/i.test(b.textContent)), false);
    assert.equal(h.app.querySelector('[role=alert]').textContent, '');

    // 3. High-cost bulk confirmation gates Start on checkbox, re-preflights on profile change and thinkingCap toggle
    [...h.app.querySelectorAll('button')].find(b => b.textContent === 'Pick nodes').click();
    [...h.app.querySelectorAll('button')].find(b => b.textContent === 'Generate').click();
    await flush();
    const dlg = document.querySelector('[role=dialog]');
    assert.ok(dlg);
    const startBtn = [...dlg.querySelectorAll('button')].find(b => b.textContent === 'Start');
    assert.equal(startBtn.disabled, true, 'Start disabled until high-cost checkbox is confirmed');
    assert.ok(dlg.querySelector('.fc-warning-banner').textContent.includes('6 background workers'));

    // Toggle thinkingCap to medium -> re-preflights with thinkingCap: 'medium'
    const capBox = dlg.querySelector('.fc-thinking-cap-check input');
    capBox.checked = true;
    capBox.dispatchEvent(new document.defaultView.Event('change'));
    await flush();
    assert.equal(h.calls.findLast(([op]) => op === 'preflight')[1].thinkingCap, 'medium');

    // Change focusProfile to concise -> re-preflights with focusProfile: 'concise'
    const select = dlg.querySelector('select.fc-focus-profile-select');
    for (const opt of select.querySelectorAll('option')) {
      if (opt.value === 'concise') opt.setAttribute('selected', '');
      else opt.removeAttribute('selected');
    }
    select.dispatchEvent(new document.defaultView.Event('change'));
    await flush();
    assert.equal(h.calls.findLast(([op]) => op === 'preflight')[1].focusProfile, 'concise');

    // Check confirmation box -> Start unlocks
    const confirmBox = dlg.querySelector('.fc-high-cost-confirm input');
    confirmBox.checked = true;
    confirmBox.dispatchEvent(new document.defaultView.Event('change'));
    assert.equal(startBtn.disabled, false);
    [...dlg.querySelectorAll('button')].find(b => b.textContent === 'Cancel').click();
    await flush();

    // 4. Settings inline hint appears when chunkBudget < 1500
    h.mountSettings();
    await flush();
    const budgetHint = h.settings.querySelector('.fc-budget-hint');
    assert.equal(budgetHint.hidden, true, 'hidden at default 4000');
    h.state.settings.chunkBudget = 800; h.state.revision++; h.notify();
    await flush();
    assert.equal(budgetHint.hidden, false, 'shown when chunkBudget < 1500');

    // 5. Freeze dialog handles 0 proposals cleanly and commits selected cards
    const freezeAction = h.registrations.find(r => r.id === 'freeze-session');
    freezeAction.run({ surface: 'session', sessionId: 'empty-sess' });
    await flush();
    const emptyDlg = document.querySelector('[role=dialog]');
    assert.ok(emptyDlg.textContent.includes('No fragile facts'));
    [...emptyDlg.querySelectorAll('button')].find(b => b.textContent === 'Cancel').click();
    await flush();

    freezeAction.run({ surface: 'session', sessionId: 'real-sess' });
    await flush();
    const freezeDlg = document.querySelector('[role=dialog]');
    const freezeCommitBtn = [...freezeDlg.querySelectorAll('button')].find(b => b.textContent === 'Freeze 1 card');
    assert.ok(freezeCommitBtn && !freezeCommitBtn.disabled);
    freezeCommitBtn.click();
    await flush();
    const commitCall = h.calls.findLast(([op]) => op === 'commit-freeze')[1];
    assert.equal(commitCall.sourceKind, 'session');
    assert.equal(commitCall.cards.length, 1);

    h.dispose();

    // 6. Active Mistracker shows "Import from Mistracker" button and commits unimported saved entries
    global.fetch = async url => {
      if (url === '/api/plugins') {
        return { ok: true, json: async () => [{ id: 'mistracker', enabled: true, status: 'active' }] };
      }
      if (url === '/api/plugins/mistracker/call') {
        return {
          ok: true,
          json: async () => ({
            entries: [
              { id: 'm-new', status: 'saved', subject: 'Renal', concept: 'Loop diuretics', whyHappened: 'Mixed up site', howToAvoid: 'Block NKCC2 in TAL', cause: 'confusion' },
              { id: 'm-old', status: 'saved', subject: 'Renal', concept: 'Already imported', howToAvoid: 'Skip me' },
            ],
          }),
        };
      }
      return { ok: false };
    };

    const h2 = fixture(document);
    h2.state.propositions.push({
      id: 'mistracker:old',
      origin: 'mistracker',
      name: 'Old',
      statement: '',
      freezeMeta: { sourceKind: 'mistracker', mistakeId: 'm-old' },
      memberships: ['d1'],
      cues: [{ id: 'c-old', question: 'Q', answer: 'A' }],
      schedule: {},
      archived: false,
      version: 1,
    });
    h2.overrides['commit-freeze'] = async input => ({
      state: h2.state,
      deckId: 'mistracker-deck',
      addedCount: input.cards.length,
      skippedDuplicateCount: 0,
      propositionIds: ['mistracker:1'],
      cueIds: ['cue:1'],
    });
    activate(h2.ctx);
    h2.mount();
    await flush();

    const importBtn = [...h2.app.querySelectorAll('button')].find(b => b.textContent === 'Import from Mistracker');
    assert.ok(importBtn, 'Import from Mistracker button rendered when mistracker is active');
    importBtn.click();
    await flush();
    const mDlg = document.querySelector('[role=dialog]');
    assert.ok(mDlg);
    const importCommitBtn = [...mDlg.querySelectorAll('button')].find(b => b.textContent === 'Import 1 card');
    assert.ok(importCommitBtn, 'already-imported mistakeId was filtered out leaving 1 card');
    importCommitBtn.click();
    await flush();
    const mCommit = h2.calls.findLast(([op]) => op === 'commit-freeze')[1];
    assert.equal(mCommit.sourceKind, 'mistracker');
    assert.equal(mCommit.cards[0].mistakeId, 'm-new');
    h2.dispose();
  } finally {
    global.window = prev.window;
    global.document = prev.document;
    global.Event = prev.Event;
    global.HTMLElement = prev.HTMLElement;
    global.fetch = prev.fetch;
  }
});

test('flashcards styles left-align multi-line/list answers with explicit markers and spacing while keeping single-paragraph answers centered', () => {
  const srcPath = path.join(__dirname, '../src/styles.css');
  const distPath = path.join(__dirname, '../dist/styles.css');
  const srcCss = fs.readFileSync(srcPath, 'utf8');

  const requiredPatterns = [
    /\.fc-root \.fc-review-stage\s*\{[^}]*text-align:\s*center;/,
    /\.fc-root \.fc-preview-card\s*\{\s*text-align:\s*center;\s*\}/,
    /\.fc-root \.fc-answer:has\(ul, ol, br, p ~ p\),\s*\.fc-root \.fc-answer:has\(\.lh-prose > :nth-child\(2\)\)\s*\{[^}]*max-width:\s*38rem;[^}]*margin-inline:\s*auto;[^}]*text-align:\s*left;[^}]*line-height:\s*1\.55;/,
    /\.fc-root \.fc-answer \.lh-prose :is\(ul, ol\),\s*\.fc-root \.fc-answer ul,\s*\.fc-root \.fc-answer ol\s*\{[^}]*text-align:\s*left;[^}]*list-style-position:\s*outside;[^}]*padding-inline-start:\s*1\.45rem;[^}]*margin:\s*0\.35rem 0;/,
    /\.fc-root \.fc-answer ul\s*\{\s*list-style-type:\s*disc;\s*\}/,
    /\.fc-root \.fc-answer ol\s*\{\s*list-style-type:\s*decimal;\s*\}/,
    /\.fc-root \.fc-answer li\s*\{\s*text-align:\s*left;\s*margin:\s*0;\s*\}/,
    /\.fc-root \.fc-answer li \+ li\s*\{\s*margin-top:\s*0\.4rem;\s*\}/,
    /\.fc-root \.fc-answer li > ul, \.fc-root \.fc-answer li > ol\s*\{\s*margin-top:\s*0\.25rem;\s*\}/,
    /\.fc-root \.fc-answer p \+ p,\s*\.fc-root \.fc-answer p \+ ul,\s*\.fc-root \.fc-answer p \+ ol,\s*\.fc-root \.fc-answer ul \+ p,\s*\.fc-root \.fc-answer ol \+ p,\s*\.fc-root \.fc-answer \.lh-prose > \* \+ \*\s*\{\s*margin-top:\s*0\.65rem;\s*\}/,
  ];

  for (const pattern of requiredPatterns) {
    assert.match(srcCss, pattern, `src/styles.css matches ${pattern}`);
  }

  if (fs.existsSync(distPath)) {
    const distCss = fs.readFileSync(distPath, 'utf8');
    assert.equal(distCss, srcCss, 'compiled dist/styles.css stays synced with src/styles.css');
    for (const pattern of requiredPatterns) {
      assert.match(distCss, pattern, `dist/styles.css matches ${pattern}`);
    }
  }
});
