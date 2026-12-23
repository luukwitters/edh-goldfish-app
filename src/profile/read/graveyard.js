// Casting cards from your graveyard, one part of the profiler. Three places a card says so, one set of costs:
//   - the card itself (graveyardLine): a keyword with its cost (escape, retrace, jump-start, harmonize, mayhem, a flashback
//     cost with more than mana in it) or "you may cast ~ from your graveyard ..." → p.alt.graveyardCast, a list of ways:
//       { name, cost (none: its own mana cost), extra, condition, after, counters }
//   - a permission for other cards (readGraveyard): "you may cast creature spells from your graveyard", "each nonland card
//     in your graveyard has escape": a static is { do: 'playFromGraveyard', lands, spells, ... }; one for this turn, or an
//     emblem, is { do: 'graveyardPermission', ... } (src/engine/graveyard.js)
//   - a keyword that makes a token from the card (embalm, eternalize, encore): an ability activated from the graveyard
// extra: { exile: { n, on }, discard: { n, land }, sacrifice: { n, what }, life } - what is paid besides mana.
// A cost, amount or condition that isn't read leaves the text unread: it is never taken as free.
import { parseCost } from '../cost.js';
import { parseSubject } from '../events.js';
import { parseCondition } from '../conditions.js';
import { num } from './shared.js';

const NUMBER = '(?:an?|another|one|two|three|four|five|six|seven|eight|nine|ten)';
const SAC = /^(?:land|creature|artifact|enchantment|artifact or creature|creature or artifact|artifact or enchantment)$/;
const PERMANENT_TYPES = ['creature', 'artifact', 'enchantment', 'planeswalker', 'battle'];
const count = w => (w === 'another' ? 1 : num(w));

// "exile three other cards from your graveyard", "pay 3 life and discard a card" (also "paying ...", "exiling ...") → extra, or
// null when a part isn't read; mana in it goes to extra.mana
export function graveyardCosts(text) {
  const extra = {};
  const t = text.trim().replace(/\.$/, '').replace(/\bpaying\b/g, 'pay').replace(/\bexiling\b/g, 'exile').replace(/\bdiscarding\b/g, 'discard').replace(/\bsacrificing\b/g, 'sacrifice');
  for (const part of t.split(/,? and (?=pay |exile |discard |sacrifice )|, /)) {
    let m;
    if ((m = part.match(/^(?:pay )?((?:\{[^}]+\})+)$/)) && !extra.mana) extra.mana = parseCost(m[1]);
    else if ((m = part.match(/^pay (\d+) life$/)) && !extra.life) extra.life = +m[1];
    else if ((m = part.match(new RegExp(`^exile (${NUMBER}) (?:other )?(?:(.+?) )?cards? from your graveyard$`))) && !extra.exile) {
      const on = m[2] ? parseSubject(m[2]) : {};
      if (!on) return null;
      extra.exile = { n: count(m[1]), ...(Object.keys(on).length ? { on } : {}) };
    }
    else if ((m = part.match(new RegExp(`^discard (${NUMBER}) (land )?cards?$`))) && !extra.discard) extra.discard = { n: count(m[1]), ...(m[2] ? { land: true } : {}) };
    else if ((m = part.match(new RegExp(`^sacrifice (${NUMBER}) (.+?)$`))) && !extra.sacrifice) {
      const what = [m[2], m[2].replace(/s$/, '')].find(w => SAC.test(w));
      if (!what) return null;
      extra.sacrifice = { n: count(m[1]), what };
    }
    else return null;
  }
  return extra;
}
const split = extra => { const { mana, ...rest } = extra; return { mana, rest: Object.keys(rest).length ? { extra: rest } : {} }; };

