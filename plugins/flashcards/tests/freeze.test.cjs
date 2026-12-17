'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const freeze = require('../src/freeze.cjs');
const backend = require('../src/backend.cjs');
const { statistics } = require('../src/statistics.cjs');
const { freezeInstructions, freezeSourceInstructions } = require('../src/generation-prompts.cjs');

function createHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flashcards-freeze-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const handlers = new Map();
  const emitted = [];
  const inferenceCalls = [];
  const workerStarts = [];

  const catalog = opts.catalog ?? {
    models: [
      { provider: 'test', id: 'fast', name: 'Test Fast', supportedLevels: ['low', 'medium', 'high'] },
      { provider: 'test', id: 'reasoning-only', name: 'Reasoning Only', supportedLevels: ['high', 'xhigh'] },
      { provider: 'test', id: 'plain', name: 'Plain', supportedLevels: ['off'] },
    ],
    slots: { cheap: { model: { provider: 'test', id: 'fast' }, thinkingLevel: 'low' } },
  };
  const sessions = opts.sessions ?? new Map();
  let nextInferenceResponse = opts.inferenceResponse ?? {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: JSON.stringify({ cards: [] }) }],
  };

  const ctx = {
    dataDirectory: dir,
    signal: controller.signal,
    cleanup(fn) { t.after(() => fn()); },
    handle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    events: { emit(topic, data) { emitted.push({ topic, data }); } },
    learning: {
      graph: () => opts.graph ?? { propositions: [], chains: [], sessions: {}, fileSources: {} },
      getSession: id => sessions.get(id) ?? null,
    },
    inference: {
      catalog: async () => structuredClone(catalog),
      complete: async req => {
        inferenceCalls.push(req);
        return typeof nextInferenceResponse === 'function' ? nextInferenceResponse(req) : nextInferenceResponse;
      },
    },
    workers: {
      register: () => () => {},
      list: () => [],
      get: () => { throw new Error('No worker'); },
      start: (...args) => { workerStarts.push(args); return { id: randomUUID(), status: 'queued' }; },
      cancel: () => {},
      subscribe: () => () => {},
      wait: async () => {},
    },
  };

  backend.activate(ctx);
  return {
    dir,
    ctx,
    emitted,
    inferenceCalls,
    workerStarts,
    catalog,
    sessions,
    setInferenceResponse(fnOrObj) { nextInferenceResponse = fnOrObj; },
    call: (name, input = {}) => Promise.resolve().then(() => handlers.get(name)(input)),
  };
}

