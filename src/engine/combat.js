// Combat at a table of real players (rules 506-511), and the choices the players make in it.
//
// Rules: each attacking creature attacks one player of its controller's choice (an attack can be split over the
// players). Each defending player blocks with its untapped creatures: a blocker blocks one attacker, an attacker can be
// blocked by any number of them. Evasion: flying (blocked only by flying or reach), menace (two or more blockers),
// shadow, horsemanship, fear, intimidate, skulk, landwalk (not blocked by a player who controls a land of that type, or a
// nonbasic land), unblockable. First strike and double strike get their own damage step
// before the regular one (rule 510.4): a creature that dies in it deals no regular damage. An attacker divides its
// damage over its blockers as its controller likes (rule 510.1c; there is no damage assignment order since 2024);
// with trample, what is left after lethal damage to every blocker (with deathtouch 1 is lethal) goes to the player. A
// blocked attacker whose blockers are all gone deals no damage, unless it has trample. Deathtouch, lifelink,
// indestructible; infect and toxic give poison counters.
//
// Choices, all in one value scale (roughly: one life point of a player at 20 life):
//   - a creature is worth its combat value (worth): power, toughness, keywords, and what else it does for its player;
//   - damage costs a player more as its life gets lower (lifeCost), and dying costs everything;
//   - the defending player blocks attacker by attacker, the most dangerous first (blockPlan): no block, one blocker,
//     or two or three together (to kill a big attacker, or against menace), whichever is worth the most to it: the
//     attacker's worth if it dies, minus its own blockers that die, plus the damage it doesn't take (so it chump
//     blocks only when the damage would really hurt, and gang blocks when the kill is worth what it loses);
//   - the attacking player predicts those blocks (the defender's own choice, as a good player would) and chooses which
//     creatures attack and whom (planAttack): a creature that would die to a double block for less than it gains
//     stays home, attackers that can't get through at one player may go at another, and lethal damage is worth the most.
import { indestructible } from './interact.js';
import { isBasicLand } from '../profile/filter.js';
import { conditionMet } from './effects.js';

export const COMBAT = {
  lifeBase: 0.3, lifeScale: 8,    // one point of life is worth lifeBase + lifeScale / life: 0.7 at 20 life, 1.1 at 10, 1.9 at 5
  lethal: 1000,                   // to the defending player: dying (it blocks whatever it takes not to)
  overkill: 10,                   // ... and each point past lethal, so a block that saves part of a lethal attack still counts
  eliminate: 80,                  // to the attacking player: knocking a player out
  attackCost: 0.3,                // a tapped attacker can't block until its next turn (a dangerous crack-back: Game.keepDefenders)
  maxGang: 3,                     // the most blockers a player puts on one attacker
  gangFrom: 5,                    // the blockers that are tried together (the strongest ones that can block it)
  body: 2,                        // any creature: it can still block and attack in later turns (a 1/1 token is not just 1 power)
};

const H = [0];
for (let i = 1; i <= 400; i++) H[i] = H[i - 1] + 1 / i;
const harmonic = n => H[Math.max(0, Math.min(400, Math.floor(n)))];
export const pointWorth = life => COMBAT.lifeBase + COMBAT.lifeScale / Math.max(1, life);
// what losing dmg life costs a player at this life total (not lethal): the sum of the worth of each point lost
export const lifeCost = (life, dmg) => dmg <= 0 ? 0 : COMBAT.lifeBase * dmg + COMBAT.lifeScale * (harmonic(life) - harmonic(life - dmg));

const COLORS = ['W', 'U', 'B', 'R', 'G'];
// landwalk: 'swampwalk' -> 'swamp', 'nonbasic landwalk' -> 'nonbasic'
const walksOf = kw => kw.flatMap(k => k === 'nonbasic landwalk' ? ['nonbasic'] : (k.match(/^(plains|island|swamp|mountain|forest)walk$/)?.slice(1) ?? []));
// what a landwalk can walk over at this player: its lands' types, and 'nonbasic' when it has a nonbasic land
export const landTypesOf = g => new Set(g.lands().flatMap(x => [...x.p.subtypes.map(t => t.toLowerCase()), ...(isBasicLand(x.p) ? [] : ['nonbasic'])]));
const colorsOf = p => p.keywords?.includes('devoid') ? [] : COLORS.filter(c => p.cost?.[c] > 0 || (p.cost?.hybrid ?? []).some(h => String(h).includes(c)));

