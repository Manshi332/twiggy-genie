import { normalizeAllergens, normalizeDiet, type Diet } from "../domain/guardrails.js";

/**
 * Deterministic parts of the agent. These decide things an LLM must not decide alone:
 *  - did the user actually say yes to the order?
 *  - which extra restrictions did the user state in chat?
 */

const YES = /^(y|ya|yes|yess+|yep|yup|yeah|ok|okay|okk|sure|confirm(ed)?|place( it| the order)?|go ahead|do it|haan|haa|ha|han|ji|ji haan|theek hai|thik hai|done|book it|order it)\b[\s.!]*(please|pls|ji)?[\s.!]*$/i;
const NO = /^(n|no|nope|nah|na|nahi|nahin|cancel|stop|don'?t|do not|wait|hold on|not now)\b/i;

/** A clear, short yes. "yes but make it two" is NOT a yes to this preview; it's an edit. */
export function isAffirmative(text: string): boolean {
  return YES.test(text.trim());
}
export function isNegative(text: string): boolean {
  return NO.test(text.trim());
}

/** Pulls restrictions out of what the user typed, e.g. "no peanuts", "I'm allergic to soy", "I am vegetarian". */
export function extractConstraints(text: string): { allergens: string[]; diet: Diet | null } {
  const t = text.toLowerCase();
  const found: string[] = [];
  const patterns = [
    /\b(?:no|without|avoid|skip|zero|minus)\s+([a-z ]{2,20}?)(?=[,.;!?]|\s+(?:and|or|please|i|i'm|under|that|with|for)\b|$)/g,
    /\ballergic to\s+([a-z ]{2,20}?)(?=[,.;!?]|\s+(?:and|so|please|but)\b|$)/g,
    /\b([a-z]+)[- ]free\b/g,
    /\b([a-z]+) allergy\b/g,
  ];
  for (const re of patterns) for (const m of t.matchAll(re)) found.push(m[1].trim());
  const allergens = normalizeAllergens(found).filter((a) =>
    ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"].includes(a),
  );
  let diet: Diet | null = null;
  if (/\bjain\b/.test(t)) diet = "jain";
  else if (/\b(i am|i'm|im)\s+(a\s+)?(vegetarian|veg)\b|\bpure veg\b|\bveg only\b|\bonly veg\b/.test(t)) diet = "veg";
  else if (/\beggetarian\b/.test(t)) diet = normalizeDiet("eggetarian");
  return { allergens, diet };
}
