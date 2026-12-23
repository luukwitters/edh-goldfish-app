// The slots of a clause, one reader each. A clause of rules text is a verb with slots around it:
//   [condition,] <subject> <verb> <amount> [duration]      "if you control an artifact, creatures you control get +1/+1
//                                                            for each artifact you control until end of turn"
// This file reads the condition, the amount and what "it" / "that creature" points at.
// A sentence pattern (src/profile/read/*.js) that needs a slot reads it here instead of with a regex of its own, so a
// wording learned once is read under every verb and in every moment. The fixture table test/fixtures/clause-fixtures.json
// (test/clause.js, in the fast checks) says what each reader reads and what it must leave unread.
//
// Every reader takes lower-case text with the card's own name as ~ and returns null for a phrase it doesn't understand:
// it never guesses. read*(phrase) reads a whole phrase; take*(clause) peels one slot off the start or the end of a
// clause and returns { value, rest }, or null when the clause has no such slot it can read (the clause is then untouched).
import { countSpec } from './amounts.js';
import { parseCondition } from './conditions.js';
import { num, SELF_WHENS, SUBJECT_WHENS, BLOCK_WHENS, ATTACHED_WHENS } from './read/shared.js';

const clean = text => text.trim().replace(/[,.]$/, '').trim();

// ---------- amount: how many, how much ----------
// "two", "3", "x" → a number or 'X' (the X paid); "for each artifact you control", "equal to the number of cards in your
// hand", "where x is your devotion to black" → a count for countOf() (src/profile/amounts.js): { count, ... }.
// "that much" / "that many" depend on the event of the trigger and are not read here.
export function readAmount(text) {
  const t = clean(text);
  if (!t) return null;
  return num(t) ?? countSpec(t) ?? null;
}
// the count phrase a clause ends with: "draw a card for each creature you control" → the count, rest "draw a card"
const AMOUNT_TAIL = /(?:,? )?(for each [^,.]+|equal to [^,.]+|where x is [^,.]+)$/;
export function takeAmount(clause) {
  const m = clean(clause).match(AMOUNT_TAIL);
  if (!m) return null;
  const value = countSpec(m[1]);
  return value ? { value, rest: clean(clause).slice(0, m.index) } : null;
}

// ---------- condition: when the clause applies ----------
// "if you control three or more artifacts", "as long as it's your turn", "only if ..." → a condition for conditionMet()
// (src/engine/effects.js). A condition the engine can't check gives null: the caller then leaves the clause unread or
// marks the condition as dropped (docs/card-profiles.md, "Dropped text"), never "assumed met" in silence.
export function readCondition(text) {
  const t = clean(text);
  return t ? parseCondition(t) ?? null : null;
}
// the condition a clause starts with ("if ..., <clause>", "as long as ..., <clause>", "during your turn, <clause>") or
// ends with ("<clause> if ...", "<clause> as long as ...", "<clause> during your turn")
export function takeCondition(clause) {
  const c = clean(clause);
  const lead = c.match(/^(?:then )?((?:if|as long as) [^,]+|during your turn), (.+)$/);
  if (lead) { const value = readCondition(lead[1]); return value ? { value, rest: lead[2] } : null; }
  const tail = c.match(/^(.+?) ((?:if|as long as) [^,]+|during your turn)$/);
  if (tail) { const value = readCondition(tail[2]); return value ? { value, rest: tail[1] } : null; }
  return null;
}

// ---------- reference: what "it", "they", "that creature" stand for ----------
// ctx: what the ability knows when the clause is read.
//   last           what an earlier clause of the same ability made, moved or chose ({ oos: <scope> } when that clause is
//                  out of scope)
//   targetBefore   an earlier sentence of the ability named a target permanent
//   when           the moment of the ability
//   isSpell        the card is an instant or sorcery
//   attacker       an attacksYou trigger fired once per attacking creature ("a creature ... attacks you")
// → { ref: 'last' | 'target' | 'subject' | 'self' }, in that order of precedence:
//   last      the object of the earlier clause; out of scope when that clause is (null: the reference is unread too)
//   target    the target named before
//   subject   the permanent the trigger is about ("whenever a creature you control enters, put a counter on it"); in a
//             block moment only "that creature", the other creature in the block ("it" there is the card itself); in
//             "whenever a creature attacks you" (attacker) "it / that creature", the attacking creature
//   self      the card itself: only "it / him / her / ~", only on a permanent, only in a moment of its own
// A reference with nothing before it in a spell, or "they / that creature" with nothing to point at, gives null.
const IT = /^(?:it|him|her|~)$/, THOSE = /^(?:they|them|those (?:creatures|permanents|tokens|cards|lands))$/, THAT = /^(?:that|the) (?:creature|permanent|token|card|land|artifact|enchantment)$/;
export function readReference(text, ctx = {}) {
  const t = clean(text);
  if (!IT.test(t) && !THOSE.test(t) && !THAT.test(t)) return null;
  if (ctx.last) return ctx.last.oos ? null : { ref: 'last' };
  if (ctx.targetBefore) return { ref: 'target' };
  if (t === '~' && ATTACHED_WHENS.includes(ctx.when)) return { ref: 'self' };
  if (SUBJECT_WHENS.includes(ctx.when)) return { ref: 'subject' };
  if (BLOCK_WHENS.includes(ctx.when) && THAT.test(t)) return { ref: 'subject' };
  // "whenever a creature attacks you, ~ deals 1 damage to it / that creature": the attacking creature (attacksYou fired
  // once per attacker, ctx.attacker; "it" there is not the card, which doesn't attack)
  if (ctx.when === 'attacksYou' && ctx.attacker && (THAT.test(t) || /^(?:it|him|her)$/.test(t))) return { ref: 'subject' };
  if (IT.test(t) && !ctx.isSpell && (!ctx.when || SELF_WHENS.includes(ctx.when))) return { ref: 'self' };
  return null;
}
