// Questions the agent asks alongside a plan, shared by the browser and the
// Node CLI. A question with options is answered by picking one (or, with
// multiSelect, any number); one without options is answered in a text box.
//
// Answers travel as {id: {value, other}}: `value` is the chosen option's label
// (an array of labels with multiSelect, the typed text for a text question)
// and `other` is present when the reviewer picked "Other" and wrote their own.

const ID_RE = /^[A-Za-z0-9_.-]+$/;
const QUESTION_KEYS = new Set(['id', 'question', 'description', 'options', 'multiSelect', 'other', 'required', 'placeholder']);
const OPTION_KEYS = new Set(['label', 'description', 'recommended']);

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const nonEmpty = (s) => typeof s === 'string' && s.trim() !== '';

/**
 * Validate the agent's questions file: a JSON array of questions, or
 * {"questions": [...]}. Throws on anything the page could not show; returns
 * warnings for fields it ignores.
 */
export function normalizeQuestions(raw) {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? raw.questions : undefined;
  if (!Array.isArray(list)) throw new Error('expected a JSON array of questions, or {"questions": [...]}');
  const warnings = [];
  const ids = new Set();
  const questions = list.map((q, i) => {
    if (!isObj(q)) throw new Error(`question ${i + 1} must be an object`);
    const id = q.id ?? `Q${i + 1}`;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      throw new Error(`question ${i + 1}: "id" may only contain letters, digits, "-", "_" and "."`);
    }
    if (ids.has(id)) throw new Error(`two questions have the id "${id}"`);
    ids.add(id);
    const where = `question ${id}`;
    if (!nonEmpty(q.question)) throw new Error(`${where} needs a "question" (the text to ask)`);
    for (const k of Object.keys(q)) if (!QUESTION_KEYS.has(k)) warnings.push(`${where}: ignoring unknown field "${k}"`);
    for (const k of ['description', 'placeholder']) {
      if (q[k] !== undefined && typeof q[k] !== 'string') throw new Error(`${where}: "${k}" must be a string`);
    }
    for (const k of ['multiSelect', 'other', 'required']) {
      if (q[k] !== undefined && typeof q[k] !== 'boolean') throw new Error(`${where}: "${k}" must be true or false`);
    }
    const out = {
      id,
      question: q.question.trim(),
      ...(nonEmpty(q.description) ? { description: q.description.trim() } : {}),
      required: q.required ?? true,
      ...(nonEmpty(q.placeholder) ? { placeholder: q.placeholder.trim() } : {}),
    };
    if (q.options === undefined) {
      if (q.multiSelect || q.other) throw new Error(`${where}: "multiSelect" and "other" need "options"`);
      return { ...out, type: 'text' };
    }
    if (!Array.isArray(q.options) || !q.options.length) throw new Error(`${where}: "options" must be a non-empty array`);
    const labels = new Set();
    const options = q.options.map((o, k) => {
      if (typeof o === 'string') o = { label: o };
      if (!isObj(o) || !nonEmpty(o.label)) throw new Error(`${where}: option ${k + 1} needs a "label"`);
      for (const key of Object.keys(o)) if (!OPTION_KEYS.has(key)) warnings.push(`${where}: option ${k + 1}: ignoring unknown field "${key}"`);
      if (o.description !== undefined && typeof o.description !== 'string') throw new Error(`${where}: option ${k + 1}: "description" must be a string`);
      if (o.recommended !== undefined && typeof o.recommended !== 'boolean') throw new Error(`${where}: option ${k + 1}: "recommended" must be true or false`);
      const label = o.label.trim();
      if (labels.has(label)) throw new Error(`${where}: two options are labelled "${label}"`);
      labels.add(label);
      return {
        label,
        ...(nonEmpty(o.description) ? { description: o.description.trim() } : {}),
        ...(o.recommended ? { recommended: true } : {}),
      };
    });
    return { ...out, type: 'choice', multiSelect: !!q.multiSelect, other: !!q.other, options };
  });
  return { questions, warnings };
}

/**
 * Keep only answers that fit the questions: known ids, labels that are still
 * options, "Other" only where it is offered. Used for the page's drafts and
 * submissions, and to carry answers over from an earlier round.
 */
export function sanitizeAnswers(questions, raw) {
  const out = {};
  if (!isObj(raw)) return out;
  for (const q of questions) {
    const a = Object.hasOwn(raw, q.id) ? raw[q.id] : null;
    if (!isObj(a)) continue;
    let value = null;
    if (q.type === 'text') value = typeof a.value === 'string' ? a.value : null;
    else if (q.multiSelect) value = q.options.map((o) => o.label).filter((l) => Array.isArray(a.value) && a.value.includes(l));
    else if (q.options.some((o) => o.label === a.value)) value = a.value;
    if (q.type === 'choice' && q.other && typeof a.other === 'string') {
      out[q.id] = { value: q.multiSelect ? value : null, other: a.other };
    } else {
      out[q.id] = { value };
    }
  }
  return out;
}

export function isAnswered(q, a) {
  if (!a) return false;
  if (nonEmpty(a.other)) return true;
  return Array.isArray(a.value) ? a.value.length > 0 : nonEmpty(a.value);
}

/** Ids of required questions that still have no answer. */
export function missingRequired(questions, answers) {
  return questions.filter((q) => q.required && !isAnswered(q, answers?.[q.id])).map((q) => q.id);
}

/** The answer as reported to the agent: trimmed, with no empty "Other". */
export function finalAnswer(q, a) {
  let value;
  if (q.type === 'text') value = nonEmpty(a?.value) ? a.value.trim() : null;
  else if (q.multiSelect) value = Array.isArray(a?.value) ? a.value : [];
  else value = a?.value ?? null;
  return nonEmpty(a?.other) ? { value, other: a.other.trim() } : { value };
}
