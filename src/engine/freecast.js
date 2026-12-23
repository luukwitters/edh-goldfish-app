// Free casts in a game (rule 118.9; the effects read in src/profile/read/freecast.js): which cards may be cast without
// paying their mana cost, which of them the pilot casts, and where the others go. A free cast is a normal cast
// (Game.cast: cast triggers, spell counts, additional costs) with an empty cost and X = 0.
import { conditionMet } from './effects.js';
import { countOf } from '../profile/amounts.js';
import { matchesEvent } from '../profile/events.js';
import { pay } from './mana.js';
import { abilities } from './game.js';

const num = n => (typeof n === 'number' ? n : 0);
const isPermanentP = p => !p.types.includes('Instant') && !p.types.includes('Sorcery');
const ourTurn = g => (g.table ? g.table.active === g : !g.theirTurn);
// an amount: a number, 'X' as paid, or a count
const amount = (g, n, ctx) => (n === 'X' ? ctx.x ?? 0 : n && typeof n === 'object' ? countOf(g, n, ctx) : num(n));

// the limit on the mana value: { max, below } | { min } | { exact } | { odd } (total: over all casts, freeCast)
function withinLimit(g, p, mv, ctx) {
  if (!mv) return true;
  const v = p.mv ?? 0;
  if (mv.odd && v % 2 !== 1) return false;
  if (mv.max !== undefined) { const m = amount(g, mv.max, ctx); if (mv.below ? v >= m : v > m) return false; }
  if (mv.min !== undefined && v < amount(g, mv.min, ctx)) return false;
  if (mv.exact !== undefined && v !== amount(g, mv.exact, ctx)) return false;
  return true;
}
const sharesType = (g, p) => g.creatures().some(x => x.p.subtypes.some(s => p.subtypes.includes(s)) || (x.p.keywords.includes('changeling') && p.subtypes.length) || p.keywords.includes('changeling'));
// is this card one the effect lets us cast?
const fits = (g, p, e, ctx) => !p.land && matchesEvent(e.what ?? {}, p) && withinLimit(g, p, e.mv, ctx) && (!e.sharesType || sharesType(g, p))
  && (!e.sharesCardType || ((ctx.subject?.p ?? ctx.subject)?.types ?? []).some(t => p.types.includes(t)));

// what a free cast of this card is worth to the pilot; 0: it isn't cast. With X = 0 an X spell does nothing, and an X
// creature with no toughness of its own dies. lost: the card is gone when it isn't cast, so a permanent whose worth isn't
// known is cast too.
export function freeWorth(g, card, { from = 'library', lost = false } = {}) {
  const p = card.p;
  if (p.land || g.castBanned(p, from)) return 0;
  if (p.cost?.X && (!isPermanentP(p) || String(p.toughness) === '0')) return 0;
  const v = g.pilot.castValue(g, card, { from, x: 0 });
  return v > 0 ? v : lost && g.pilot.deployable(g, card) ? 0.5 : 0;
}
// the free cast as Game.cast takes it, or null when its additional costs can't be paid or it has no legal target
export function freeOption(g, card, from, more = {}) {
  const c = { card, from, cost: {}, x: 0, free: true, ...more };
  return g.affordable(c, Infinity) ? c : null;
}
// the best card to cast for free among these (the mana it saves counts), as a cast; null: none worth it
function bestFree(g, cards, from, { lost = false, more = () => ({}) } = {}) {
  return cards.map(card => ({ card, v: freeWorth(g, card, { from, lost }) })).filter(o => o.v > 0)
    .sort((a, b) => b.v + b.card.p.mv - a.v - a.card.p.mv).map(o => freeOption(g, o.card, from, more(o.card))).find(Boolean) ?? null;
}
// a land played by such an effect uses a land drop (rule 305.2)
function playFreeLand(g, card) {
  if (!ourTurn(g) || g.landsPlayed >= g.landDrops()) return false;
  g.landsPlayed++;
  g.log(`play ${card.p.name}`);
  g.enter(card, { how: 'land', asLand: card.p.land, tapped: g.entersTapped(card.p.land, card) });
  return true;
}