// "creature", "permanent spell with mana value 2 or less", "instant and sorcery", "nonland permanent card" → a filter for
// matchesEvent, or null. "permanent" means every permanent type, never an instant or sorcery.
function cardsOn(text) {
  const t = text.trim().replace(/^(?:an?|each|target|up to one target|the) /, '').replace(/\b(?:spells?|cards?)\b/g, ' ').replace(/ and (?!or)/g, ' or ').replace(/\s+/g, ' ').trim();
  const alt = t.match(/^(.+?) that's an? (\w+) or that has mana value (\d+) or less$/);
  if (alt) {
    const [a, b] = [parseSubject(`${alt[2]} ${alt[1]}`), parseSubject(`${alt[1]} with mana value ${alt[3]} or less`)];
    return a && b ? [a, b] : null;
  }
  if (!t) return [{}];
  if (/\b(?:of|that|those|this|it|~)\b/.test(t)) return null;
  const on = parseSubject(t);
  if (!on) return null;
  if (/\bpermanents?\b/.test(t) && !on.types) on.types = PERMANENT_TYPES;
  return [on];
}

// ---------- the card's own line ----------
// → { casts: [...] } (p.alt.graveyardCast), { effects: [...] } (abilities from the graveyard), or null: another reader's line
export function graveyardLine(line, p) {
  let m;
  const l = line.replace(/\.$/, '');
  // --- keywords
  if ((m = l.match(/^(escape|flashback)—(.+)$/))) {
    const extra = graveyardCosts(m[2]);
    if (!extra) return null;
    const { mana, rest } = split(extra);
    return { casts: [{ name: m[1], cost: mana ?? parseCost(''), ...rest, ...(m[1] === 'flashback' ? { after: 'exile' } : {}) }] };
  }
  // "~ escapes with two +1/+1 counters on it": on the cast read before it
  if ((m = l.match(/^~ escapes with (\w+) ([a-z+\/0-9-]+) counters? on it$/)) && p.alt.graveyardCast?.some(w => w.name === 'escape') && typeof num(m[1]) === 'number') return { counters: { kind: m[2], n: num(m[1]) } };
  if (l === 'retrace') return { casts: [{ name: 'retrace', extra: { discard: { n: 1, land: true } } }] };
  if (l === 'jump-start') return { casts: [{ name: 'jump-start', extra: { discard: { n: 1 } }, after: 'exile' }] };
  // harmonize: one creature of ours may be tapped, {1} less for each point of its power (tapForPower)
  if ((m = l.match(/^harmonize ((?:\{[^}]+\})+)$/))) return { casts: [{ name: 'harmonize', cost: parseCost(m[1]), tapForPower: true, after: 'exile' }] };
  if ((m = l.match(/^mayhem ((?:\{[^}]+\})+)$/))) return { casts: [{ name: 'mayhem', cost: parseCost(m[1]), condition: { selfDiscardedThisTurn: true } }] };
  // a token copy made from the card, as a sorcery (rules 702.128, 702.129, 702.141)
  if ((m = l.match(/^(embalm|eternalize|encore)(?: |—)((?:\{[^}]+\})+)(?:, discard (a card))?$/)) && p.types.includes('Creature')) {
    const base = { when: 'activated', cost: parseCost(m[2]), ...(m[3] ? { discardCost: 1 } : {}), fromGraveyard: true, sorcery: true, do: 'createTokenCopy', of: 'card' };
    if (m[1] === 'encore') return { effects: [{ ...base, n: { count: 'opponents' }, haste: true, sticks: false }] };
    return { effects: [{ ...base, mods: { ...(m[1] === 'eternalize' ? { power: 4, toughness: 4 } : {}), subtypes: ['Zombie'] } }] };
  }
  // --- "(as long as <condition>,) you may cast ~ from your graveyard (as long as / if <condition>) (by <costs> in addition to
  // paying its other costs / rather than paying its mana cost)", with what happens to it afterwards
  let after = {};
  let t = l.replace(/\. if you (?:do|cast (?:~|it) this way), it enters with (\w+) ([a-z+\/0-9-]+) counters? on it$/, (_, n, kind) => { after = { counters: { kind, n: num(n) } }; return ''; })
    .replace(/\. if you cast (?:~|it) this way and it would be put into your graveyard, exile it instead$/, () => { after = { after: 'exile' }; return ''; });
  if (after.counters && typeof after.counters.n !== 'number') return null;
  m = t.match(/^(?:as long as ([^,]+), )?you may cast ~ from your graveyard(?: (?:as long as|if) ([^,]+?))?(?: by (.+?) (in addition to paying its other costs|rather than paying its mana cost))?$/);
  if (!m) return null;
  const condition = m[1] || m[2] ? parseCondition(m[1] ?? m[2]) : undefined;
  if (condition === null || (m[1] && m[2])) return null;
  const extra = m[3] ? graveyardCosts(m[3]) : {};
  if (!extra) return null;
  const { mana, rest } = split(extra);
  if (m[3] && !!mana !== /^rather/.test(m[4])) return null;      // ("by paying {1}{B} in addition": no card, not read)
  return { casts: [{ name: 'graveyard', ...(mana ? { cost: mana } : {}), ...rest, ...(condition ? { condition } : {}), ...after }] };
}