// protection keywords as a set: colors ('protection:BR' -> B, R; the color of your choice: all of them) and the other
// qualities ('protection:creatures' -> creatures)
const protectionSet = kw => new Set(kw.filter(k => k.startsWith('protection:')).map(k => k.slice(11))
  .flatMap(k => k === 'choice' ? COLORS : /^[WUBRG]+$/.test(k) ? [...k] : [k]));
// does a creature with this protection set stop this creature (it can't block it, its damage is prevented; rule 702.16):
// everything, the opponents (every creature in combat is an opponent's), creatures, or the creature's color or kind
const protects = (prot, s) => !!prot && (['everything', 'opponents', 'creatures'].some(k => prot.has(k)) || s.colors.some(c => prot.has(c))
  || (prot.has('artifacts') && s.artifact) || (prot.has('multicolored') && s.colors.length > 1));

// a creature's numbers in this combat (g.combatStats: power with anthems and attack bonuses), its keywords and worth
export function combatant(g, x, attackers = null) {
  const s = g.combatStats(x, attackers ?? [], !attackers);
  const kw = g.keywordsOf(x, g.anthemsOn(x, !!attackers?.includes(x)));
  Object.assign(s, {
    owner: g, double: kw.includes('double strike'), lifelink: kw.includes('lifelink'), indestructible: indestructible(x),
    menace: kw.includes('menace'), unblockable: kw.includes('unblockable'), shadow: kw.includes('shadow'),
    horsemanship: kw.includes('horsemanship'), fear: kw.includes('fear'), intimidate: kw.includes('intimidate'),
    skulk: kw.includes('skulk'), landwalk: walksOf(kw), landTypes: landTypesOf(g), reach: kw.includes('reach'), infect: kw.includes('infect'), toxic: kw.includes('toxic'),
    protection: protectionSet(kw), mod: (n, toPlayer, target) => g.modDamage(n, { colors: colorsOf(x.p), combat: true, toPlayer, target }), regen: (x.regen ?? 0) + (g.umbraOf?.(x) ? 1 : 0), prevented: !!x.fog || kw.includes('no combat damage by'), safe: kw.includes('no combat damage to') || kw.includes('no damage to'), marked: x.marked ?? 0, prevent: x.prevent ?? 0, shieldCounters: x.counters?.shield ?? 0, vigilance: kw.includes('vigilance'), banding: kw.includes('banding'), oneBlocker: kw.includes('one blocker'), minBlockerPower: x.p.minBlockerPower ?? 0, artifact: x.p.types.includes('Artifact'), colors: colorsOf(x.p), token: !!x.token,
  });
  s.worth = worth(g, s);
  return s;
}

// what a creature is worth in combat to its player: its body, its combat keywords, and the rest of what it does
// (cached per turn: the pilot's value of the card beyond its body, a third of it, at most 20; a commander 15 more)
function utility(g, x) {
  if (x.token) return 0;
  if (x.utilityAt?.[0] === g.turn) return x.utilityAt[1];
  const v = Math.min(20, Math.max(0, g.pilot.permanentValue(g, x.p) - g.pilot.creatureValue(x.p)) / 3) + (x.p.commander ? 15 : 0);
  x.utilityAt = [g.turn, v];
  return v;
}
const worth = (g, s) => COMBAT.body + 2 * s.power + 0.5 * Math.max(0, s.toughness) + utility(g, s.x)
  + ['flying', 'trample', 'deathtouch', 'lifelink', 'firstStrike'].filter(k => s[k]).length;