// the cards an effect takes off the top of the library: { pool: what may be cast, others }
function takeFromTop(g, e, ctx) {
  if (e.look !== undefined) return { pool: g.lib.splice(0, Math.max(0, amount(g, e.look, ctx))), others: [] };
  const seen = [];
  for (let total = 0; g.lib.length;) {
    const c = g.lib.shift();
    if (e.until.total) { seen.push(c); total += c.p.mv ?? 0; if (total >= e.until.total) break; continue; }
    if (fits(g, c.p, e.until, ctx)) return { pool: [c], others: seen };
    seen.push(c);
  }
  return e.until.total ? { pool: seen, others: [] } : { pool: [], others: seen };
}
function putRest(g, e, pool, others) {
  const to = (cards, where) => {
    if (where === 'top') g.lib.unshift(...cards);
    else if (where === 'bottom') g.lib.push(...g.rnd.shuffle([...cards]));
    else (where === 'hand' ? g.hand : where === 'graveyard' ? g.gy : g.exile).push(...cards);
  };
  const kept = e.restHand ? pool.filter(c => matchesEvent(e.restHand, c.p)) : [];
  if (kept.length) to(kept, 'hand');
  to(pool.filter(c => !kept.includes(c)), e.rest);
  // ("until you exile a nonland card ... if you don't cast it, put it into your hand": that card, the ones above it stay)
  to(others, e.rest === 'hand' ? 'exile' : e.rest);
  if (pool.length && e.rest === 'hand') g.log(`to hand: ${g.names(pool)}`);
}

// a copy of a card, to be cast: it is no card, so it is in no zone and ceases to exist when it leaves the stack (rule 707.10)
const copyOf = (g, card) => ({ p: card.p, id: g.nextId++, token: true });

