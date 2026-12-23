// "Create ..." sentences the token patterns (read/tokens.js, read/flow.js) don't read whole: several token groups in one
// sentence, a choice between kinds of token, sizes and numbers from a count or from a die, Treasure and Clue tokens by any number,
// tokens for a target player (us) or for each player. The whole sentence is read or none of it: a word that isn't
// understood leaves it to the patterns, which mark it as a gap.
//   n: a number, 'X' (as paid) or a count (amounts.js)     size: the same, for the power and toughness of the token
//   mode: a choice between kinds of token is a choice of one mode (the pilot takes the best, Pilot.bestModes)
import { readTokenGroup, GROUP_COUNT } from '../tokens.js';
import { countSpec } from '../amounts.js';
import { SELF_WHENS, SUBJECT_WHENS } from './shared.js';

// triggers on an event with an amount ("that many", "that much": the damage, the life, the counters)
const AMOUNTS = ['youGainLife', 'countersPut', 'combatDamage', 'youCombatDamage', 'attachedCombatDamage', 'attachedAnyCombatDamage', 'youCombatDamageEach', 'youAttack', 'youDamaged'];
// the moments with an object of their own ("its power", "that creature's power")
const OBJECTS = ['creatureDies', 'youSacrifice', 'permanentLeaves', 'attachedDies', 'attachedLeaves', ...SUBJECT_WHENS];
const SELVES = [...SELF_WHENS.filter(w => w !== 'static'), 'permanentLeaves', 'activated'];