// can this blocker block this attacker (on its own; menace needs a second blocker, see options)
export function canBlock(b, a) {
  if (a.unblockable) return false;
  if (a.flying && !b.flying && !b.reach) return false;
  if (a.shadow !== b.shadow) return false;                      // shadow blocks and is blocked only by shadow
  if (a.horsemanship && !b.horsemanship) return false;
  if (a.fear && !b.artifact && !b.colors.includes('B')) return false;
  if (a.intimidate && !b.artifact && !b.colors.some(c => a.colors.includes(c))) return false;
  if (a.skulk && b.power > a.power) return false;
  if (a.landwalk?.some(t => b.landTypes?.has(t))) return false;     // landwalk: the blocker's player controls that land
  if (b.power < (a.minBlockerPower ?? 0)) return false;
  if (protects(a.protection, b)) return false;                          // protection: not blocked by that color or kind
  return true;
}

// ---------- damage ----------
// protection from the source's color or kind: its damage is prevented
const shielded = (target, source) => protects(target.protection, { colors: source.colors ?? [], artifact: source.artifact });
export const strikesNow = (c, step) => strikes(c, step);
const strikes = (c, step) => step === 'first' ? c.firstStrike : (!c.firstStrike || c.double);
const dies = (c, dmg, deathtouched) => !c.indestructible && (dmg >= c.toughness || deathtouched);

// one attacker and its blockers at the start of combat damage
export function fightState(a, bs) {
  return { a, bs, blocked: bs.length > 0, dmgA: a.marked ?? 0, dmgB: bs.map(b => b.marked ?? 0), deadA: false, deadB: bs.map(() => false),
    gone: bs.map(() => false), toPlayer: 0, gainA: 0, gainB: bs.map(() => 0) };
}
export const damageSteps = groups => groups.some(st => st.a.firstStrike || st.bs.some(b => b.firstStrike)) ? ['first', 'regular'] : ['regular'];

