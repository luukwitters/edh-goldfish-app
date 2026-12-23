// The graveyard as a place to play from (rules 601.3, 702.34 flashback, 702.81 retrace, 702.133 jump-start, 702.138 escape):
// the ways a card in our graveyard may be cast now, with their costs, and the triggered abilities that work there.
// Read by src/profile/read/graveyard.js:
//   card.p.alt.graveyardCast: the card's own ways { name, cost, extra, condition, after, counters, tapForPower }
//   { do: 'playFromGraveyard' }: a permanent lets us (Game.permissions); { do: 'graveyardPermission' }: for this turn or, from
//   an emblem, for the rest of the game (g.graveyardPermits)
//   { when: 'inGraveyard', event }: a trigger of a card while it is in the graveyard
// A way: { cost (mana, or none: the card's own), extra: { exile, discard, sacrifice, life }, after: 'exile' (a spell that would go
// to the graveyard is exiled), counters (a permanent enters with them),
// thenExile: { life } (the permanent it becomes is exiled when it dies, and we gain life), use() (once-a-turn permissions) }.
import { matchesEvent } from '../profile/events.js';
import { conditionMet } from './effects.js';
import { costMv } from '../profile/cost.js';

const LIFE_BUDGET = 25;          // life paid for cards in one game (as Game's, for "pay life equal to its mana value")
const MAX_GRAVEYARD_TRIGGERS = 5;        // per card and turn: a card that keeps coming back for nothing stops here

const discarded = (g, card) => (g.turnEvents ?? []).some(t => t.when === 'youDiscard' && t.x === card);
const holds = (g, card, c) => {
  const { selfDiscardedThisTurn, ...rest } = c;
  return (!selfDiscardedThisTurn || discarded(g, card)) && conditionMet(g, rest, { src: card });
};
// this turn's permissions and the emblems' (id: for the once-a-turn count)
export function livePermits(g) {
  if (g.graveyardPermits?.length) g.graveyardPermits = g.graveyardPermits.filter(t => t.e.emblem || (t.key === g.turnKey && !t.used));
  return g.graveyardPermits ?? [];
}

// the cards an extra cost takes: null when it can't be paid
const others = (g, card, on) => g.gy.filter(c => c !== card && (!on || matchesEvent(on, c.p)));
const inHand = (g, d) => g.hand.filter(c => !d.land || c.p.land);
export function canPayExtra(g, card, extra) {
  if (!extra) return true;
  const { exile, discard, sacrifice, life } = extra;
  return (!exile || others(g, card, exile.on).length >= exile.n) && (!discard || inHand(g, discard).length >= discard.n)
    && (!sacrifice || g.canSacrifice(sacrifice.what, sacrifice.n)) && (!life || ((g.lifePaid ?? 0) + life <= LIFE_BUDGET && g.life - life >= 5));
}
const worst = (g, cards, n) => cards.map(c => ({ c, s: g.pilot.discardGain(g, c) })).sort((a, b) => b.s - a.s).slice(0, n);
// what the extra cost is worth to us: the fuel, the cards and the permanents it takes
export function extraPrice(g, card, extra) {
  if (!extra) return 0;
  const { exile, discard, sacrifice, life } = extra;
  let v = life ? 0.5 * life : 0;
  if (exile) v += g.pilot.delveOrder(g, others(g, card, exile.on)).slice(0, exile.n).reduce((s, c) => s + Math.max(1, 0.3 * g.pilot.discardGain(g, c)), 0);
  if (discard) v += worst(g, inHand(g, discard), discard.n).reduce((s, x) => s + Math.max(0, -x.s), 0);
  if (sacrifice) v += g.sacrificeCost(sacrifice.what, sacrifice.n, null);
  return v;
}
// paid as the spell is cast, the card itself already out of the graveyard
export function payExtra(g, card, extra) {
  if (!extra) return;
  const { exile, discard, sacrifice, life } = extra;
  if (exile) {
    const gone = g.pilot.delveOrder(g, others(g, card, exile.on)).slice(0, exile.n);
    for (const c of gone) { g.gy.splice(g.gy.indexOf(c), 1); g.exile.push(c); }
    g.log(`exile ${g.names(gone)} from the graveyard`);
  }
  if (discard) g.discardCards(worst(g, inHand(g, discard), discard.n).map(x => x.c));
  if (sacrifice) for (let i = 0; i < sacrifice.n; i++) g.sacrificeChosen(sacrifice.what);
  if (life) { g.life -= life; g.lifePaid = (g.lifePaid ?? 0) + life; g.log(`pay ${life} life`); }
}