// (a function: effects.js and this file import each other)
export function freeCastHandlers() {
  return {
    freeSpells: () => {},
    freeCast: (g, e, ctx) => {
      const allowed = conditionMet(g, e.castIf, ctx);
      const library = e.from === 'library';
      const { pool, others } = library ? takeFromTop(g, e, ctx) : { pool: [], others: [] };
      if (library) g.log(`${ctx.via ?? 'free cast'}: ${g.names([...others, ...pool]) || 'no cards'} from the top`);
      const zones = { hand: g.hand, graveyard: g.gy, command: g.commandZone, discarded: g.gy };
      const places = library ? [['cascade', pool]] : [e.from].flat().map(z => [z === 'discarded' ? 'graveyard' : z, zones[z]]);
      // ("the discarded card": one this resolution discarded, still in the graveyard)
      const right = c => fits(g, c.p, e, ctx) && (e.from !== 'discarded' || !!ctx.moved?.includes(c));
      let left = e.casts === 'all' ? 40 : num(e.casts) || 1, budget = e.mv?.total !== undefined ? amount(g, e.mv.total, ctx) : Infinity;
      if (allowed && e.play && left === 1 && pool[0]?.p.land && playFreeLand(g, pool[0])) { pool.shift(); left = 0; ctx.freeCasts = (ctx.freeCasts ?? 0) + 1; }
      while (allowed && left-- > 0) {
        let c = null;
        for (const [from, cards] of places) {
          // (a graveyard cast that is exiled afterwards; the commander's tax is an additional cost, paid from the mana left)
          const more = card => (e.exileAfter ? { flashback: true } : from === 'command' ? { cost: { generic: g.commanderTax(card) } } : {});
          const o = bestFree(g, cards.filter(k => right(k) && k.p.mv <= budget), from, { lost: library && !['hand', 'top'].includes(e.rest), more });
          if (o && (!c || o.card.p.mv > c.card.p.mv)) c = o;
        }
        if (!c) break;
        budget -= c.card.p.mv;
        if (library) pool.splice(pool.indexOf(c.card), 1);
        ctx.freeCasts = (ctx.freeCasts ?? 0) + 1;
        g.log(`${ctx.via ?? 'free cast'}: cast ${c.card.p.name} for free`);
        const permit = g.castFromGraveyard;          // (a permission of another effect isn't used up by this cast)
        g.cast(c);
        if (c.from === 'graveyard') g.castFromGraveyard = permit;
      }
      if (library) putRest(g, e, pool, others);
    },
    copyCast: (g, e, ctx) => {
      const x = ctx.src;
      let cards = e.from === 'linked' ? (x?.linked ?? []).filter(c => g.exile.includes(c)) : e.from === 'saved' ? [ctx.saved].filter(Boolean) : null;
      if (!cards) {
        // the card to copy, exiled from its graveyard
        const players = e.from === 'graveyard' ? [g] : e.from === 'opponent' ? g.opps : e.from === 'randomPlayer' ? [g.rnd.shuffle([g, ...g.opps])[0]] : [g, ...g.opps];
        const best = list => (e.random ? g.rnd.shuffle([...list])[0] : [...list].sort((a, b) => freeWorth(g, b) - freeWorth(g, a))[0]);
        const of = new Map(players.flatMap(o => o.gy.filter(c => fits(g, c.p, e, ctx)).map(c => [c, o])));
        let picked = e.from === 'each' ? players.map(o => best(o.gy.filter(c => of.has(c)))).filter(Boolean) : [best([...of.keys()])].filter(Boolean);
        if (!picked.length || (!e.random && !e.link && e.from !== 'randomPlayer' && !picked.some(c => freeWorth(g, c) > 0))) return;
        for (const c of picked) { const o = of.get(c); o.gy.splice(o.gy.indexOf(c), 1); (o.exile ??= []).push(c); }
        g.log(`exile ${g.names(picked)} (${ctx.via ?? ''})`);
        if (e.atLeast && picked.length < e.atLeast) return;
        if (e.atLeast) picked = [g.rnd.shuffle(picked)[0]];
        // ("copy each card exiled with ~": the ones of earlier turns too)
        if (e.link && x) { x.linked = [...(x.linked ?? []), ...picked]; picked = x.linked; }
        cards = picked;
      }
      const copies = cards.flatMap(c => Array.from({ length: e.copies ?? 1 }, () => copyOf(g, c)));
      for (const card of copies) {
        const c = freeWorth(g, card) > 0 ? freeOption(g, card, 'cascade') : null;
        if (!c) continue;
        ctx.freeCasts = (ctx.freeCasts ?? 0) + 1;
        g.log(`${ctx.via ?? 'free cast'}: cast a copy of ${card.p.name} for free`);
        g.cast(c);
      }
    },
    // "exile target card from your graveyard", for the rest of the ability to look at (ctx.saved)
    exileSaved: (g, e, ctx) => {
      const c = g.gy.filter(c => fits(g, c.p, e, ctx)).sort((a, b) => freeWorth(g, b) + b.p.mv - freeWorth(g, a) - a.p.mv)[0];
      ctx.saved = c ?? null;
      if (c) { g.gy.splice(g.gy.indexOf(c), 1); g.exile.push(c); g.log(`exile ${c.p.name} (${ctx.via ?? ''})`); }
    },
    // "whenever a creature you control deals combat damage to a player this turn, ...": a trigger for the rest of the turn
    // (Game.eachCombatDamage)
    turnTrigger: (g, e, ctx) => { (g.turnTriggers ??= []).push({ ...e.trigger, key: g.turnKey, ctx: { src: null, via: ctx.via, saved: ctx.saved } }); },
    // the card exiled with the permanent (hideaway, imprint): a land uses a land drop, a spell is cast (X = 0 when free)
    playLinked: (g, e, ctx) => {
      const x = ctx.src;
      const card = (x?.linked ?? []).find(c => g.exile.includes(c));
      if (!card) return;
      const gone = () => { x.linked = x.linked.filter(c => c !== card); };
      if (card.p.land) {
        g.exile.splice(g.exile.indexOf(card), 1);
        if (playFreeLand(g, card)) gone(); else g.exile.push(card);
        return;
      }
      const c = linkedCast(g, e, x);
      if (!c) return;                       // (it stays exiled with the permanent)
      if (e.sacrificeSelf) g.leave(x, 'graveyard', 'sacrifice');
      gone();
      g.log(`play ${card.p.name} (exiled with ${x.p.name})`);
      g.cast(c);
    },
  };
}