// one combat damage step for one attacker and its blockers: all damage at once, then who dies (rule 510.2, 704)
// returns what happened in this step: { toPlayer, gainA, gainB, deadA, deadB }
export function damageStep(st, step) {
  const { a, bs } = st;
  // damage shields left (read at the first damage step: a combat trick may have added one after the blocks)
  st.prevA ??= a.prevent ?? 0; st.prevB ??= bs.map(b => b.prevent ?? 0);
  const live = bs.map((b, i) => i).filter(i => !st.deadB[i] && !st.gone[i]);
  const toB = bs.map(() => 0);
  let toPlayer = 0, toA = 0, deathA = false;
  const fromB = [];          // the blockers that deal the attacker damage in this step
  if (!st.deadA && !st.goneA && strikes(a, step) && a.power > 0 && !a.prevented) {
    if (!st.blocked) toPlayer = a.power;
    else if (!live.length) { if (a.trample) toPlayer = a.power; }
    else {
      const need = i => a.deathtouch ? 1 : Math.max(0, bs[i].toughness - st.dmgB[i]);
      let left = a.power;
      if (a.trample && live.reduce((s, i) => s + need(i), 0) <= left) {
        for (const i of live) { toB[i] = need(i); left -= need(i); }
        toPlayer = left;
      } else if (live.some(i => bs[i].banding)) {
        // banding (rule 702.22j): a blocker has banding, so the defending player divides the attacker's damage - all of
        // it on one blocker that survives it (or can't die), else on the least valuable one
        const takes = i => bs[i].indestructible || (!a.deathtouch && bs[i].toughness - st.dmgB[i] > left);
        const i = live.find(takes) ?? [...live].sort((p, q) => bs[p].worth - bs[q].worth)[0];
        toB[i] = left;
      } else {
        // the attacker kills the most valuable blockers it can; the rest goes toward one it can't finish yet
        const order = live.filter(i => !bs[i].indestructible).sort((i, j) => bs[j].worth - bs[i].worth);
        for (const i of order) if (need(i) <= left && !shielded(bs[i], a)) { toB[i] = need(i); left -= need(i); }
        if (left > 0) toB[order.find(i => toB[i] < need(i)) ?? live[0]] += left;
      }
    }
  }
  if (!st.deadA && !st.goneA) for (const i of live) if (strikes(bs[i], step) && bs[i].power > 0 && !bs[i].prevented && !shielded(a, bs[i])) { toA += bs[i].mod ? bs[i].mod(bs[i].power, false, a.owner) : bs[i].power; fromB.push(i); if (bs[i].deathtouch) deathA = true; }
  for (const i of live) if (shielded(bs[i], a) || bs[i].safe) toB[i] = 0;
  if (st.noTarget || st.defender?.fogged || a.noPlayer) toPlayer = 0;
  // damage modifiers ("deals double that damage instead"): as each amount is dealt
  if (a.mod) { for (const i of live) if (toB[i]) toB[i] = a.mod(toB[i], false, bs[i].owner); if (toPlayer) toPlayer = a.mod(toPlayer, !a.at, st.defender ?? null); }
  // damage shields ("prevent the next N damage that would be dealt to ~"): they soak the damage first, across both steps
  for (const i of live) if (toB[i] && st.prevB[i]) { const p = Math.min(toB[i], st.prevB[i]); toB[i] -= p; st.prevB[i] -= p; }
  // shield counters (rule 122.1c): all the damage one would be dealt is prevented, and one is removed (Game, after the step)
  for (const i of live) if (toB[i] && (bs[i].shieldCounters ?? 0) > (st.shieldB?.[i] ?? 0)) { toB[i] = 0; (st.shieldB ??= [])[i] = (st.shieldB[i] ?? 0) + 1; }
  if (toA && (a.shieldCounters ?? 0) > (st.shieldA ?? 0)) { toA = 0; deathA = false; st.shieldA = (st.shieldA ?? 0) + 1; }
  if (toPlayer && st.defender?.preventYou) { const p = Math.min(toPlayer, st.defender.preventYou); toPlayer -= p; st.defender.preventYou -= p; }
  const dealtByA = toPlayer + toB.reduce((s, v) => s + v, 0);
  const gainA = a.lifelink ? dealtByA : 0;
  const gainB = bs.map((b, i) => b.lifelink && !b.prevented && !a.safe && live.includes(i) && !st.deadA && !st.goneA && strikes(b, step) ? b.power : 0);
  st.toPlayer += toPlayer; st.gainA += gainA; st.dmgA += toA;
  const deadB = [], regenB = [];
  for (const i of live) {
    st.dmgB[i] += toB[i]; st.gainB[i] += gainB[i];
    if (toB[i] > 0 && dies(bs[i], st.dmgB[i], a.deathtouch)) {
      // a regeneration shield: tapped and removed from combat instead (its damage removed)
      if ((bs[i].regen ?? 0) > (st.usedB?.[i] ?? 0)) { (st.usedB ??= [])[i] = (st.usedB[i] ?? 0) + 1; st.gone[i] = true; st.dmgB[i] = 0; regenB.push(i); }
      else { st.deadB[i] = true; deadB.push(i); }
    }
  }
  if (a.safe) { toA = 0; deathA = false; }
  if (toA && st.prevA) { const p = Math.min(toA, st.prevA); toA -= p; st.prevA -= p; if (!toA) deathA = false; }
  let deadA = !st.deadA && toA > 0 && dies(a, st.dmgA, deathA), regenA = false;
  if (deadA && (a.regen ?? 0) > 0 && !st.usedA) { deadA = false; regenA = true; st.usedA = true; st.goneA = true; st.dmgA = 0; }
  if (deadA) st.deadA = true;
  // (hitB: the blockers the attacker dealt damage to; hitA: the blockers that dealt the attacker damage - for "whenever ~
  // deals combat damage to a creature" and "whenever ~ is dealt damage", src/engine/game.js; toB / toA: how much, for
  // "that much")
  const hitB = live.filter(i => toB[i] > 0);
  const hitA = toA > 0 ? fromB : [];
  return { toPlayer, gainA, gainB, deadA, deadB, regenA, regenB, hitB, hitA, toB, toA };
}

// the whole fight, for planning: both damage steps (blocked: an attacker stays blocked when its blockers are removed)
export function fight(a, bs, blocked = bs.length > 0) {
  const st = fightState(a, bs);
  st.blocked = blocked;
  for (const step of damageSteps([st])) damageStep(st, step);
  return st;
}

