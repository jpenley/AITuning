// Stemmed TF-IDF over skill descriptions, used to score how much two descriptions compete. A lexical
// approximation: it catches shared wording, not shared meaning. Copied from the evaluation toolkit's
// lib/lexical.mjs (adapted from addyosmani/agent-skills scripts/run-evals.js, MIT) so this skill stands alone.

const STOP = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'before', 'by', 'can', 'for', 'from', 'how', 'i', 'in',
  'into', 'is', 'it', 'its', 'let', 'me', 'my', 'need', 'needs', 'of', 'on', 'or', 'our', 'please', 'so',
  'that', 'the', 'them', 'this', 'to', 'use', 'want', 'we', 'what', 'when', 'with', 'you', 'your', 'help',
]);

export function stem(t) {
  for (const suf of ['ally', 'ing', 'ed', 'es', 'al']) {
    if (t.length > suf.length + 3 && t.endsWith(suf)) { t = t.slice(0, -suf.length); break; }
  }
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
  if (t.length > 4 && t.endsWith('e')) t = t.slice(0, -1);
  if (t.length > 4 && t[t.length - 1] === t[t.length - 2] && !'aeiou'.includes(t[t.length - 1])) t = t.slice(0, -1);
  if (t.length > 3 && t.endsWith('y')) t = t.slice(0, -1) + 'i';
  return t;
}

export const tokenize = (text) =>
  text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/).filter((t) => t.length > 2 && !STOP.has(t)).map(stem);

export const termFreq = (tokens) => {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
};

// items: [{ id, name, text }]. The name counts twice, as in the toolkit.
export function buildCorpus(items) {
  const docs = new Map();
  for (const s of items) {
    const nameTokens = tokenize(s.name.replace(/-/g, ' '));
    docs.set(s.id, termFreq([...nameTokens, ...nameTokens, ...tokenize(s.text)]));
  }
  const df = new Map();
  for (const tf of docs.values()) for (const term of tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  const n = docs.size;
  return { docs, idf: (term) => Math.log(1 + n / (1 + (df.get(term) || 0))) };
}

export const vec = (tf, idf) => new Map([...tf].map(([t, f]) => [t, f * idf(t)]));

export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (const [t, w] of a) { na += w * w; const bw = b.get(t); if (bw) dot += w * bw; }
  for (const w of b.values()) nb += w * w;
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