// The spell exiled with permanent x as playLinked would cast it now, or null: not worth casting for free, no mana for a
// paid one, an additional cost that can't be paid or no legal target. A permanent that is sacrificed for the cast
// (sacrificeSelf) is gone before its costs are paid: it can't pay one of them too.
export function linkedCast(g, e, x) {
  const card = (x?.linked ?? []).find(c => g.exile.includes(c));
  if (!card || card.p.land || (e.sacrificeSelf && !g.battlefield.includes(x)) || (e.free && !freeWorth(g, card, { from: 'exile' }))) return null;
  const all = g.battlefield;
  if (e.sacrificeSelf) g.battlefield = all.filter(y => y !== x);
  try {
    if (e.free) return freeOption(g, card, 'linked');
    const c = { card, from: 'linked', cost: card.p.cost };
    return g.affordable(c, Infinity) ? c : null;
  } finally { g.battlefield = all; }
}

// A permission to cast spells for free ("you may cast Dragon spells without paying their mana costs", do: 'freeSpells'):
// the casts among `out` (Game.candidates) it applies to, for free. An alternative cost, so not together with another one
// (flashback, an escape cost); the commander tax is still paid, and so is what a graveyard permission asks in addition. One "once during each of your turns" goes to the most expensive spell
// worth casting.
export function addFreeCasts(g, out) {
  const permits = g.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'freeSpells' && e.when === 'static' && (!e.condition || conditionMet(g, e.condition, { src: y }))).map(e => ({ e, y })))
    .filter(({ e, y }) => !e.oncePerTurn || (ourTurn(g) && !y.usedThisTurn?.has('freeSpells')));
  if (!permits.length) return;
  const top = g.lib[0];
  const may = out.filter(c => c.card && !c.free && !c.payLife && !c.cycle && !c.suspend && !c.faceDown && !c.flashback && !c.way?.cost && !c.unearth);
  if (top && !top.p.land && !may.some(c => c.card === top) && permits.some(({ e }) => e.from?.includes('libraryTop'))) may.push({ card: top, from: 'libraryTop' });
  for (const { e, y } of permits) {
    let free = may.filter(c => (!e.from || e.from.includes(c.from)) && fits(g, c.card.p, e, { src: y }) && freeWorth(g, c.card, { from: c.from, lost: true }) > 0);
    if (e.oncePerTurn) free = free.sort((a, b) => b.card.p.mv - a.card.p.mv).slice(0, 1);
    for (const c of free) {
      out.unshift({ ...c, cost: c.from === 'command' ? { generic: g.commanderTax(c.card) } : {}, x: 0, free: true, freeVia: e.oncePerTurn ? y : null });
      if (!e.oncePerTurn && !c.card.p.cost.X && out.includes(c)) out.splice(out.indexOf(c), 1);
    }
  }
}