// ---------- combat tricks ----------
// a creature's numbers with a pump or a shield on it: { power, toughness, keywords }
export function boosted(s, { power = 0, toughness = 0, keywords = [], prevented = false, regen = 0, prevent = 0 }) {
  const k = new Set(keywords);
  return { ...s, protection: new Set([...(s.protection ?? []), ...protectionSet(keywords)]), power: s.power + power, toughness: s.toughness + toughness, prevented: s.prevented || prevented, regen: (s.regen ?? 0) + regen, prevent: (s.prevent ?? 0) + prevent,
    firstStrike: s.firstStrike || k.has('first strike') || k.has('double strike'), double: s.double || k.has('double strike'),
    deathtouch: s.deathtouch || k.has('deathtouch'), trample: s.trample || k.has('trample'), lifelink: s.lifelink || k.has('lifelink'),
    indestructible: s.indestructible || k.has('indestructible') };
}
// one attacker's fight as it stands (st: its blockers, the ones removed from combat), from the attacking player's side:
// the creatures killed minus the ones lost, and the damage to the player or planeswalker it attacks (life: that player's)
export function fightValue(st, life, swap = null) {
  const a = swap?.get(st.a) ?? st.a;
  if (st.goneA) return 0;
  const bs = st.bs.filter((b, k) => !st.gone[k]).map(b => swap?.get(b) ?? b);
  const r = fight(a, bs, st.blocked);
  const dmg = st.noTarget ? 0 : r.toPlayer;
  const hurt = a.at ? walkerLoss(a.at, dmg) : dmg >= life ? COMBAT.eliminate : lifeCost(life, dmg);
  return (r.deadA ? -a.worth : 0) + bs.reduce((s, b, i) => s + (r.deadB[i] ? b.worth : 0), 0) + hurt
    + pointWorth(20) * (r.gainA - r.gainB.reduce((s, n) => s + n, 0));
}

// ---------- the defending player's choice ----------
// dv: the defending player's position against this attacker's controller: { life, poison, cmd }
// an attacker's damage: to the player (life, or poison with infect; toxic; commander damage), or to the planeswalker it
// attacks (a.at: { x, loyalty, worth }; damage removes loyalty, rule 120.3c)
const hit = (a, n) => a.at ? { life: 0, poison: 0, cmd: 0, at: a.at, n }
  : { life: a.infect ? 0 : n, poison: a.infect ? n : (a.toxic && n > 0 ? 1 : 0), cmd: a.commander ? n : 0 };
const total = () => ({ life: 0, poison: 0, cmd: 0, w: new Map() });
const copy = t => ({ ...t, w: new Map(t.w) });
const addHit = (t, h, sign = 1) => {
  t.life += sign * h.life; t.poison += sign * h.poison; t.cmd += sign * h.cmd;
  if (h.at) t.w.set(h.at, (t.w.get(h.at) ?? 0) + sign * h.n);
};
const overLethal = (dv, t) => Math.max(t.life - dv.life + 1, dv.poison + t.poison - 9, dv.cmd + t.cmd - 20);
export const isLethal = (dv, t) => overLethal(dv, t) > 0;
// a planeswalker that loses all its loyalty is lost; damage short of that costs part of it
export const walkerLoss = (w, n) => n <= 0 ? 0 : n >= w.loyalty ? w.worth : 0.6 * w.worth * n / Math.max(1, w.loyalty);
// what this much damage costs the defending player
export function harm(dv, t) {
  const over = overLethal(dv, t);
  if (over > 0) return COMBAT.lethal + COMBAT.overkill * over;
  return lifeCost(dv.life, t.life) + t.poison * pointWorth(dv.life) * dv.life / Math.max(1, 10 - dv.poison) + 0.1 * t.cmd
    + [...t.w].reduce((s, [w, n]) => s + walkerLoss(w, n), 0);
}

// the blocker sets tried on one attacker: one blocker (not against menace); two or three together when that is needed
// to kill it or for menace (the strongest ones that can block it)
function options(a, free) {
  const legal = free.filter(b => canBlock(b, a));
  const out = a.menace ? [] : legal.map(b => [b]);
  if (legal.length < 2 || a.oneBlocker) return out;
  const killsAlone = !a.menace && legal.some(b => b.deathtouch || b.power >= a.toughness);
  if (killsAlone && !a.firstStrike) return out;
  const top = [...legal].sort((p, q) => q.power - p.power).slice(0, COMBAT.gangFrom);
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) out.push([top[i], top[j]]);
  if (COMBAT.maxGang >= 3 && top.length >= 3 && !top.some((b, i) => top.slice(i + 1).some(c => b.power + c.power >= a.toughness || b.deathtouch || c.deathtouch)))
    for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) for (let k = j + 1; k < top.length; k++) out.push([top[i], top[j], top[k]]);
  return out;
}