// every way to cast this card from the graveyard now (its mana not looked at). Static permissions without a cost of their
// own go through Game.graveyardPlayable, as before.
export function graveyardWays(g, card, { late = false } = {}) {
  if (card.p.land || card.p.alt?.delve) return [];       // (delve and an exile cost would count the same cards twice)
  const ways = [];
  for (const w of card.p.alt?.graveyardCast ?? []) if (!w.condition || holds(g, card, w.condition)) ways.push(w.tapForPower ? harmonized(g, w, late) : w);
  const add = (e, key, done) => {
    if (e.oncePerTurn && g.gyUsed?.turn === g.turn && g.gyUsed[key]) return;
    if (!e.spells.some(on => matchesEvent(on, card.p)) || (e.cardCondition && !holds(g, card, e.cardCondition))) return;
    ways.push({ name: 'permission', cost: e.cost, extra: e.extra, after: e.after, counters: e.counters, thenExile: e.thenExile, use: () => { if (e.oncePerTurn) { if (g.gyUsed?.turn !== g.turn) g.gyUsed = { turn: g.turn }; g.gyUsed[key] = true; } done?.(); } });
  };
  for (const { e, y } of g.permissions('playFromGraveyard')) if (hasTerms(e)) add(e, y.id);
  for (const t of livePermits(g)) if (!t.e.condition || conditionMet(g, t.e.condition, {})) add(t.e, t.id, () => { if (t.e.one) t.used = true; });
  return ways.filter(w => canPayExtra(g, card, w.extra));
}
// a static permission with terms for the card ("by discarding a card in addition", an escape cost, "exile it instead")
export const hasTerms = e => !!(e.cost || e.extra || e.after || e.counters || e.thenExile || e.cardCondition);
// harmonize: tap an untapped creature to pay {1} less for each point of its power - one that can't attack any more this turn
// (summoning sick, or after combat) and makes no mana
function harmonized(g, w, late) {
  const x = g.creatures().filter(x => !x.tapped && !x.p.mana && (late || x.sick)).sort((a, b) => g.powerOf(b) - g.powerOf(a))[0];
  const less = x ? Math.min(g.powerOf(x), w.cost.generic ?? 0) : 0;
  return less > 0 ? { ...w, cost: { ...w.cost, generic: w.cost.generic - less }, tap: x } : w;
}

// the triggered abilities of cards in the graveyard, for one event (fits(e, card): its filter)
export function graveyardTriggers(g, when, what, fits = () => true, ctx = {}) {
  for (const card of [...g.gy]) {
    const all = card.p.effects.filter(e => e.when === 'inGraveyard' && e.event === when);
    if (!all.length || card === ctx.subject?.card || card === ctx.subject) continue;
    const effects = all.filter(e => fits(e, card));
    if (!effects.length || !g.gy.includes(card)) continue;
    const used = card.gyTriggers?.key === g.turnKey ? card.gyTriggers.n : 0;
    if (used >= (effects.some(e => e.oncePerTurn) ? 1 : MAX_GRAVEYARD_TRIGGERS)) continue;
    card.gyTriggers = { key: g.turnKey, n: used + 1 };
    const life = effects.reduce((s, e) => s + (e.lifeCost ?? 0), 0);        // ("you may pay 1 life. if you do, ...")
    if (life && ((g.lifePaid ?? 0) + life > LIFE_BUDGET || g.life - life < 5)) continue;
    if (life) { g.life -= life; g.lifePaid = (g.lifePaid ?? 0) + life; }
    g.log(`${card.p.name} triggers in the graveyard (${what})`);
    g.fire(effects, { src: card, via: card.p.name, ...ctx });
  }
}

// ---------- the pilot's side ----------
// is this card worth having in the graveyard: it can be cast from there or bring itself back
export const worksInGraveyard = p => !!p.alt?.graveyardCast || p.effects.some(e => e.when === 'inGraveyard' || e.stays || (e.fromGraveyard && e.of === 'card'));
// the card itself back from the graveyard: to hand, a card we can cast again (little with a full hand); to the
// battlefield, the permanent
export function returnValue(g, card, to) {
  const p = card?.p, pilot = g.pilot;
  if (!p || pilot.valuingReturn) return 5;
  pilot.valuingReturn = true;
  try {
    if (to === 'hand') return g.hand.length >= 7 ? 0 : p.land ? 8 : Math.min(15, Math.max(0, 0.5 * pilot.castValue(g, card)));
    if (p.land) return pilot.rampValue(g, 1);
    if (p.legendary && g.battlefield.some(y => y.p.name === p.name)) return 0;
    return pilot.permanentValue(g, p, { entering: true }) + pilot.effectsValue(g, p.effects.filter(e => e.when === 'etb'), { src: card });
  } finally { pilot.valuingReturn = false; }
}
// "you may cast ... from your graveyard this turn", "... gains flashback": the best cards it lets us cast with the mana left
// after its source (spent: the mana value of the spell or ability that gives it)
export function permissionValue(g, e, ctx) {
  const pilot = g.pilot;
  if (pilot.valuingReturn) return 0;
  pilot.valuingReturn = true;
  try {
    const src = ctx.exclude ?? (g.battlefield.includes(ctx.src) ? null : ctx.src);
    let mana = (g.pool?.length ?? 0) - (src?.p?.mv ?? 0), v = 0;
    const cards = g.gy.filter(c => c !== src && !c.p.land && e.spells.some(on => matchesEvent(on, c.p)) && (!e.cardCondition || holds(g, c, e.cardCondition)) && canPayExtra(g, c, e.extra))
      .map(c => ({ c, cost: costMv(e.cost ?? c.p.cost), v: pilot.castValue(g, c, { from: 'graveyard' }) - extraPrice(g, c, e.extra) })).filter(x => x.v > 0).sort((a, b) => b.v - a.v);
    for (const x of cards) if (x.cost <= mana) { v += x.v; mana -= x.cost; if (e.one || e.oncePerTurn) break; }
    if (e.lands && g.landsPlayed < 1 && !g.hand.some(c => c.p.land) && g.gy.some(c => c.p.land)) v += pilot.rampValue(g, 1);
    return v + (e.emblem ? 15 : 0);
  } finally { pilot.valuingReturn = false; }
}
