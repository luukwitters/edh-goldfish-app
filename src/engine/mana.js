// Mana: the pool of mana a player can spend this turn, and paying costs from it.
//
// The pool is a list of units, one per mana: { col, kind, src, also, only }
//   col   the colors this unit can be: 'U', 'UB', 'WUBRG', 'C' (colorless), 'CUB' (colorless or U or B)
//   kind  'land' | 'rock' | 'treasure' | 'oneShot' | 'ritual'
//   src   the permanent that made it (tapped when the unit is spent), also = the permanent that fed a filter source
//   only  'commander' when it can only be spent to cast the commander
// Simplification: a source that makes two mana of a choice of colors ("{1}, {T}: add {U}{B}") gives two units that can
// each be either color.
import { COLORS, costMv } from '../profile/cost.js';
import { countOf } from '../profile/amounts.js';
import { matchesFilter } from '../profile/filter.js';
import { matchesEvent } from '../profile/events.js';
import { conditionMet } from './effects.js';

const colOf = produces => (produces?.length ? produces.join('') : 'C');
// (capped: copies of a mana doubler multiply without end; more than this much mana never matters in a turn)
const MAX_UNITS = 100;
// "creatures you control have '{T}: Add ...'": the permanents that get it (e.on: only those, "with a counter on it")
const getsMana = (e, x) => (e.on ? matchesEvent(e.on, x.p, { x }) : matchesFilter(e.filter, x.p));
export const unitsOf = (produces, amount, kind, src, extra = {}) =>
  Array.from({ length: Math.min(MAX_UNITS, Math.max(0, amount || 0)) }, () => ({ col: colOf(produces), kind, src, ...extra }));

// what a unit of this permanent's mana may pay for: only some spells (onlyFor, onlyCommander), or anything as its free
// colors and some spells as all its colors (restricted: { produces, onlyFor })
export function unitLimits(g, x) {
  const m = x.land ?? x.p.mana ?? {};
  if (m.onlyCommander && !x.land) return { only: 'commander' };
  if (m.onlyFor) return { only: m.onlyFor };
  if (m.restricted) return { only: m.restricted.onlyFor, freeCol: colOf((x.land ? landProduces(g, x) : m.produces).filter(c => !m.restricted.produces.includes(c))) };
  return {};
}

export function landCanTap(g, x) {
  if (typeof x.land.condition === 'object' && !conditionMet(g, x.land.condition, { src: x })) return false;
  return !!landProduces(g, x).length;
}

const TYPE_COLOR = { Plains: 'W', Island: 'U', Swamp: 'B', Mountain: 'R', Forest: 'G' };
const statics = (g, d) => g.battlefield.flatMap(y => y.p.effects.filter(e => e.when === 'static' && e.do === d && (!e.condition || conditionMet(g, e.condition, { src: y }))));
// the land types of a land, with "each land is a Swamp" / "lands you control are every basic land type" (F9)
export function landTypesOf(g, x) {
  const t = new Set(x.land?.landTypes ?? []);
  for (const e of statics(g, 'landTypesAdd')) e.types.forEach(k => t.add(k));
  return [...t];
}
// the colors a land taps for: its own, those of added basic land types, and granted abilities ("lands you control have ...")
export function landProduces(g, x) {
  const out = new Set(x.land.produces ?? []);
  // "{T}: Add {R}. Activate only if you control a Mountain": that ability's own colors only while its condition holds
  for (const k of x.land.conditional ?? []) if (!conditionMet(g, k.condition, { src: x })) k.produces.forEach(c => out.delete(c));
  for (const e of statics(g, 'landTypesAdd')) e.types.forEach(k => out.add(TYPE_COLOR[k]));
  for (const e of statics(g, 'grantMana')) if (getsMana(e, x)) e.produces.forEach(c => out.add(c));
  return [...out].sort();
}
// "you may spend mana as though it were mana of any color"
export const anyColorSpend = g => g.battlefield.some(y => y.p.effects.some(e => e.when === 'static' && e.do === 'anyColorSpend'));

// how much more a permanent tapped for mana produces (Mana Reflection ×2, Nyxbloom Ancient ×3)
export function manaFactor(g) {
  return Math.min(8, g.battlefield.reduce((f, y) => f * y.p.effects.filter(e => e.do === 'manaMultiplier').reduce((t, e) => t * e.factor, 1), 1));
}