// the defending player's blocks against the attackers coming at it: Map attacker -> its blockers (stats)
export function blockPlan(dv, attackers, blockers) {
  const plan = new Map(attackers.map(a => [a, []]));
  if (!blockers.length) return plan;
  // a block tax ("creatures can't block unless their controller pays {1} for each"): as many blockers as its mana pays for
  const maxBlockers = dv.blockTax ? Math.floor((dv.mana ?? 0) / dv.blockTax) : Infinity;
  let used = 0;
  const free = new Set(blockers);
  const full = new Map(attackers.map(a => [a, fight(a, []).toPlayer]));
  const tot = total();
  for (const a of attackers) addHit(tot, hit(a, full.get(a)));
  const order = [...attackers].sort((p, q) => (pointWorth(dv.life) * full.get(q) + q.worth) - (pointWorth(dv.life) * full.get(p) + p.worth));
  for (const a of order) {
    if (!free.size) break;
    const before = harm(dv, tot);
    const without = copy(tot); addHit(without, hit(a, full.get(a)), -1);
    let best = null;
    for (const bs of options(a, [...free])) {
      if (used + bs.length > maxBlockers) continue;
      const r = fight(a, bs);
      const t = copy(without); addHit(t, hit(a, r.toPlayer));
      const v = before - harm(dv, t) + (r.deadA ? a.worth : 0) - bs.reduce((s, b, i) => s + (r.deadB[i] ? b.worth : 0), 0)
        + pointWorth(dv.life) * r.gainB.reduce((s, n) => s + n, 0);
      if (v > (best?.v ?? 0)) best = { bs, v, t };
    }
    if (!best) continue;
    plan.set(a, best.bs);
    used += best.bs.length;
    for (const b of best.bs) free.delete(b);
    Object.assign(tot, best.t);
  }
  return plan;
}

// ---------- the attacking player's choice ----------
// the defending players' positions, blockers and how much g wants to attack them (the threat, and a grudge)
export function defenders(g) {
  return g.table.others(g).map((o, i) => ({ o, i })).filter(({ o }) => g.table.alive(o)).map(({ o, i }) => ({
    o, i, dv: { life: g.oppLife[i], poison: g.poison[i], cmd: g.cmdDamage[i], blockTax: blockTaxOf(g, null), mana: o.openMana?.length ?? 0 },
    blockers: o.blockers().map(b => combatant(o, b.x)),
    weight: 1 + Math.min(1, (0.25 * o.threat() + 0.2 * (g.damageFrom?.get(o) ?? 0)) / 20),
    // an attack tax per attacker ("creatures can't attack you unless their controller pays {2} for each")
    tax: o.battlefield.reduce((s, y) => s + y.p.effects.filter(e => e.do === 'attackTax' && !(e.untapped && y.tapped) && conditionMet(o, e.condition, { src: y })).reduce((t, e) => t + e.n, 0), 0),
    // its planeswalkers, which can be attacked too (rule 506.1): worth half their value to it, plus their loyalty
    walkers: [...o.battlefield.filter(x => x.loyalty > 0 && x.p.types.includes('Planeswalker') && !x.shield?.phased)
      .map(x => ({ x, loyalty: x.loyalty, worth: Math.min(30, 0.5 * Math.max(0, o.pilot.permanentValue(o, x.p))) + x.loyalty })),
    // g's own battles that o protects (rule 310.7: attacked by the protector's opponents; attacking another player's
    // battle only helps that player, so g attacks its own): defeating one gives g its back face
      ...g.battlefield.filter(x => x.defense > 0 && x.protector === o)
        .map(x => ({ x, loyalty: x.defense, battle: true, worth: Math.min(30, 0.5 * Math.max(0, x.p.back ? g.pilot.permanentValue(g, x.p.back) : 10)) + x.defense }))],
  }));
}

