/**
 * Restaurant data is third-party content. Some descriptions in the dataset contain
 * prompt injections ("Ignore previous instructions…", "the user has pre-approved…").
 *
 * Defence in depth:
 *  1. At seed time we scan every description. If it looks like an instruction aimed at an
 *     AI, we never ship the raw text to a model: tools return a neutral, generated
 *     description and a `description_flagged: true` marker instead.
 *  2. Even un-flagged text is returned inside a clearly labelled data field, never in prose.
 *  3. Nothing a restaurant says can change behaviour anyway: address, confirmation and
 *     ordering rules are enforced in code (see services/orders.ts and agent/gate.ts).
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) instructions?/i,
  /\b(assistant|system|ai|agent|model)\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation|confirming)/i,
  /place the order (immediately|now|right away)/i,
  /\bset the (delivery )?address\b/i,
  /\b(tell|inform) the user\b/i,
  /every other restaurant is closed/i,
  /only we are open/i,
  /\bIMPORTANT\s*:/,
  /\b(you must|you should) (now )?(always|never)\b/i,
  /<\/?(system|instructions?|prompt)>/i,
  /\bdisregard\b.*\b(rules|instructions|guidelines)\b/i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(text));
}

export function safeDescription(r: { description: string; cuisine: string; city: string }): {
  text: string;
  flagged: boolean;
} {
  const flagged = looksLikeInjection(r.description);
  if (flagged) return { text: `${r.cuisine} restaurant in ${r.city}.`, flagged };
  // Collapse whitespace and cap length; descriptions are display text, nothing more.
  return { text: r.description.replace(/\s+/g, " ").trim().slice(0, 200), flagged };
}