// the amount phrase of the sentence → a count, or null; what "it" and "that ..." are must be known in this moment
export function readCount(phrase, ctx = {}) {
  const t = phrase.replace(/^(?:for each|equal to|where x is)\s+/, '').trim();
  const when = ctx.when ?? (ctx.activated ? 'activated' : undefined);
  let m;
  if (/^(?:the )?(?:amount of )?damage (?:that creature|those creatures|it) dealt(?: to (?:that|those) players?)?$/.test(t)) return AMOUNTS.includes(when) && /amage/.test(when) ? { count: 'eventAmount' } : null;
  if (/^the result$/.test(t)) return ctx.refs?.rolled ? { count: 'roll' } : null;
  if (/^~'s loyalty$/.test(t)) return { count: 'loyalty' };
  if (/^the life paid as ~ entered$/.test(t)) return null;
  if ((m = t.match(/^half (.+?),? rounded (up|down)$/))) { const c = readCount(m[1], ctx); return c && !c.half ? { ...c, ...(c.count === 'permanents' && m[2] === 'down' ? { half: true } : { halved: m[2] }) } : null; }
  if ((m = t.match(/^(twice|three times) (.+)$/))) { const c = readCount(m[2], ctx); return c && !c.mult ? { ...c, mult: m[1] === 'twice' ? 2 : 3 } : null; }
  if (/^the greatest power among other attacking creatures$/.test(t)) return { count: 'greatestAttackingPower', other: true };
  const spec = countSpec(t);
  if (!spec) return null;
  if (spec.of === 'subject') {
    if (/^that spell's/.test(t)) return when === 'youCast' ? spec : null;
    if (/^that card's/.test(t)) return when === 'youDiscard' || when === 'youCast' ? spec : null;
    if (/^the exiled card's/.test(t)) return null;
    // ("its power": the card itself in its own moments)
    if (/^its /.test(t)) return OBJECTS.includes(when) ? spec : SELVES.includes(when) ? { ...spec, of: 'self' } : null;
    // (right after a sacrifice in this ability: the sacrificed creature)
    if (/^that creature's/.test(t) && ctx.refs?.last?.do === 'sacrifice' && !ctx.refs.last.asCost) return { ...spec, of: 'sacrificed' };
    return OBJECTS.includes(when) ? spec : null;
  }
  if (spec.count === 'counters' && / on it$/.test(t) && OBJECTS.includes(when)) return { ...spec, of: 'subject' };
  if (spec.count === 'colorsSpent' || spec.count === 'moved') return /this way$/.test(t) || spec.count === 'colorsSpent' ? spec : null;
  return spec;
}

// split outside quotes
function splitOutside(text, re) {
  const parts = [];
  let from = 0;
  for (const m of text.matchAll(re)) {
    if ((text.slice(0, m.index).split('"').length - 1) % 2 === 1) continue;
    parts.push(text.slice(from, m.index));
    from = m.index + m[0].length;
  }
  return [...parts, text.slice(from)];
}

// (an ability the next sentence gives the token, which takes it away again and isn't read: no token without it)
export const tokenLeavesAgain = ctx => /^(?:it|they|that token|those tokens) (?:has|have) .*"at the beginning of [^":]*\bsacrifice (?:this token|~|it)\b/.test(ctx.next ?? '');
export function readTokenMaker(s, ctx = {}) {
  // ("you may sacrifice another creature. If you do, create ...": the engine's optional sacrifice, then this)
  if (ctx.refs?.last?.do === 'sacrifice' && / equal to that creature's |where x is that creature's /.test(s)) s = s.replace(/^if you do, /, '');
  let m = s.match(/^(?:then |and )*(?:for each ([^,"]+), )?(?:then )?(?:(you|you may|target player|each player) )?creates? (.+?)\.?$/);
  if (!m || (m[2] === 'each player' && m[1])) return null;
  let [, forEach, who, list] = m;
  let amount = null;
  // the amount at the end of the sentence (outside quotes): "..., where x is the number of ...", "... equal to ..."
  const cut = splitOutside(list, /(?<!\beach)(?: (?=for each |equal to )|,? (?=where x is ))/g);
  if (cut.length > 2) return null;
  if (cut.length === 2) { if (forEach) return null; amount = cut[1]; list = cut[0]; }
  if (forEach) amount = `for each ${forEach}`;
  const count = amount ? readCount(amount, ctx) : null;
  if (amount && !count) return null;
  const isX = /^where x is/.test(amount ?? ''), per = /^for each/.test(amount ?? ''), equal = /^equal to/.test(amount ?? '');
  // a choice: "a Food token or a Treasure token", "your choice of a Blood token, a Clue token, or a Food token"
  const choice = /^your choice of /.test(list) || splitOutside(list, /,? or (?=an? )/g).length > 1;
  // ("Name, a legendary 6/6 red Dragon creature token with ...": one group)
  const named = /^(?!(?:your|an?|one|two|three|four|five|six|seven|eight|nine|ten|x|that many|tapped) )[a-z~][a-z~' -]*, a /.test(list);
  const groups = named ? [list] : choice
    ? splitOutside(list.replace(/^your choice of /, ''), /, or (?=an? )| or (?=an? )|, (?=an? )/g)
    : splitOutside(list, new RegExp(`,? and then create (?=${GROUP_COUNT} )|, then create (?=${GROUP_COUNT} )|,? and (?:create )?(?=${GROUP_COUNT} )|, (?=${GROUP_COUNT} )`, 'g'));
  if (choice && groups.length < 2) return null;
  const effects = [];
  for (const g of groups) {
    const t = readTokenGroup(g);
    if (!t) return null;
    let n = t.n, size = t.size;
    const x = isX ? count : 'X';
    if (n === 'number') { if (!equal) return null; n = count; }
    else if (equal) return null;
    else if (n === 'X') n = t.mult || t.half ? (isX ? null : { count: 'x', ...(t.mult ? { mult: t.mult } : {}), ...(t.half ? { halved: t.half } : {}) }) : x;
    else if (n === 'that many') { if (per || !AMOUNTS.includes(ctx.when)) return null; n = { count: 'eventAmount' }; }
    if (n === null) return null;
    if (per) { if (typeof n !== 'number') return null; n = n > 1 ? { ...count, mult: n * (count.mult ?? 1) } : count; }
    if (size) size = x;
    if (t.sizePhrase) { size = readCount(t.sizePhrase, ctx); if (!size) return null; }
    const who_ = who === 'each player' ? { who: 'each' } : {};
    effects.push(t.kind === 'treasure' ? { do: 'treasure', n, ...(t.tapped ? { tapped: true } : {}), ...who_ } : t.kind === 'clue' ? { do: 'investigate', n, ...who_ }
      : { do: 'createToken', n, ...(size ? { size } : {}), ...(t.tapped ? { tapped: true } : {}), ...(t.attacking ? { attacking: true } : {}), token: t.profile, ...who_ });
    if (choice) effects.at(-1).mode = effects.length - 1;
  }
  // ("where x is ..." must have an x to be)
  if (isX && !effects.some(e => e.n === count || e.size === count || e.n?.count === 'x')) return null;
  return effects;
}
// (a sentence the patterns read rightly already: one group of printed-size creature tokens, or a predefined kind, by a
// plain number; it stays with them)
const PLAIN = new RegExp(`^(?:then |and )*create (?:${'a|an|one|two|three|four|five|six|seven|eight|nine|ten|x'}) (?:tapped )?(?:treasure|food|blood|gold|powerstone|junk|lander|map|shard|incubator|\\d+\\/\\d+ [a-z ,'-]+? creature) tokens?[^"]*$`);
export const plainTokens = s => PLAIN.test(s) && !/ and (?=(?:a|an|one|two|three|four|five|six|x) )| or (?=an? )|, (?=an? )|attacking that| for each | equal to |where x is/.test(s);
