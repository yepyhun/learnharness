'use strict';

const { normalizeCardKey } = require('./file-generation.cjs');
const { deriveCardName, draftMistrackerCards, truncateText } = require('./mistracker-draft.cjs');

const FREEZE_MAX_CHARS = 14000;
const FREEZE_THINKING_ORDER = Object.freeze(['medium', 'high', 'xhigh', 'max']);

const DATA_URL_BASE64_RE = /data:[^;\s,"']+?;base64,[A-Za-z0-9+/=\s]{24,}/gi;
const LONG_BASE64_RE = /(?:^|[\s"'=:])([A-Za-z0-9+/]{160,}={0,2})(?=$|[\s"',}])/g;

const UNCERTAIN_RE = /\b(don'?t know|dontknow|not sure|unsure|no idea|confused|mixed up|forgot|can'?t remember|guessing|i thought)\b/i;
const CORRECTION_RE = /\b(not quite|actually|careful|common trap|common mistake|watch out|instead of|correction|distinguish|subtle difference|you confused|opposite|incorrect)\b/i;
const R5_REVEAL_RE = /\b(r5|atomic reveal|reveal answer|revealed answer|here'?s the answer)\b/i;
const WRONG_RE = /\b(incorrect|wrong|missed|partially correct|error|misconception)\b/i;
const LOW_CONF_RE = /\b(low confidence|confidence\s*[:=]\s*(?:1|2|low|guess|unsure))\b/i;

function stripBinaryAndBase64(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n?/g, '\n')
    .replace(DATA_URL_BASE64_RE, '[binary omitted]')
    .replace(LONG_BASE64_RE, ' [binary omitted]')
    .trim();
}

function extractTextBlocks(content) {
  if (typeof content === 'string') {
    const cleaned = stripBinaryAndBase64(content);
    return cleaned ? [cleaned] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'image' || block.type === 'image_url' || Object.hasOwn(block, 'dataBase64')) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = stripBinaryAndBase64(block.text);
      if (cleaned) parts.push(cleaned);
    } else if (block.type === 'toolCall' && block.name === 'send_to_user' && block.arguments && typeof block.arguments.message === 'string') {
      const cleaned = stripBinaryAndBase64(block.arguments.message);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts;
}

function extractToolCallNotes(content) {
  if (!Array.isArray(content)) return { notes: [], signals: [] };
  const notes = [];
  const signals = [];
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'toolCall') continue;
    const name = typeof block.name === 'string' ? block.name : '';
    const args = block.arguments && typeof block.arguments === 'object' ? block.arguments : null;
    if (!name || name === 'send_to_user' || !args) continue;
    if (/conclude/i.test(name)) {
      signals.push('PRACTICE_CONCLUDE');
      const bits = [];
      for (const key of ['outcome', 'verdict', 'summary', 'feedback', 'mistake', 'correctAnswer', 'lesson']) {
        if (typeof args[key] === 'string' && args[key].trim()) {
          bits.push(`${key}: ${stripBinaryAndBase64(args[key])}`);
        }
      }
      if (bits.length) notes.push(`[TOOL:${name}] ${bits.join(' | ')}`);
    } else if (/question|quiz|probe|pose|problem/i.test(name)) {
      const promptText = args.question || args.prompt || args.stem || args.statement;
      if (typeof promptText === 'string' && promptText.trim()) {
        notes.push(`[QUESTION:${name}] ${truncateText(stripBinaryAndBase64(promptText), 320)}`);
      }
    } else if (/reveal|r5/i.test(name)) {
      signals.push('R5_REVEAL');
      const revealed = args.answer || args.fact || args.text || args.message;
      if (typeof revealed === 'string' && revealed.trim()) {
        notes.push(`[R5_REVEAL] ${truncateText(stripBinaryAndBase64(revealed), 320)}`);
      }
    }
  }
  return { notes, signals };
}

function detectToolResultSignals(message, text) {
  const signals = [];
  const toolName = typeof message.toolName === 'string' ? message.toolName : '';
  const details = message.details && typeof message.details === 'object' ? message.details : null;

  if (details) {
    if (details.dontKnow === true || details.skipped === true) signals.push('DONT_KNOW');
    if (details.correct === false || details.isCorrect === false || details.passed === false) signals.push('WRONG');
    if (details.revealed === true || details.r5 === true || details.atomicReveal === true) signals.push('R5_REVEAL');
    const conf = details.confidence;
    if ((typeof conf === 'number' && conf <= 2) || (typeof conf === 'string' && /^(low|unsure|guess|1|2)$/i.test(conf.trim()))) {
      signals.push('LOW_CONFIDENCE');
    }
  }
  if (/conclude/i.test(toolName)) signals.push('PRACTICE_CONCLUDE');
  if (/reveal|r5/i.test(toolName)) signals.push('R5_REVEAL');
  if (/\bdontKnow\b|don'?t know/i.test(text)) signals.push('DONT_KNOW');
  if (LOW_CONF_RE.test(text)) signals.push('LOW_CONFIDENCE');
  if (WRONG_RE.test(text)) signals.push('WRONG');
  if (R5_REVEAL_RE.test(text)) signals.push('R5_REVEAL');
  return [...new Set(signals)];
}

function buildDigestEntries(session) {
  const entries = [];
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const id = typeof m.id === 'string' ? m.id : `m_${i}`;

    if (m.role === 'user') {
      const text = extractTextBlocks(m.content).join('\n');
      if (!text) continue;
      const signals = [];
      if (UNCERTAIN_RE.test(text)) signals.push('UNCERTAIN');
      if (R5_REVEAL_RE.test(text)) signals.push('R5_REVEAL');
      entries.push({ id, role: 'LEARNER', signals, text });
    } else if (m.role === 'assistant') {
      const prose = extractTextBlocks(m.content);
      const { notes, signals } = extractToolCallNotes(m.content);
      const combined = [...prose, ...notes].join('\n').trim();
      if (!combined) continue;
      if (CORRECTION_RE.test(combined)) signals.push('CORRECTION');
      if (R5_REVEAL_RE.test(combined)) signals.push('R5_REVEAL');
      entries.push({ id, role: 'TUTOR', signals: [...new Set(signals)], text: combined });
    } else if (m.role === 'toolResult') {
      const text = extractTextBlocks(m.content).join('\n');
      const detailsText = [];
      if (m.details && typeof m.details === 'object') {
        for (const key of ['answer', 'selected', 'confidence', 'dontKnow', 'correct', 'isCorrect', 'outcome', 'verdict', 'feedback']) {
          if (m.details[key] !== undefined && m.details[key] !== null && typeof m.details[key] !== 'object') {
            detailsText.push(`${key}=${String(m.details[key])}`);
          }
        }
      }
      const combined = [text, detailsText.length ? `(${detailsText.join(', ')})` : ''].filter(Boolean).join(' ').trim();
      if (!combined) continue;
      const signals = detectToolResultSignals(m, combined);
      if (signals.length || /question|quiz|probe|problem|conclude|reveal/i.test(m.toolName || '')) {
        entries.push({ id, role: `RESULT:${m.toolName || 'tool'}`, signals, text: combined });
      }
    } else if (m.role === 'custom') {
      if (m.customType === 'side-question' || m.customType === 'side-question-told') {
        const text = stripBinaryAndBase64(m.content || '');
        if (text) entries.push({ id, role: 'SIDE_CHAT', signals: ['SIDE_CHAT'], text });
      } else if (m.customType === 'practice-thinking' || m.customType === 'plugin-problem-submission') {
        const text = stripBinaryAndBase64(m.content || '');
        if (text) {
          const signals = UNCERTAIN_RE.test(text) ? ['UNCERTAIN'] : [];
          entries.push({ id, role: 'LEARNER_PRACTICE', signals, text });
        }
      }
    }
  }

  const sideChats = Array.isArray(session?.sideChats) ? session.sideChats : [];
  for (const thread of sideChats) {
    if (!thread || typeof thread !== 'object' || !Array.isArray(thread.messages) || !thread.messages.length) continue;
    const anchor = stripBinaryAndBase64(thread.anchor?.blockText || '');
    const lines = [];
    if (anchor) lines.push(`Anchor: ${truncateText(anchor, 180)}`);
    for (const sm of thread.messages) {
      if (!sm || typeof sm !== 'object') continue;
      const text = stripBinaryAndBase64(sm.text || '');
      if (!text) continue;
      lines.push(`${sm.role === 'user' ? 'Learner' : 'Side-tutor'}: ${text}`);
    }
    if (lines.length) {
      entries.push({
        id: `side:${thread.id || entries.length}`,
        role: 'SIDE_CHAT',
        signals: ['SIDE_CHAT'],
        text: lines.join('\n'),
      });
    }
  }
  return entries;
}

function formatEntry(entry) {
  const sig = entry.signals.length ? ` [SIGNAL:${entry.signals.join(',')}]` : '';
  return `[${entry.role}]${sig}\n${entry.text}`;
}

function clampText(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 16) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 14).trimEnd()}\n[truncated]`;
}

function compactSessionEvidence(session, opts = {}) {
  const maxChars = Number.isSafeInteger(opts.maxChars) && opts.maxChars > 0 ? Math.min(opts.maxChars, FREEZE_MAX_CHARS) : FREEZE_MAX_CHARS;
  const title = stripBinaryAndBase64(session?.title || 'Untitled session');
  const kind = session?.kind === 'practice' ? 'practice' : 'teaching';
  const focusText = typeof opts.focusText === 'string' ? stripBinaryAndBase64(opts.focusText) : '';
  const sourceMessageId = typeof opts.sourceMessageId === 'string' ? opts.sourceMessageId.trim() : '';

  const entries = buildDigestEntries(session);
  const header = `Session: ${title} (${kind})`;

  if (focusText) {
    let matchIndex = -1;
    if (sourceMessageId) {
      matchIndex = entries.findIndex(e => e.id === sourceMessageId);
    }
    if (matchIndex < 0) {
      const needle = focusText.slice(0, 100).toLowerCase();
      matchIndex = entries.findIndex(e => e.text.toLowerCase().includes(needle));
    }
    const sections = [header, `[FOCUS_PASSAGE]\n${focusText}`];
    if (matchIndex >= 0) {
      const surrounding = [];
      if (matchIndex > 0) surrounding.push(entries[matchIndex - 1]);
      surrounding.push(entries[matchIndex]);
      if (matchIndex + 1 < entries.length) surrounding.push(entries[matchIndex + 1]);
      sections.push('[SURROUNDING_CONTEXT]');
      for (const e of surrounding) sections.push(formatEntry(e));
    }
    return clampText(sections.join('\n\n'), maxChars);
  }

  if (!entries.length) {
    return clampText(`${header}\n\n[No transcript text available]`, maxChars);
  }

  const formatted = entries.map(formatEntry);
  const full = `${header}\n\n${formatted.join('\n\n')}`;
  if (full.length <= maxChars) return full;

  // Over budget: favor later turns and unresolved/high-signal turns.
  const truncationNotice = '[Earlier turns truncated to fit budget]';
  const baseOverhead = header.length + truncationNotice.length + 6;
  const budget = Math.max(200, maxChars - baseOverhead);

  const selectedIndices = new Set();
  let used = 0;

  // Pass 1: take the newest turns from the tail first (up to ~65% of budget) so recent/unresolved turns are always kept.
  const tailBudget = Math.floor(budget * 0.65);
  for (let i = formatted.length - 1; i >= 0; i--) {
    const block = formatted[i];
    const cost = block.length + 2;
    if (used + cost <= tailBudget || selectedIndices.size === 0) {
      if (cost <= budget) {
        selectedIndices.add(i);
        used += cost;
      } else {
        // Single huge tail entry: include its trailing portion.
        const available = Math.max(120, budget - used);
        formatted[i] = clampText(block, available);
        selectedIndices.add(i);
        used = budget;
        break;
      }
    } else {
      break;
    }
  }

  // Pass 2: backfill earlier high-signal turns (newest first) into remaining budget.
  for (let i = formatted.length - 1; i >= 0; i--) {
    if (selectedIndices.has(i) || !entries[i].signals.length) continue;
    const cost = formatted[i].length + 2;
    if (used + cost <= budget) {
      selectedIndices.add(i);
      used += cost;
    }
  }

  // Pass 3: backfill remaining earlier turns (newest first) while space remains.
  for (let i = formatted.length - 1; i >= 0; i--) {
    if (selectedIndices.has(i)) continue;
    const cost = formatted[i].length + 2;
    if (used + cost <= budget) {
      selectedIndices.add(i);
      used += cost;
    }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b).map(i => formatted[i]);
  return clampText(`${header}\n\n${truncationNotice}\n\n${ordered.join('\n\n')}`, maxChars);
}

function compactEvidenceItems(title, items, opts = {}) {
  const maxChars = Number.isSafeInteger(opts.maxChars) && opts.maxChars > 0 ? Math.min(opts.maxChars, FREEZE_MAX_CHARS) : FREEZE_MAX_CHARS;
  const header = `Evidence source: ${stripBinaryAndBase64(title || 'Evidence')}`;
  const blocks = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const lines = [];
    if (typeof item.concept === 'string' && item.concept.trim()) lines.push(`Concept: ${stripBinaryAndBase64(item.concept)}`);
    if (typeof item.mistake === 'string' && item.mistake.trim()) lines.push(`Mistake: ${stripBinaryAndBase64(item.mistake)}`);
    if (typeof item.correction === 'string' && item.correction.trim()) lines.push(`Correction: ${stripBinaryAndBase64(item.correction)}`);
    if (typeof item.context === 'string' && item.context.trim()) lines.push(`Context: ${stripBinaryAndBase64(item.context)}`);
    if (lines.length) blocks.push(`[ITEM ${i + 1}]\n${lines.join('\n')}`);
  }
  return clampText(`${header}\n\n${blocks.join('\n\n')}`, maxChars);
}

function resolveFreezeThinking(_spec, entry) {
  const supported = Array.isArray(entry?.supportedLevels) ? entry.supportedLevels : null;
  if (!supported || !supported.length) return 'medium';
  if (supported.includes('medium')) return 'medium';
  for (const level of FREEZE_THINKING_ORDER) {
    if (supported.includes(level)) return level;
  }
  return undefined;
}

function filterFreezeProposals(rawCards, existingActiveCues = [], targetDeckCues = []) {
  const seenQuestions = new Set();
  const seenPairs = new Set();

  for (const existing of [...(existingActiveCues || []), ...(targetDeckCues || [])]) {
    if (!existing || typeof existing.question !== 'string' || typeof existing.answer !== 'string') continue;
    const nkQ = normalizeCardKey(existing.question);
    const nkA = normalizeCardKey(existing.answer);
    if (!nkQ) continue;
    seenQuestions.add(nkQ);
    if (nkA) seenPairs.add(`${nkQ}\u0000${nkA}`);
  }

  const proposals = [];
  let skippedDuplicateCount = 0;
  let skippedMirrorCount = 0;
  let skippedInvalidCount = 0;

  for (const raw of Array.isArray(rawCards) ? rawCards : []) {
    if (!raw || typeof raw !== 'object') {
      skippedInvalidCount++;
      continue;
    }
    const question = typeof raw.question === 'string' ? raw.question.trim() : '';
    const answer = typeof raw.answer === 'string' ? raw.answer.trim() : '';
    if (!question || !answer) {
      skippedInvalidCount++;
      continue;
    }
    const nkQ = normalizeCardKey(question);
    const nkA = normalizeCardKey(answer);
    if (nkQ === nkA) {
      skippedInvalidCount++;
      continue;
    }
    if (seenQuestions.has(nkQ)) {
      skippedDuplicateCount++;
      continue;
    }
    if (seenPairs.has(`${nkA}\u0000${nkQ}`)) {
      skippedMirrorCount++;
      continue;
    }

    seenQuestions.add(nkQ);
    seenPairs.add(`${nkQ}\u0000${nkA}`);

    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : deriveCardName(question, answer);
    const statement = typeof raw.statement === 'string' ? raw.statement.trim() : '';
    const evidence = typeof raw.evidence === 'string' && raw.evidence.trim() ? raw.evidence.trim() : undefined;
    const mistakeId = typeof raw.mistakeId === 'string' && raw.mistakeId.trim() ? raw.mistakeId.trim() : undefined;

    proposals.push({
      question,
      answer,
      name,
      statement,
      ...(evidence ? { evidence } : {}),
      ...(mistakeId ? { mistakeId } : {}),
    });
  }

  return { proposals, skippedDuplicateCount, skippedMirrorCount, skippedInvalidCount };
}

function parseFreezeResponse(assistantMessage) {
  if (!assistantMessage || typeof assistantMessage !== 'object') {
    throw new Error('Freeze model did not return a response.');
  }
  if (assistantMessage.stopReason === 'aborted') {
    throw new Error('Freeze extraction was cancelled.');
  }
  if (assistantMessage.stopReason === 'error') {
    throw new Error(assistantMessage.errorMessage || 'Freeze model request failed.');
  }

  let rawText = '';
  if (typeof assistantMessage.content === 'string') {
    rawText = assistantMessage.content;
  } else if (Array.isArray(assistantMessage.content)) {
    rawText = assistantMessage.content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n');
  }
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('Freeze model returned an empty response.');

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(candidate.slice(start, end + 1));
      } catch (inner) {
        throw new Error(`Freeze model returned invalid JSON: ${inner.message}`);
      }
    } else {
      throw new Error('Freeze model did not return a valid JSON object.');
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.cards)) {
    throw new Error('Freeze model response must be a JSON object with a cards array.');
  }
  return parsed;
}

module.exports = {
  FREEZE_MAX_CHARS,
  FREEZE_THINKING_ORDER,
  compactSessionEvidence,
  compactEvidenceItems,
  resolveFreezeThinking,
  filterFreezeProposals,
  parseFreezeResponse,
  deriveCardName,
  draftMistrackerCards,
};