// ---------- permissions for other cards ----------
// static (a static ability, while the permanent is there) or for this turn / one resolution; inside an emblem's quotes: for
// the rest of the game
function permission(s, { isStatic }) {
  let t = s.replace(/^until end of turn, /, () => { isStatic = false; return ''; }).replace(/ this turn$/, () => { isStatic = false; return ''; });
  const once = /^once during each of your turns, /.test(t);
  t = t.replace(/^(?:once during each of your turns|during your turn), /, '');
  const kind = e => ({ do: isStatic ? 'playFromGraveyard' : 'graveyardPermission', ...e, ...(once ? { oncePerTurn: true } : {}) });
  let m, extra = {};
  t = t.replace(/ by (.+?) in addition to paying (?:its|their) other costs$/, (_, c) => { extra = graveyardCosts(c); return ''; });
  if (!extra || extra.mana) return null;
  const cost = Object.keys(extra).length ? { extra } : {};
  // "(X) cards in your graveyard have retrace", "target instant or sorcery card in your graveyard gains flashback until end of turn"
  if ((m = t.match(/^(.+?) in your graveyard( that's an? .+?)? (?:has|have|gains?) (escape|flashback|retrace|jump-start|mayhem)(?: ((?:\{[^}]+\})+))?( until end of turn)?$/))) {
    m.splice(1, 2, m[1] + (m[2] ?? ''));
    if (once || (!m[4] && !isStatic)) return null;
    if (m[4]) isStatic = false;
    const spells = cardsOn(m[1]);
    if (!spells) return null;
    const how = { retrace: { extra: { discard: { n: 1, land: true } } }, 'jump-start': { extra: { discard: { n: 1 } }, after: 'exile' }, flashback: { after: 'exile' }, mayhem: { condition: { selfDiscardedThisTurn: true } } }[m[2]] ?? {};
    const { condition, ...rest } = how;
    // (escape, flashback and mayhem without a cost: the next sentence says what it is, costUnread until then)
    const unread = !m[3] && ['escape', 'flashback', 'mayhem'].includes(m[2]);
    return { do: isStatic ? 'playFromGraveyard' : 'graveyardPermission', lands: false, spells, ...rest, ...(m[3] ? { cost: parseCost(m[3]) } : {}),
      ...(condition ? { cardCondition: condition } : {}), ...(/^(?:up to one )?target /.test(m[1]) ? { one: true } : {}), ...(unread ? { costUnread: true } : {}) };
  }
  if (!(m = t.match(/^you may (.+) from your graveyard$/))) return null;
  const what = m[1];
  if (what === 'play a land' && once) return kind({ lands: true, spells: [], ...cost });
  if (what === 'play lands') return cost.extra ? null : kind({ lands: true, spells: [] });
  if (what === 'play cards') return kind({ lands: true, spells: [{}], ...cost });
  // "play a land from your graveyard or cast a permanent spell with mana value 3 or less": one of them
  if ((m = what.match(/^play (an? .*?)?lands? from your graveyard or cast (an? .+)$/)) && once) {
    const spells = cardsOn(m[2]);
    return spells && (m[1] ?? 'a').trim() === 'a' ? kind({ lands: true, spells, ...cost }) : null;
  }
  if ((m = what.match(/^play lands and cast (.+)$/))) { const spells = cardsOn(m[1]); return spells && !cost.extra ? kind({ lands: true, spells }) : null; }
  // "play forests", "play desert lands": lands of a kind
  if ((m = what.match(/^play ([a-z]+?)(?: lands|s)$/)) && m[1] !== 'land' && m[1] !== 'card') { const on = parseSubject(`${m[1]} land`); return on?.subtypes && !cost.extra ? kind({ lands: true, landsOn: on, spells: [] }) : null; }
  if ((m = what.match(/^cast (.+)$/))) {
    if (/\band\/or\b|\bup to (?!one target)|\b(?:two|three)\b/.test(m[1])) return null;
    const spells = cardsOn(m[1]);
    // "a creature spell", "target instant or sorcery card": one card
    const one = /^(?:an?|target|up to one target) /.test(m[1]);
    if (!spells || (one && isStatic && !once)) return null;
    return kind({ lands: false, spells, ...cost, ...(one && !once ? { one: true } : {}) });
  }
  return null;
}

const EXILE_AFTER = /^if (?:that spell|a spell cast this way|a spell cast from your graveyard this way|an instant or sorcery spell cast this way) would be put into (?:your|a) graveyard, exile it instead$/;
// a whole sentence of any ability → its effect (or a follow-up on the permission before it: upgradeGraveyard), or null
export function readGraveyard(s, ctx) {
  if (!/graveyard|escape cost|flashback cost|mayhem cost|this way|escaped|^if you do, it enters/.test(s)) return null;
  let m;
  const emblem = s.match(/^you get an emblem with "([^"]+)"$/);
  if (emblem) {
    const [first, ...rest] = emblem[1].replace(/\.$/, '').split(/\. /);
    const e = permission(first, { isStatic: true });
    if (!e || e.costUnread || rest.some(r => !EXILE_AFTER.test(r))) return null;
    return { ...e, do: 'graveyardPermission', emblem: true, ...(rest.length ? { after: 'exile' } : {}) };
  }
  if ((m = s.match(/^if you do, it gains "when ~ is put into a graveyard from the battlefield, exile it(?: and you gain (\d+) life)?\.?"$/))) return { upgrade: 'graveyard', thenExile: { life: +(m[1] ?? 0) }, text: s };
  if (/"/.test(s)) return null;
  // the card itself, back from the graveyard ("if you do, ..." after "you may pay {2}": that payment is this effect's)
  if ((m = s.match(/^(if you do, )?(?:you may )?return ~ from your graveyard to (your hand|the battlefield)( tapped)?( with (an?|two|three) ([a-z+\/0-9-]+) counters? on it)?$/))) {
    if (m[1] && !ctx.refs?.pendingPay) return null;
    const payCost = m[1] ? ctx.refs.pendingPay : null;
    if (m[1]) ctx.refs.pendingPay = null;
    return { do: 'move', self: true, from: 'graveyard', to: m[2] === 'your hand' ? 'hand' : 'battlefield', ...(m[3] ? { tapped: true } : {}), ...(m[4] ? { counters: { kind: m[6], n: num(m[5]) } } : {}), ...(payCost ? { payCost } : {}) };
  }
  // other cards back from it, in wordings the recursion patterns don't have: a list of types ("target creature or planeswalker
  // card"), "with lesser mana value" (than what died), "..., then shuffle your graveyard into your library"
  if ((m = s.match(/^(?:you may )?return (?:up to one )?target ((?:creature|artifact|enchantment|planeswalker|land|battle)(?:(?:, or | or |, )(?:creature|artifact|enchantment|planeswalker|land|battle))+) card( with mana value (\d+) or less)? from your graveyard to the battlefield( tapped)?$/)) && !/^(?:artifact or creature|creature or artifact)$/.test(m[1]))
    return { do: 'move', what: { type: m[1].replace(/, or |, /g, ' or '), ...(m[2] ? { maxMv: +m[3] } : {}) }, n: 1, from: 'graveyard', to: 'battlefield', ...(m[4] ? { tapped: true } : {}) };
  if ((m = s.match(/^(?:you may )?return to your hand target ([a-z]+) card in your graveyard with lesser mana value$/)) && parseSubject(m[1])?.types) return { do: 'regrow', filter: { type: m[1] }, lesserMv: true };
  if ((m = s.match(/^return all (land|creature|artifact|enchantment) cards from your graveyard to the battlefield( tapped)?, then shuffle your graveyard into your library$/)))
    return [{ do: 'move', what: { type: m[1] }, n: 'all', from: 'graveyard', to: 'battlefield', ...(m[2] ? { tapped: true } : {}) }, { do: 'move', what: {}, n: 'all', from: 'graveyard', to: 'library', shuffle: true }];
  // the sentences after a permission, about the cards cast with it
  if ((m = s.match(/^(?:the|its) (?:escape|flashback|mayhem) cost is equal to (?:the card's|its|that card's|their) mana cost(?: plus (.+))?$/))) {
    const extra = m[1] ? graveyardCosts(m[1]) : {};
    return extra && !extra.mana ? { upgrade: 'graveyard', costRead: true, ...(m[1] ? { extra } : {}), text: s } : null;
  }
  if (EXILE_AFTER.test(s)) return { upgrade: 'graveyard', after: 'exile', text: s };
  if ((m = s.match(/^if you cast a spell this way, that \w+ enters with a ([a-z]+) counter on it$/))) return { upgrade: 'graveyard', counters: { kind: m[1], n: 1 }, text: s };
  if ((m = s.match(/^if you do, it enters with a ([a-z]+) counter on it( and is an? [a-z]+ in addition to its other types)?$/))) return { upgrade: 'graveyard', counters: { kind: m[1], n: 1 }, text: s, ...(m[2] ? { unread: `it${m[2].slice(4)}` } : {}) };
  // "if ~ escaped" is known of the permanent (x.escaped)
  if (s === 'sacrifice it unless it escaped') return { do: 'sacrificeSelf', condition: { notEscaped: true } };
  if (/^if a card would be put into your graveyard from anywhere this turn, exile (?:it|that card) instead$/.test(s)) return { do: 'graveyardExileTurn' };
  return permission(s, { isStatic: ctx.when === 'static' });
}

// the follow-up sentences above, on the permission they talk about (effects: this ability's, last first). false: there is
// no such permission, the sentence stays unread
export function upgradeGraveyard(effects, e) {
  const on = [...effects].reverse().find(x => ['playFromGraveyard', 'graveyardPermission'].includes(x.do));
  if (!on || (e.costRead && !on.costUnread)) return false;
  if (e.costRead) { delete on.costUnread; if (e.extra) on.extra = e.extra; }
  if (e.after) on.after = e.after;
  if (e.counters) on.counters = e.counters;
  if (e.thenExile) on.thenExile = e.thenExile;
  return true;
}
// does this effect put the card itself from the graveyard into the hand or onto the battlefield? Such an ability works only
// while the card is in the graveyard (rule 113.6k)
export const returnsItself = e => e.do === 'move' && e.self && e.from === 'graveyard' && ['hand', 'battlefield'].includes(e.to);
// the moments of a trigger the engine also looks for in the graveyard (src/engine/graveyard.js)
const GRAVEYARD_MOMENTS = ['youCast', 'permanentEnters', 'creatureDies', 'youSacrifice', 'youDiscard', 'youDraw', 'youGainLife', 'permanentLeaves', 'landfall', 'upkeep', 'endStep', 'combat', 'youAttack'];
// the effects of a triggered ability that works in the graveyard ("whenever you cast a Zombie spell, you may return ~ from
// your graveyard to your hand", "..., if ~ is in your graveyard, ..."): { when: 'inGraveyard', event: the moment }. null: not
// such an ability; false: one the engine has no moment for, or with a part that isn't read (the ability stays unread)
export function graveyardTrigger(effects, when, { inGraveyard = false, unread = false, life = 0 } = {}) {
  if (!inGraveyard && !effects.some(returnsItself)) return null;
  if (['dies', 'etb', 'resolve', 'cast', 'cycle'].includes(when) && !inGraveyard) return null;      // (its own moment: it is there already, or it just got there)
  if (unread || !GRAVEYARD_MOMENTS.includes(when) || !effects.length) return false;
  return effects.map((e, k) => ({ ...e, when: 'inGraveyard', event: when, ...(life && !k ? { lifeCost: life } : {}) }));
}