// The sources to leave untapped until after combat: a permanent that plays its exiled card once this turn's attack is
// made ("if you attacked with three or more creatures this turn", "if an opponent was dealt 7 or more damage this turn"),
// when the creatures that can attack now will do, and the mana for it.
export function heldForFreeCast(g) {
  const held = [];
  for (const x of g.battlefield) for (const ab of abilities(x.p)) {
    const c = ab.condition;
    if (x.tapped || !ab.tap || !ab.effects.some(e => e.do === 'playLinked') || !(c?.attackedWithAtLeast || c?.oppDamagedAtLeast) || conditionMet(g, c, { src: x })) continue;
    if (!linkedCast(g, ab.effects.find(e => e.do === 'playLinked'), x)) continue;
    const att = g.attackers();
    if (c.attackedWithAtLeast ? att.length < c.attackedWithAtLeast : att.reduce((s, a) => s + Math.max(0, g.powerOf(a)), 0) < c.oppDamagedAtLeast) continue;
    const rest = g.pool.filter(u => u.src !== x && !held.includes(u.src) && u.kind !== 'treasure' && u.kind !== 'hand'), left = [...rest];
    if (!pay(g, left, ab.cost ?? {}, { virtual: true, allowTreasure: false })) continue;
    held.push(x, ...rest.filter(u => !left.includes(u)).map(u => u.src).filter(Boolean));
  }
  return held;
}

// What these effects are worth to the pilot: the mana a free cast saves and the card it gives
export function freeCastValue(g, e, ctx = {}) {
  const pilot = g.pilot;
  if (pilot.valuingFree) return 5;        // (a card that casts a card that casts a card ...)
  pilot.valuingFree = true;
  try {
    const worth = c => Math.min(40, freeWorth(g, c));
    const mine = cards => cards.filter(c => c !== ctx.exclude && c !== ctx.src && c !== ctx.src?.card && fits(g, c.p, e, ctx));
    if (e.do === 'freeSpells') return Math.min(40, 8 + mine(g.hand).reduce((s, c) => s + 2 * c.p.mv, 0));
    if (e.do === 'copyCast') {
      if (e.from === 'saved') return 0;
      const pool = e.from === 'linked' ? (ctx.src?.linked ?? []).filter(c => g.exile.includes(c)) : mine(e.from === 'graveyard' ? g.gy : e.from === 'opponent' ? g.opps.flatMap(o => o.gy) : [g, ...g.opps].flatMap(o => o.gy));
      const best = Math.max(0, ...pool.map(worth)), share = e.from === 'each' || e.from === 'randomPlayer' ? 0.5 : 1;
      return Math.min(60, share * best * (e.copies ?? 1) + (e.link ? (ctx.src?.linked ?? []).reduce((s, c) => s + worth(c), 0) : 0));
    }
    if (e.from === 'command') return g.commandZone.length ? 15 : 1;
    if (e.from === 'discarded') return 5;
    if (e.from !== 'library') {
      const cards = mine([e.from].flat().flatMap(z => (z === 'hand' ? g.hand : g.gy))).filter(c => worth(c) > 0).sort((a, b) => b.p.mv - a.p.mv);
      if (!cards.length) return [e.from].flat().includes('hand') ? 2 : 0;
      return Math.min(40, cards.slice(0, e.casts === 'all' ? cards.length : num(e.casts) || 1).reduce((s, c) => s + (e.from === 'hand' ? Math.min(worth(c), 2 + 3 * c.p.mv) : worth(c)), 0));
    }
    // from the library: the chance of a card that may be cast, worth its mana and a card
    const spells = g.lib.filter(c => !c.p.land), cards = spells.filter(c => fits(g, c.p, e, ctx));
    if (!cards.length) return 0;
    const avg = cards.reduce((s, c) => s + (c.p.mv ?? 0), 0) / cards.length, p = cards.length / g.lib.length;
    const n = e.look !== undefined ? amount(g, e.look, ctx) : null;
    const hits = e.until?.total ? Math.max(1, e.until.total / Math.max(1, avg)) : n === null ? cards.length / Math.max(1, spells.filter(c => fits(g, c.p, e.until, ctx)).length)
      : e.casts === 'all' ? n * p : Math.min(num(e.casts) || 1, 1 - (1 - p) ** n + (num(e.casts) > 1 ? n * p / 2 : 0));
    return Math.min(60, Math.min(e.until && !e.until.total ? 1 : Infinity, hits) * (8 + 3 * avg));
  } finally { pilot.valuingFree = false; }
}
