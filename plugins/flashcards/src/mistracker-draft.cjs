'use strict';

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}

function normalizeWhitespace(value) {
  return cleanText(value).replace(/\s+/g, ' ');
}

function truncateText(text, max) {
  const s = normalizeWhitespace(text);
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function deriveCardName(question, answer) {
  const a = normalizeWhitespace(answer);
  if (a && a.length <= 64) return a;
  const q = normalizeWhitespace(question).replace(/\?+$/, '');
  if (q) return truncateText(q, 64);
  return 'Frozen fact';
}

function draftMistrackerCards(entries) {
  if (!Array.isArray(entries)) return [];
  const drafts = [];
  const seenIds = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.status !== undefined && entry.status !== 'saved') continue;
    const mistakeId = cleanText(entry.id !== undefined ? String(entry.id) : '');
    if (mistakeId && seenIds.has(mistakeId)) continue;

    const subject = normalizeWhitespace(entry.subject);
    const concept = normalizeWhitespace(entry.concept);
    const whyHappened = normalizeWhitespace(entry.whyHappened);
    const howToAvoid = normalizeWhitespace(entry.howToAvoid);
    const cause = normalizeWhitespace(entry.cause);
    const problemStatement = normalizeWhitespace(entry.problemStatement);

    if (!concept && !howToAvoid && !whyHappened) continue;

    let question = '';
    let answer = '';
    const prefix = subject ? `${subject}: ` : '';

    if (howToAvoid) {
      if (problemStatement && concept) {
        question = `In ${prefix}${concept} ("${truncateText(problemStatement, 120)}"), what rule or distinction prevents this mistake?`;
      } else if (whyHappened && concept) {
        question = `In ${prefix}${concept}, what rule prevents the trap: "${truncateText(whyHappened, 120)}"?`;
      } else if (concept) {
        question = `In ${prefix}${concept}, what concrete rule or check prevents this recurring mistake?`;
      } else if (problemStatement) {
        question = `When solving "${truncateText(problemStatement, 140)}", what rule prevents this mistake?`;
      } else {
        question = `To avoid "${truncateText(whyHappened, 140)}", what exact rule applies?`;
      }
      answer = howToAvoid;
    } else if (concept && whyHappened) {
      question = `In ${prefix}which concept or exact distinction corrects this pitfall: "${truncateText(whyHappened, 140)}"?`;
      answer = concept;
    } else if (concept && problemStatement) {
      question = `In ${prefix}which exact concept applies to "${truncateText(problemStatement, 140)}"?`;
      answer = concept;
    } else {
      continue;
    }

    if (normalizeWhitespace(question) === normalizeWhitespace(answer)) continue;

    const name = concept || (subject ? `${subject} mistake` : deriveCardName(question, answer));
    const statement = [concept, howToAvoid || whyHappened].filter(Boolean).join(': ');
    const evidenceParts = [
      cause ? `mistracker (${cause})` : 'mistracker',
      whyHappened ? truncateText(whyHappened, 80) : '',
    ].filter(Boolean);

    if (mistakeId) seenIds.add(mistakeId);
    drafts.push({
      question,
      answer,
      name: truncateText(name, 80),
      statement: truncateText(statement, 240),
      evidence: evidenceParts.join(' · '),
      ...(mistakeId ? { mistakeId } : {}),
    });
  }
  return drafts;
}

module.exports = { deriveCardName, draftMistrackerCards, truncateText };