test('compactSessionEvidence enforces <=14000 char budget, favors later/high-signal turns, strips base64, and scopes focusText', () => {
  const base64Payload = 'A'.repeat(240);
  const longFiller = 'Earlier background explanation about routine scaffolding. '.repeat(200);
  const session = {
    id: 'sess-1',
    title: 'Cardiac Pharmacology',
    kind: 'teaching',
    messages: [
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Let us study antiarrhythmics.' }, { type: 'image', dataBase64: base64Payload }] },
      { id: 'm2', role: 'assistant', content: [{ type: 'text', text: `${longFiller}\ndata:image/png;base64,${base64Payload}` }] },
      { id: 'm3', role: 'user', content: 'I am not sure which class blocks potassium channels.' },
      { id: 'm4', role: 'toolResult', toolName: 'check_answer', content: [{ type: 'text', text: 'Learner selected dontKnow' }], details: { dontKnow: true, confidence: 1, correct: false } },
      { id: 'm5', role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'send_to_user', arguments: { message: 'Actually, Class III antiarrhythmics (e.g. amiodarone) prolong repolarization via K+ channel blockade. R5 atomic reveal: Class III = K+ blockade.' } }] },
      { id: 'm6', role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'conclude', arguments: { outcome: 'missed', summary: 'Confused Class Ic with Class III' } }] },
    ],
    sideChats: [
      {
        id: 'sc1',
        anchor: { blockText: 'Class III agents prolong QT interval.' },
        messages: [
          { id: 'sm1', role: 'user', text: 'Does amiodarone cause torsades often?' },
          { id: 'sm2', role: 'assistant', text: 'Rarely compared to sotalol despite QT prolongation.' },
        ],
      },
    ],
  };

  const digest = freeze.compactSessionEvidence(session);
  assert.ok(digest.length <= freeze.FREEZE_MAX_CHARS, `digest length ${digest.length} <= 14000`);
  assert.equal(digest.includes(base64Payload), false, 'raw base64 stripped');
  assert.equal(digest.includes('data:image/png;base64'), false, 'data URL stripped');
  assert.match(digest, /SIGNAL:.*DONT_KNOW/);
  assert.match(digest, /SIGNAL:.*LOW_CONFIDENCE/);
  assert.match(digest, /SIGNAL:.*WRONG/);
  assert.match(digest, /SIGNAL:.*R5_REVEAL/);
  assert.match(digest, /SIGNAL:.*PRACTICE_CONCLUDE/);
  assert.match(digest, /SIGNAL:.*SIDE_CHAT/);
  assert.ok(digest.includes('amiodarone'));

  // Test truncation on huge session (> 25k chars) favors later turns
  const proseBlock = 'Routine background discussion of normal physiology without surprises. '.repeat(12);
  const hugeSession = {
    id: 'sess-huge',
    title: 'Huge Session',
    kind: 'teaching',
    messages: [
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `old_${i}`,
        role: 'assistant',
        content: [{ type: 'text', text: `Old turn ${i}: ${proseBlock}` }],
      })),
      { id: 'late_1', role: 'user', content: 'I do not know the exact threshold for hyperkalemia.' },
      { id: 'late_2', role: 'assistant', content: [{ type: 'text', text: 'Correction: serum potassium > 5.5 mEq/L defines hyperkalemia.' }] },
    ],
  };
  const truncated = freeze.compactSessionEvidence(hugeSession);
  assert.ok(truncated.length <= freeze.FREEZE_MAX_CHARS);
  assert.ok(truncated.includes('Earlier turns truncated'));
  assert.ok(truncated.includes('5.5 mEq/L'), 'late unresolved turn preserved');
  assert.equal(truncated.includes('Old turn 0:'), false, 'earliest filler dropped first');

  // Test focusText scoping keeps focused passage + immediate surrounding turns only
  const focused = freeze.compactSessionEvidence(session, {
    focusText: 'Class III antiarrhythmics (e.g. amiodarone) prolong repolarization',
    sourceMessageId: 'm5',
  });
  assert.ok(focused.includes('[FOCUS_PASSAGE]'));
  assert.ok(focused.includes('Class III antiarrhythmics'));
  assert.ok(focused.includes('dontKnow'), 'immediate preceding turn included');
  assert.ok(focused.includes('Confused Class Ic'), 'immediate following turn included');
  assert.equal(focused.includes('Let us study antiarrhythmics.'), false, 'distant turns excluded');
});

test('resolveFreezeThinking enforces LH-03 (never below medium) and avoids unnecessary escalation', () => {
  const fullEntry = { supportedLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] };
  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', undefined]) {
    assert.equal(freeze.resolveFreezeThinking({ thinkingLevel: level }, fullEntry), 'medium');
  }
  // When medium is unsupported, pick lowest supported >= medium
  assert.equal(freeze.resolveFreezeThinking({ thinkingLevel: 'low' }, { supportedLevels: ['low', 'high', 'xhigh'] }), 'high');
  assert.equal(freeze.resolveFreezeThinking({}, { supportedLevels: ['minimal', 'xhigh', 'max'] }), 'xhigh');
  assert.equal(freeze.resolveFreezeThinking({}, { supportedLevels: ['max'] }), 'max');
  // Never returns low/minimal/off
  assert.equal(freeze.resolveFreezeThinking({ thinkingLevel: 'low' }, { supportedLevels: ['off', 'minimal', 'low'] }), undefined);
  assert.equal(freeze.resolveFreezeThinking({}, null), 'medium');
});