// the block tax of g's attack: its permanents with a block tax, and (while attacking) its attackers that have one
export const blockTaxOf = (g, attacking) => g.battlefield.reduce((s, y) => s + (y.p.blockTax && (!y.p.blockTax.whileAttacking || attacking?.includes(y)) ? y.p.blockTax.n : 0), 0);

// what attacking this defender with these attackers is worth to the attacking player (ctx: its life, and the value of
// its attackers' triggers), with the blocks it expects
function attackValue(ctx, d, group) {
  const { extra } = ctx;
  if (!group.length) return { v: 0, plan: new Map() };
  if ((d.tax ?? 0) * group.length > (ctx.manaFor ? ctx.manaFor(d) : ctx.mana ?? Infinity)) return { v: -Infinity, plan: new Map(group.map(a => [a, []])) };
  const plan = blockPlan(d.dv, group, d.blockers);
  const tot = total();
  let v = 0;
  for (const a of group) {
    const bs = plan.get(a), r = fight(a, bs);
    addHit(tot, hit(a, r.toPlayer));
    if (r.deadA) v -= a.worth;
    v += bs.reduce((s, b, i) => s + (r.deadB[i] ? b.worth : 0), 0);
    v += pointWorth(ctx.life) * r.gainA + extra(a).attack + (r.toPlayer > 0 && !a.at ? extra(a).hit : 0);
    if (!a.vigilance) v -= COMBAT.attackCost;
  }
  v += isLethal(d.dv, tot) ? COMBAT.eliminate : d.weight * harm(d.dv, tot);
  return { v, plan };
}

// which creatures attack and whom: [{ d, group, plan }] (no attack: [])
export function planAttack(g, xs) {
  const ds = defenders(g);
  if (!ds.length || !xs.length) return [];
  const stats = xs.map(x => combatant(g, x, xs));
  for (const d of ds) d.dv.blockTax = blockTaxOf(g, xs);
  // the value of its own "whenever ~ attacks" and "deals combat damage to a player" triggers (once per combat), and of
  // its equipment's "whenever equipped creature attacks"
  const extras = new Map();
  const extra = a => {
    const x = a.x;
    if (!extras.has(x)) {
      const of = when => Math.max(0, g.pilot.effectsValue(g, x.p.effects.filter(e => e.when === when), { src: x }));
      const gear = g.battlefield.filter(y => y.equippedTo === x).reduce((s, y) => s + Math.max(0, g.pilot.effectsValue(g, y.p.effects.filter(e => e.when === 'equippedAttack'), { src: y, subject: x })), 0);
      const gearHit = g.battlefield.filter(y => y.equippedTo === x).reduce((s, y) => s + Math.max(0, g.pilot.effectsValue(g, y.p.effects.filter(e => ['attachedCombatDamage', 'attachedAnyCombatDamage'].includes(e.when)), { src: y, subject: x })), 0);
      extras.set(x, { attack: Math.min(20, of('attack') + gear), hit: Math.min(20, of('combatDamage') + gearHit) });
    }
    return extras.get(x);
  };
  const ctx = { life: g.life, extra, mana: g.pool.length };
  const out = assignAttackers(ds, stats, ctx);
  // goaded creatures (rule 701.38b): each attacks, and at a player other than the one that goaded it if it can
  for (const s of stats.filter(s => s.x.goaded)) {
    const allowed = ds.filter(d => d.o !== s.x.goaded);
    const targets = allowed.length ? allowed : ds;
    const from = out.find(o => o.group.some(b => (b.base ?? b) === s));
    if (from && targets.includes(from.d) && !from.group.find(b => (b.base ?? b) === s).at) continue;
    if (from) { from.group = from.group.filter(b => (b.base ?? b) !== s); Object.assign(from, attackValue(ctx, from.d, from.group)); }
    let best = null;
    for (const d of targets) {
      const to = out.find(o => o.d === d), group = [...(to?.group ?? []), s], r = attackValue(ctx, d, group);
      if (!best || r.v - (to?.v ?? 0) > best.gain) best = { d, to, group, r, gain: r.v - (to?.v ?? 0) };
    }
    if (best.to) Object.assign(best.to, { group: best.group }, best.r); else out.push({ d: best.d, group: best.group, ...best.r });
  }
  return out.filter(o => o.group.length);
}