// Units from untapped lands, mana rocks/dorks, land auras and treasures. Filter sources ("{1}, {T}: add two mana") are fed with the least useful unit.
export function buildPool(g) {
  const pool = [];
  const filters = [];
  for (const x of g.battlefield) {
    if (x.tapped) continue;
    if (x.land) {
      if (!landCanTap(g, x)) continue;
      pool.push(...unitsOf(landProduces(g, x), x.land.perCount ? countOf(g, x.land.perCount, { src: x }) : x.land.amount ?? 1, 'land', x, unitLimits(g, x)));
      for (const b of x.bonus ?? []) pool.push(...unitsOf(b.produces, b.amount ?? 1, 'land', x));
    } else if (x.p.mana && !(x.sick && x.p.mana.sick)) {
      let m = x.p.mana;
      // imprint: the colors of the linked card (none linked: no mana)
      if (m.fromLinked) {
        const cols = [...new Set((x.linked ?? []).flatMap(c => ['W', 'U', 'B', 'R', 'G'].filter(k => (c.p.cost?.[k] ?? 0) > 0 || (c.p.cost?.hybrid ?? []).some(h => h.includes(k)))))];
        if (!cols.length) continue;
        m = { ...m, produces: cols };
      }
      if (m.condition && !conditionMet(g, m.condition, { src: x })) continue;
      if (m.conditional && conditionMet(g, m.conditional.condition, { src: x })) m = { ...m, produces: m.conditional.produces, amount: m.conditional.amount };
      if (m.cost && costMv(m.cost) > 0) filters.push(x);
      else pool.push(...unitsOf(m.produces, m.perCounter ? (x.counters?.[m.perCounter] ?? 0) : m.perCount ? countOf(g, m.perCount, { src: x }) : m.amount, m.oneShot ? 'oneShot' : 'rock', x, unitLimits(g, x)));
    }
  }
  // "if you tap a permanent for mana, it produces twice as much": lands and rocks make more units
  const factor = manaFactor(g);
  if (factor > 1) pool.push(...pool.filter(u => u.kind === 'land' || u.kind === 'rock').flatMap(u => Array.from({ length: factor - 1 }, () => ({ ...u }))));
  // "whenever you tap a land for mana, add one mana of any type that land produced"
  for (const e of statics(g, 'landExtraMana')) for (const u of pool.filter(u => u.kind === 'land' && u.src && (!e.landType || landTypesOf(g, u.src).includes(e.landType))))
    pool.push({ ...u, col: e.produces ? colOf(e.produces) : u.col });
  for (let i = 0; i < g.treasures; i++) pool.push({ col: 'WUBRG', kind: 'treasure', src: null });
  const taken = new Set();
  // "creatures you control have '{T}: add one mana of any color'": permanents without mana of their own become sources
  const grants = statics(g, 'grantMana').filter(e => e.filter.type !== 'land');
  for (const x of g.battlefield) {
    if (x.tapped || x.land || x.p.mana || x.p.tapMana) continue;
    const e = grants.find(e => getsMana(e, x));
    if (!e || (x.sick && x.p.types.includes('Creature'))) continue;
    taken.add(x);
    pool.push(...unitsOf(e.produces, 1, 'rock', x));
  }
  // "tap an untapped creature you control: add mana": permanents that make no mana themselves (no {T}, so no summoning sickness)
  for (const x of g.battlefield) for (const t of x.p.tapMana ?? []) {
    if (t.selfTap && x.tapped) continue;
    const free = g.battlefield.filter(y => y !== x && !y.tapped && !taken.has(y) && !y.land && !y.p.mana && !y.p.tapMana && matchesFilter(t.filter, y.p));
    const uses = Math.floor(free.length / t.n);
    for (let i = 0; i < (t.selfTap ? Math.min(1, uses) : uses); i++) {
      const group = free.slice(i * t.n, (i + 1) * t.n);
      group.forEach(y => taken.add(y));
      pool.push(...unitsOf(t.produces, t.amount, 'tapOther', group[0], { tapAlso: [...group.slice(1), ...(t.selfTap ? [x] : [])] }));
    }
  }
  // "exile ~ from your hand: add mana" (one-shot, from hand)
  for (const c of g.hand) if (c.p.handMana) pool.push(...unitsOf(c.p.handMana.produces, c.p.handMana.amount, 'hand', null, { card: c }));
  for (const x of filters) feedFilter(g, pool, x);
  return pool;
}