test('filterFreezeProposals rejects blank/equal cards, deduplicates normalized questions, and drops deterministic mirror pairs', () => {
  const existing = [
    { question: 'Which channel do Class III antiarrhythmics block?', answer: 'Potassium channels' },
  ];
  const targetDeck = [
    { question: 'What is the diagnostic serum K+ threshold for hyperkalemia?', answer: '> 5.5 mEq/L' },
  ];
  const raw = [
    { question: '', answer: 'Blank question' },
    { question: 'Same text', answer: '  Same   text ' },
    // Duplicate against existing active cue (whitespace variant)
    { question: 'Which channel do  Class III\nantiarrhythmics block?', answer: 'K+ channels' },
    // Mirror of existing target deck cue
    { question: '> 5.5 mEq/L', answer: 'What is the diagnostic serum K+ threshold for hyperkalemia?' },
    // Valid card #1
    { question: 'Which drug causes pulmonary fibrosis among Class III agents?', answer: 'Amiodarone', evidence: 'tutor correction' },
    // Intra-batch duplicate of card #1
    { question: 'Which drug causes  pulmonary fibrosis among Class III agents?', answer: 'Amiodarone' },
    // Intra-batch mirror of card #1
    { question: 'Amiodarone', answer: 'Which drug causes pulmonary fibrosis among Class III agents?' },
    // Valid card #2
    { question: 'Which Class III drug carries the highest risk of torsades de pointes?', answer: 'Sotalol', evidence: 'side-chat' },
  ];
  const filtered = freeze.filterFreezeProposals(raw, existing, targetDeck);
  assert.equal(filtered.proposals.length, 2);
  assert.deepEqual(filtered.proposals.map(p => p.answer), ['Amiodarone', 'Sotalol']);
  assert.equal(filtered.skippedDuplicateCount, 2);
  assert.equal(filtered.skippedMirrorCount, 2);
  assert.equal(filtered.skippedInvalidCount, 2);
});

test('freezeInstructions specifies zero-quota invariant, production direction, and anti-mirror guardrails', () => {
  const sys = freezeInstructions();
  assert.match(freezeSourceInstructions, /"cards": \[\]/);
  assert.match(freezeSourceInstructions, /Zero-quota/i);
  assert.match(freezeSourceInstructions, /Production-direction/i);
  assert.match(freezeSourceInstructions, /mirror/i);
  assert.ok(sys.includes('## Card writing'));
  assert.ok(sys.includes('## Input safety'));
  assert.equal(sys.includes('submit_result'), false, 'one-shot freeze does not reference worker submit_result tool');
});

test('draftMistrackerCards generates deterministic production-oriented drafts from saved Mistracker entries', () => {
  const drafts = freeze.draftMistrackerCards([
    {
      id: 'm-1',
      status: 'saved',
      subject: 'Cardiology',
      concept: 'Class III antiarrhythmics',
      problemStatement: 'Patient on sotalol develops polymorphic VT',
      whyHappened: 'Assumed all Class III drugs have low torsades risk',
      howToAvoid: 'Sotalol and dofetilide carry high TdP risk; amiodarone rarely causes TdP.',
      cause: 'confusion',
    },
    {
      id: 'm-draft',
      status: 'draft',
      concept: 'Should be skipped',
      howToAvoid: 'Not saved yet',
    },
    {
      id: 'm-1',
      status: 'saved',
      concept: 'Duplicate ID',
      howToAvoid: 'Should deduplicate',
    },
  ]);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].mistakeId, 'm-1');
  assert.equal(drafts[0].name, 'Class III antiarrhythmics');
  assert.match(drafts[0].question, /Class III antiarrhythmics/);
  assert.equal(drafts[0].answer, 'Sotalol and dofetilide carry high TdP risk; amiodarone rarely causes TdP.');
  assert.match(drafts[0].evidence, /mistracker \(confusion\)/);
});