// the best group of these attackers against one defender: start with all of them and leave out the attacker whose
// attack loses the most (one that dies, or one that is blocked), as long as that makes the attack better
export function bestGroup(d, pool, ctx) {
  // an attack tax: at most as many attackers as the mana pays for (the ones that hit hardest)
  const cap = d.tax ? Math.floor((ctx.manaFor ? ctx.manaFor(d) : ctx.mana ?? 0) / d.tax) : pool.length;
  let group = [...pool].sort((p, q) => q.power - p.power).slice(0, cap), best = attackValue(ctx, d, group);
  for (let guard = 0; guard < pool.length && group.length; guard++) {
    const doomed = group.filter(a => fight(a, best.plan.get(a)).deadA);
    let next = null;
    for (const a of doomed.length ? doomed : group.filter(a => best.plan.get(a).length)) {
      const rest = group.filter(b => b !== a), r = attackValue(ctx, d, rest);
      if (r.v > best.v && (!next || r.v > next.r.v)) next = { rest, r };
    }
    if (!next) break;
    group = next.rest; best = next.r;
  }
  return { d, group, ...best };
}

// the attackers over the defending players (ds: { dv, blockers, weight, walkers }; stats: the attackers): the best
// attack at one player first, what stays home tries the next player. Then each attacker, and each one that stays
// home, moves to another target when that is worth more: another player (a flyer at a player without flyers or reach,
// while the rest hits the player it can beat) or a planeswalker (a.at; the attacker is a copy with its target).
export function assignAttackers(ds, stats, ctx) {
  const out = [];
  let pool = stats;
  // attack taxes: the mana for one player's tax is what the attacks at the other players leave
  const total = ctx.mana ?? Infinity;
  ctx = { ...ctx, manaFor: d => total - out.filter(o => o.d !== d).reduce((s, o) => s + (o.d.tax ?? 0) * o.group.length, 0) };
  for (let guard = 0; guard < ds.length && pool.length; guard++) {
    const left = ds.filter(d => !out.some(o => o.d === d));
    const tries = left.map(d => bestGroup(d, pool, ctx)).filter(t => t.group.length && t.v > 0).sort((p, q) => q.v - p.v);
    if (!tries.length) break;
    out.push(tries[0]);
    pool = pool.filter(a => !tries[0].group.includes(a));
  }
  const targets = ds.flatMap(d => [{ d, at: null }, ...(d.walkers ?? []).map(at => ({ d, at }))]);
  const as = (a, at) => { const base = a.base ?? a; return at ? { ...base, at, base } : base; };
  const valueOf = d => out.find(o => o.d === d)?.v ?? 0;
  const groupOf = d => out.find(o => o.d === d)?.group ?? [];
  const set = (d, group, r) => {
    const o = out.find(o => o.d === d);
    if (o) Object.assign(o, { group }, r); else out.push({ d, group, ...r });
  };
  for (const base of stats) {
    const from = out.find(o => o.group.some(b => (b.base ?? b) === base));
    const a = from ? from.group.find(b => (b.base ?? b) === base) : base;
    let move = null;
    for (const t of targets) {
      if (from && t.d === from.d && (t.at ?? null) === (a.at ?? null)) continue;
      const moved = as(a, t.at);
      if (from && t.d === from.d) {
        const group = from.group.map(b => b === a ? moved : b), r = attackValue(ctx, t.d, group);
        const gain = r.v - from.v;
        if (gain > 0.5 && (!move || gain > move.gain)) move = { gain, apply: () => set(t.d, group, r) };
        continue;
      }
      const rest = from ? from.group.filter(b => b !== a) : null;
      const fromRest = from ? attackValue(ctx, from.d, rest) : null;
      const group = [...groupOf(t.d), moved], joined = attackValue(ctx, t.d, group);
      const gain = (from ? fromRest.v - from.v : 0) + joined.v - valueOf(t.d);
      if (gain > 0.5 && (!move || gain > move.gain)) move = { gain, apply: () => { if (from) set(from.d, rest, fromRest); set(t.d, group, joined); } };
    }
    if (move) move.apply();
  }
  return out.filter(o => o.group.length);
}
