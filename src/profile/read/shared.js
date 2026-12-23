// Small helpers the sentence patterns (src/profile/read/*.js) and the card-level reader (src/profile/auto.js) share:
// numbers and colour words, keyword lists, mana from an "add ..." clause.
import { countSpec } from '../amounts.js';

export const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, x: 'X' };
export const num = w => (w in NUM ? NUM[w] : /^\d+$/.test(w) ? +w : null);
export const SYM = /\{([^}]+)\}/g;
export const LAND_TYPES = ['plains', 'island', 'swamp', 'mountain', 'forest'];
export const COLOR_LETTER = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
// Keywords of STATIC_KEYWORDS (src/profile/auto.js) that combat, timing and the opposition do read (summoning sickness, attacking, instant
// speed; blocks, removal and wipes with `opposition`): simulated, not out of scope. test/smoke.js keeps this in step
// with the engine source.
export const SIMULATED_KEYWORDS = ['haste', 'vigilance', 'defender', 'flash', 'double strike', 'exalted', 'infect', 'toxic', 'melee', 'battle cry',
  'flying', 'trample', 'deathtouch', 'first strike', 'menace', 'shadow', 'horsemanship', 'fear', 'intimidate', 'skulk',
  'swampwalk', 'islandwalk', 'mountainwalk', 'forestwalk', 'plainswalk', 'nonbasic landwalk',
  'hexproof', 'shroud', 'indestructible', 'unblockable', 'reach', 'ward', 'lifelink', "can't block", "can't attack", 'one blocker', 'myriad', 'must attack', 'dethrone', 'banding', 'no combat damage to', 'no damage to', 'no combat damage by', 'changeling', 'devoid', 'no activated abilities'];
// the combat keywords an equipment, aura or anthem gives ("has flying and lifelink"): { keywords } (haste is separate)
export const COLOR_WORDS = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
// "protection from black and from red" -> "protection:BR"; "from all colors" -> "protection:WUBRG"; "from the color of your
// choice" -> "protection:choice"; "from everything", "from each of your opponents", "from creatures", "from artifacts",
// "from multicolored" -> "protection:everything", ":opponents", ":creatures", ":artifacts", ":multicolored"; anything else
// (from a creature type, from enchantments, ...) -> null
export function protectionKeyword(text) {
  const m = text.match(/^protection from (.+)$/);
  if (!m) return null;
  if (/^(?:all colors|each color)$/.test(m[1])) return 'protection:WUBRG';
  if (/^the colou?r of your choice$/.test(m[1])) return 'protection:choice';
  const kind = { everything: 'everything', 'each of your opponents': 'opponents', creatures: 'creatures', artifacts: 'artifacts', multicolored: 'multicolored' }[m[1]];
  if (kind) return `protection:${kind}`;
  const words = m[1].split(/,? and from |, from | and /).map(w => COLOR_WORDS[w.trim()]);
  return words.length && words.every(Boolean) ? `protection:${words.join('')}` : null;
}
// a granted keyword as the engine names it: protection ("protection:BR") and ward with its cost ("ward {2}", "ward—pay 3
// life": the keyword ward, which removal weighs, src/engine/interact.js)
export const asKeyword = k => protectionKeyword(k) ?? (/^ward(?: (?:\{[^}]+\})+|—.+)$/.test(k) ? 'ward' : k);
export const grantedKeywords = text => {
  const list = (text ?? '').replace(/, and /g, ', ').replace(/ and from /g, ' & from ').split(/,? and |, /).map(k => k.trim().replace(/ & from /g, ' and from '));
  const keywords = list.map(asKeyword).filter(k => k && k !== 'haste' && (SIMULATED_KEYWORDS.includes(k) || k.startsWith('protection:')));
  return keywords.length ? { keywords } : {};
};
// does a keyword list only hold what the engine reads ("haste" counts: grantHaste)
export const allSimulated = text => (text ?? '').replace(/, and /g, ', ').replace(/ and from /g, ' & from ').split(/,? and |, /).map(k => k.trim().replace(/ & from /g, ' and from '))
  .every(k => !k || k === 'haste' || SIMULATED_KEYWORDS.includes(asKeyword(k)) || protectionKeyword(k));