test('propose-freeze and commit-freeze run one-shot inference, enforce idempotency/dedup, stay live in statistics, and export Anki lh-<cue.id> GUIDs', async t => {
  const sessions = new Map([
    ['chat-42', {
      id: 'chat-42',
      title: 'Renal Physiology',
      kind: 'teaching',
      messages: [
        { id: 'u1', role: 'user', content: 'I forgot where the NKCC2 transporter sits.' },
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'R5 reveal: NKCC2 is on the apical membrane of the thick ascending limb (TAL) of Henle.' }] },
      ],
    }],
  ]);
  const h = createHarness(t, { sessions });

  // Case 1: zero-quota empty proposals
  h.setInferenceResponse({
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '{"cards":[]}' }],
  });
  const emptyRes = await h.call('propose-freeze', { kind: 'session', sessionId: 'chat-42' });
  assert.deepEqual(emptyRes.proposals, []);
  assert.equal(emptyRes.thinkingLevel, 'medium');
  assert.equal(h.inferenceCalls.length, 1);
  assert.equal(h.inferenceCalls[0].model.thinkingLevel, 'medium', 'upgraded cheap slot low -> medium (LH-03)');
  assert.equal(h.workerStarts.length, 0, 'Freeze never spawns background workers');

  // Case 2: real proposals with mirror + duplicate filtered out
  h.setInferenceResponse({
    role: 'assistant',
    stopReason: 'stop',
    content: [{
      type: 'text',
      text: '```json\n' + JSON.stringify({
        cards: [
          {
            name: 'NKCC2 location',
            statement: 'NKCC2 sits on the apical membrane of the thick ascending limb of Henle.',
            question: 'Which nephron segment expresses the apical NKCC2 cotransporter?',
            answer: 'Thick ascending limb of the loop of Henle (TAL)',
            evidence: 'R5 reveal',
          },
          {
            name: 'NKCC2 mirror',
            statement: 'Mirror',
            question: 'Thick ascending limb of the loop of Henle (TAL)',
            answer: 'Which nephron segment expresses the apical NKCC2 cotransporter?',
            evidence: 'mirror',
          },
        ],
      }) + '\n```',
    }],
  });
  const proposed = await h.call('propose-freeze', { kind: 'session', sessionId: 'chat-42' });
  assert.equal(proposed.proposals.length, 1);
  assert.equal(proposed.skippedMirrorCount, 1);
  assert.equal(proposed.suggestedDeck.name, 'Renal Physiology');
  assert.equal(proposed.suggestedDeck.sourceId, 'chat-42');

  // Commit via deckSpec (creates deck with meta + sourceId)
  const reqId = randomUUID();
  const commitPayload = {
    requestId: reqId,
    deckSpec: { name: 'Renal Physiology', sourceId: 'chat-42', meta: { courseId: 'med-1', topicId: 'renal' } },
    sourceKind: 'session',
    meta: { courseId: 'med-1', topicId: 'renal', chatId: 'chat-42', proposalId: 'p-1' },
    cards: proposed.proposals,
  };
  const committed = await h.call('commit-freeze', commitPayload);
  assert.equal(committed.addedCount, 1);
  assert.equal(committed.skippedDuplicateCount, 0);
  assert.equal(committed.propositionIds.length, 1);
  assert.equal(committed.cueIds.length, 1);
  assert.ok(committed.propositionIds[0].startsWith('freeze:'));
  assert.ok(h.emitted.some(e => e.topic === 'changed'), 'commit-freeze emits changed event for exam-planner sync');

  const deck = committed.state.decks.find(d => d.id === committed.deckId);
  assert.deepEqual(deck.meta, { courseId: 'med-1', topicId: 'renal' });
  const prop = committed.state.propositions.find(p => p.id === committed.propositionIds[0]);
  assert.equal(prop.origin, 'freeze');
  assert.equal(prop.archived, false, 'freeze cards stay live without graph membership');
  assert.deepEqual(prop.freezeMeta, { sourceKind: 'session', courseId: 'med-1', topicId: 'renal', chatId: 'chat-42', proposalId: 'p-1' });

  // Idempotent retry with same requestId
  const retried = await h.call('commit-freeze', commitPayload);
  assert.equal(retried.addedCount, 1);
  assert.deepEqual(retried.propositionIds, committed.propositionIds);
  assert.equal(retried.state.propositions.length, 1);

  // Reject reused requestId with different payload
  await assert.rejects(
    h.call('commit-freeze', { ...commitPayload, deckName: 'Different Deck' }),
    /already used for different work/,
  );

  // Deduplicate normalized question & mirror on a new requestId into same deck (case-insensitive deckName match!)
  const dupCommit = await h.call('commit-freeze', {
    requestId: randomUUID(),
    deckName: '  renal physiology  ',
    sourceKind: 'mistracker',
    cards: [
      { question: 'Which nephron segment expresses the apical NKCC2 cotransporter?', answer: 'TAL', mistakeId: 'm-dup-q' },
      { question: 'Thick ascending limb of the loop of Henle (TAL)', answer: 'Which nephron segment expresses the apical NKCC2 cotransporter?' },
      { question: 'Which diuretic class inhibits NKCC2?', answer: 'Loop diuretics (e.g. furosemide)', mistakeId: 'm-unique-1' },
    ],
  });
  assert.equal(dupCommit.deckId, committed.deckId, 'matched existing deck case-insensitively');
  assert.equal(dupCommit.addedCount, 1);
  assert.equal(dupCommit.skippedDuplicateCount, 2);
  assert.ok(dupCommit.propositionIds[0].startsWith('mistracker:'));

  // Deduplicate by mistakeId across decks
  const dupMistake = await h.call('commit-freeze', {
    requestId: randomUUID(),
    deckName: 'Another Deck',
    sourceKind: 'mistracker',
    cards: [
      { question: 'Different wording for same mistake?', answer: 'Loop diuretics', mistakeId: 'm-unique-1' },
    ],
  });
  assert.equal(dupMistake.addedCount, 0);
  assert.equal(dupMistake.skippedDuplicateCount, 1);

  // Statistics counts both freeze and mistracker cards as live even with empty graph
  const stateView = await h.call('get-state');
  assert.equal(stateView.statistics.states.new, 2);
  const rawStore = JSON.parse(fs.readFileSync(path.join(h.dir, 'flashcards.json'), 'utf8'));
  const directStats = statistics(rawStore, new Set(), Date.now());
  assert.equal(directStats.states.new, 2, 'statistics.cjs treats freeze and mistracker origins as live');

  // Anki export preserves lh-${cue.id} GUIDs for freeze and mistracker cards
  const exported = await h.call('export-anki-tsv', {});
  assert.equal(exported.cardCount, 2);
  assert.ok(exported.tsv.includes(`lh-${committed.cueIds[0]}\t`));
  assert.ok(exported.tsv.includes(`lh-${dupCommit.cueIds[0]}\t`));
});

test('Freeze uses a managed single task on Antigravity', async t => {
  const model = { provider: 'antigravity', id: 'native' };
  const h = createHarness(t, { catalog: { models: [{ ...model, supportedLevels: ['medium'] }], slots: { cheap: { model } } } });
  let calls = 0;
  h.ctx.inference.managedComplete = async request => {
    calls++;
    assert.deepEqual(request.model, { ...model, thinkingLevel: 'medium' });
    assert.equal(request.context.messages.length, 1);
    assert.deepEqual(request.options, { timeoutMs: 120000 });
    return { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{"cards":[]}' }] };
  };
  await h.call('propose-freeze', { kind: 'evidence', title: 'Review', items: [{ concept: 'Forces' }] });
  assert.equal(calls, 1);
  assert.equal(h.inferenceCalls.length, 0);
});