// A filter source ("{1}, {T}: add {U}{B}") turns one unit into its own units. Returns false when nothing can feed it.
export function feedFilter(g, pool, x) {
  const m = x.p.mana;
  const out = colOf(m.produces);
  if (costMv(m.cost) !== 1) return false;            // only one-mana filters
  const need = [...COLORS, 'C'].find(k => m.cost[k]);  // a colored filter cost ({B}, {C}) needs a unit of that color
  const cands = pool.map((u, i) => ({ u, i })).filter(({ u }) => (u.kind === 'land' || u.kind === 'rock') && u.src !== x && (!need || u.col.includes(need)));
  if (!cands.length) return false;
  const score = ({ u }) => (u.col === 'C' ? 0 : [...u.col].every(c => out.includes(c)) ? 1 : 2 + u.col.length);
  cands.sort((a, b) => score(a) - score(b));
  const [feeder] = pool.splice(cands[0].i, 1);
  pool.push(...unitsOf(m.produces, m.amount, 'rock', x, { also: feeder.src }));
  return true;
}

// Pay a cost from the pool. Returns the spent units (or true when dry), or null when it can't be paid.
// Options: x (value of X), forCommander (may use commander-only mana), allowTreasure (low-value plays keep treasures),
// virtual (take the units out of this pool, but don't tap or sacrifice anything: for "what if" checks).
// (only: "commander", or a subject filter for "spend this mana only to cast creature spells"; forCard is the spell paid for)
export function pay(g, pool, cost, { x = 0, forCommander = false, allowTreasure = true, dry = false, virtual = false, exclude = null, forCard = null } = {}) {
  const usable = u => !u.only || u.freeCol !== undefined || (u.only === 'commander' ? forCommander : !!forCard && matchesEvent(u.only, forCard, { chosenType: g.pilot?.chosenType }));
  // a unit with free colors: all its colors for the spells it is for, its free colors for anything else
  const asUsed = u => u.freeCol === undefined ? u : forCard && matchesEvent(u.only, forCard, { chosenType: g.pilot?.chosenType }) ? u : { ...u, col: u.freeCol, only: undefined };
  if (!cost) return dry ? true : [];
  const avail = [];
  pool.forEach((u, i) => { if (usable(u) && (allowTreasure || u.kind !== 'treasure') && (u.kind !== 'hand' || (u.card !== exclude && g.hand.includes(u.card))) && !u.tapAlso?.some(y => y.tapped)) avail.push({ u: asUsed(u), i }); });
  const pips = [];
  for (const k of [...COLORS, 'C']) for (let n = 0; n < (cost[k] ?? 0); n++) pips.push([k]);
  let generic = (cost.generic ?? 0) + (cost.X ? x : 0);
  for (const h of cost.hybrid ?? []) {
    const [a, b] = h.split('/');
    pips.push(b === 'P' ? [a, 'life'] : a === '2' ? [b, 'generic2'] : [a, b]);
  }
  const anyColor = anyColorSpend(g);
  const fits = (u, opts) => opts.some(k => k.length === 1 && (anyColor || u.col.includes(k)));
  const supply = opts => avail.filter(a => fits(a.u, opts)).length;
  pips.sort((a, b) => supply(a) - supply(b));       // scarce colors first
  // (a land that can also be cracked for a land - a fetch land that taps for mana, as with "lands are every basic land
  // type" - is spent last: tapping it for mana means it can't be cracked this turn)
  const fetchesToo = u => u.src?.land && u.src.p.effects.some(e => e.when === 'activated' && ((e.tap && e.sacrifice && e.do === 'fetchBasic') || (e.do === 'layer' && e.who === 'self')));
  // (... and so is a land that can become a creature: tapped for mana, it can't attack)
  // (a source that counts - "add {G} for each Elf" - is spent after lands: its count may still grow this turn)
  const counts = u => !!u.src && (u.src.land ? !!u.src.land.perCount : !!(u.src.p?.mana?.perCount || u.src.p?.mana?.perCounter));
  const rank = ({ u }) => (painOf(u) ? 2 : 0) + (u.kind === 'delve' ? -9 : u.kind === 'improvise' || u.kind === 'convoke' ? -7 : 0) + (u.only ? -10 : 0) + (u.kind === 'ritual' ? -5 : 0) + (u.kind === 'treasure' ? 10 : 0) + (u.kind === 'oneShot' ? 6 : 0) + (u.kind === 'hand' ? 8 : 0) + (u.kind === 'tapOther' ? 3 : 0) + (fetchesToo(u) ? 7 : 0) + (counts(u) ? 4 : 0) + (u.col === 'C' ? 0 : u.col.length);
  const used = new Set();
  const paidAs = new Map();                           // unit index -> the color it paid (for pain)
  let life = 0;
  for (const opts of pips) {
    const c = avail.filter(a => !used.has(a.i) && fits(a.u, opts)).sort((a, b) => rank(a) - rank(b))[0];
    if (c) { used.add(c.i); paidAs.set(c.i, opts.find(k => k.length === 1 && (anyColor || c.u.col.includes(k)))); continue; }
    if (opts.includes('life')) { life += 2; continue; } // Phyrexian mana: pay 2 life
    if (opts.includes('generic2')) { generic += 2; continue; }
    return null;
  }
  const rest = avail.filter(a => !used.has(a.i)).sort((a, b) => rank(a) - rank(b));
  if (rest.length < generic) return null;
  for (let n = 0; n < generic; n++) used.add(rest[n].i);
  if (dry) return true;

  // pain: once per source that was spent ("this land deals 1 damage to you"; only for its colored mana when that is all
  // that hurts)
  const hurt = new Set();
  for (const i of used) { const pain = painOf(pool[i]); if (pain && (!pain.colors || pain.colors.includes(paidAs.get(i)))) hurt.add(pool[i].src); }
  const spent = [...used].map(i => pool[i]);
  // the colors of mana spent ("for each color of mana spent to cast it"): the color a pip was paid with, a single-color source for generic
  g.lastColorsSpent = new Set([...used].map(i => paidAs.get(i) ?? (pool[i].col?.length === 1 ? pool[i].col : null)).filter(k => k && k !== 'C' && COLORS.includes(k))).size;
  const keep = pool.filter((_, i) => !used.has(i));
  pool.length = 0; pool.push(...keep);
  if (virtual) return spent;
  g.life -= life + [...hurt].reduce((s, x) => s + painOf({ src: x }).n, 0);
  for (const u of spent) {
    if (u.kind === 'treasure') { g.treasures--; g.treasureSacrificed?.(); }
    if (u.kind === 'delve' && g.gy.includes(u.card)) { g.gy.splice(g.gy.indexOf(u.card), 1); g.exile.push(u.card); }
    if (u.src) u.src.tapped = true;
    if (u.also) u.also.tapped = true;
    for (const y of u.tapAlso ?? []) y.tapped = true;
    if (u.kind === 'hand' && g.hand.includes(u.card)) { g.hand.splice(g.hand.indexOf(u.card), 1); g.exile.push(u.card); }
    if (u.kind === 'oneShot' && u.src && g.battlefield.includes(u.src)) g.leave(u.src, 'graveyard', 'sacrifice');
  }
  return spent;
}

// the life a unit's source costs when it is spent (pain lands, "{T}, pay 1 life: add ...")
const painOf = u => u.src ? (u.src.land ?? u.src.p?.mana)?.pain : null;

// All colors the player can make right now (lands, rocks, treasures), tapped or not.
export function colorsAvailable(g) {
  const s = new Set();
  for (const x of g.battlefield) {
    const prod = x.land ? landProduces(g, x) : x.p.mana?.produces ?? x.p.tapMana?.flatMap(t => t.produces);
    for (const c of prod ?? []) s.add(c);
  }
  for (const e of statics(g, 'grantMana')) if (g.battlefield.some(x => !x.land && getsMana(e, x))) e.produces.forEach(c => s.add(c));
  if (anyColorSpend(g)) for (const c of COLORS) s.add(c);
  if (g.treasures) for (const c of COLORS) s.add(c);
  return s;
}