// sacrifice lists ("sacrifice a creature or enchantment") and an alternative to a cost ("sacrifice a creature or pay {3}")
export const SAC_TYPES = '(?:land|creature|artifact|enchantment|planeswalker|vehicle|token|battle)';
export const OR_INSTEAD = '(?: or (discard a card|pay (?:\\{[^}]+\\})+|sacrifice an? [a-z]+))?';
export const cap = w => w[0].toUpperCase() + w.slice(1);
// ---------- mana from an "add ..." clause ----------
export function parseAdd(clause, identity) {
  const c = clause.replace(/^.*?\badd /, '');
  if (/for each tapped land your opponents control/.test(c)) return { produces: ['R'], amount: 0, special: 'opponentsTappedLands' };
  const per = c.match(/^(\{[wubrgc]\}|one mana of (?:any color|that color|the chosen color)) for each ([a-z+\/0-9-]+) counter on (?:~|it)/);
  if (per) return { produces: /^\{/.test(per[1]) ? [per[1][1].toUpperCase()] : identity.length ? identity : ['W', 'U', 'B', 'R', 'G'], amount: 1, perCounter: per[2] };
  // ("{b} or {g} for each ...": one of those colors each)
  const pc = c.match(/^(\{[wubrgc]\}(?: or \{[wubrgc]\})*|one mana of any color) (for each [^.]+)\.?$/) ?? c.match(/^an amount of (\{[wubrgc]\}) (equal to [^.]+)\.?$/);
  const spec = pc ? countSpec(pc[2]) : null;
  if (spec) return { produces: /^\{/.test(pc[1]) ? [...pc[1].matchAll(SYM)].map(x => x[1].toUpperCase()) : ['W', 'U', 'B', 'R', 'G'], amount: 1, perCount: spec };
  // "add X mana of any one color, where X is ~'s power", "X mana in any combination of colors, where X is the greatest power ..."
  // ("x mana in any combination of {b} and/or {r}, where x is ...": those colors)
  const xm = c.match(/^x mana (?:of any one color|of any color|in any combination of (colors|(?:\{[wubrgc]\}(?:,? (?:and\/or|or|and) |, )?)+)), where x is ([^.]+?)\.?$/);
  const xSpec = xm ? countSpec(xm[2]) : null;
  const xSyms = xm?.[1] && xm[1] !== 'colors' ? [...xm[1].matchAll(SYM)].map(x => x[1].toUpperCase()) : [];
  if (xSpec) return { produces: xSyms.length ? xSyms : identity.length ? identity : ['W', 'U', 'B', 'R', 'G'], amount: 1, perCount: xSpec };
  // "choose a color. Add an amount of mana of that color equal to your devotion to that color": the best color
  if (/^an amount of mana of that color equal to your devotion to that color\.?$/.test(c)) return { produces: identity.length ? identity : ['W', 'U', 'B', 'R', 'G'], amount: 1, perCount: { count: 'devotion', colors: identity.length ? identity : ['W', 'U', 'B', 'R', 'G'], best: true } };
  if (/for each|equal to|an amount of|where x is|\bx mana\b/.test(c)) return null;   // variable amounts: not modeled (yet)
  const chosen = c.match(/^(\w+) mana of the chosen color/);
  if (chosen) return { produces: identity.length ? identity : ['W', 'U', 'B', 'R', 'G'], amount: num(chosen[1]) || 1, note: 'Color chosen as it enters: modeled as any color in your identity.' };
  if (/one mana of any color in your commander's color identity/.test(c)) return { produces: identity.length ? identity : ['C'], amount: 1 };
  if (/one mana of any color that a land an opponent controls could produce/.test(c)) return { produces: ['W', 'U', 'B', 'R', 'G'], amount: 1, note: "Color depends on opponents' lands; modeled as any color." };
  // (our lands make the colors of our commander's identity, as any land's "one mana of any type" here)
  if (/^one mana of any type that a land you control could produce/.test(c)) return { produces: identity.length ? identity : ['C'], amount: 1, note: 'Any type our lands could make: modeled as the colors of our identity.' };
  if (/one mana of any color/.test(c)) return { produces: ['W', 'U', 'B', 'R', 'G'], amount: 1 };
  let m = c.match(/^(\w+) mana in any combination of (.+?)(?:\.|$)/);
  if (m) { const syms = [...m[2].matchAll(SYM)].map(x => x[1].toUpperCase()); return { produces: syms.length ? syms : ['W', 'U', 'B', 'R', 'G'], amount: num(m[1]) || 1 }; }
  m = c.match(/^(\w+) mana of any one color/);
  if (m) return { produces: ['W', 'U', 'B', 'R', 'G'], amount: num(m[1]) || 1 };
  const head = c.split(/\.| instead| if /)[0];   // no split on "," — "add {U}, {B}, or {R}" is one choice
  const options = head.split(/,? or |, /).map(o => [...o.matchAll(SYM)].map(x => x[1].toUpperCase())).filter(o => o.length);
  if (!options.length) return null;
  const out = { produces: [...new Set(options.flat())], amount: Math.max(...options.map(o => o.length)) };   // filter lands: {W}{W}, {W}{B} or {B}{B} = 2
  const thr = c.match(/instead if there are (\w+) or more cards in your graveyard/);
  if (thr) Object.assign(out, { condition: { graveyardAtLeast: num(thr[1]) }, replacesPrevious: true });
  return out;
}
// triggers on what an opponent does: "whenever an opponent casts a <kind of> spell" (their first / second each turn),
// "whenever an opponent draws a card", "whenever an opponent discards a card", "whenever a creature an opponent controls
// dies", "whenever an opponent loses life", "plays a land", "at the beginning of each opponent's upkeep / end step" (the engine raises these events for each other player,
// src/engine/game.js opponentEvent). "That player" in the body is that opponent; "unless that player pays {N}" is the
// opponent's choice (e.tax, Game.opponentPays).
export const OPP_WHENS = ['opponentPermanentEnters', 'opponentUpkeep', 'opponentCast', 'opponentDraw', 'opponentDiscard', 'opponentCreatureDies', 'opponentEndStep', 'opponentDrawStep', 'opponentLosesLife', 'opponentLandEnters'];
// Out-of-scope text that only modifies what p.interact or casting does ("can't be countered", "can't be regenerated",
// "if that spell is countered this way, exile it instead"): read above, so played at a table
// "those creatures don't untap during their controller's next untap step" (the rider of a tap: i.frozen)
export const FROZEN = /^(?:that creature|that permanent|those creatures|those permanents|it|they|each of them) (?:doesn't|don't|do not|does not) untap during (?:(?:its|their) controllers?'s?|that player's) next untap step$/;
// trigger moments whose "it" is the permanent that triggered them (the engine passes it as the subject), and moments
// whose "it" is the card itself (damagesCreature: the creature ~ dealt combat damage to; dealtDamage: ~ itself)
// The triggers of an Equipment or Aura on an event of the permanent it is attached to (ATTACHED_WHENS: "whenever equipped
// creature attacks / deals combat damage to a player") are subject moments too: "it", "that creature" is that permanent
// (rule 301.5, 303.4; "equipped / enchanted creature" in the effect is read as "that creature"), "~" stays the card.
export const ATTACHED_WHENS = ['equippedAttack', 'attachedCombatDamage', 'attachedAnyCombatDamage', 'attachedBlocked'];
export const SUBJECT_WHENS = ['permanentEnters', 'countersPut', 'youTapped', 'youCombatDamageEach', 'damagesCreature', ...ATTACHED_WHENS];
// block moments: "it" is the card itself, "that creature" the other creature in the block (the engine passes it as the
// subject: the creature ~ blocks, or the creature blocking ~ in "becomes blocked by a creature", once per blocker)
export const BLOCK_WHENS = ['blocks', 'becomesBlocked'];
export const SELF_WHENS = ['etb', 'dies', 'selfTapped', 'monstrous','attack', 'blocks', 'becomesBlocked', 'combatDamage', 'dealtDamage', 'exploits', 'cycle', 'upkeep', 'drawStep', 'endStep', 'mainPhase', 'combat', 'postcombatMain', 'static'];
