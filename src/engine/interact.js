// Removal and board wipes at a table of real players (src/engine/table.js; milestone 2 of the full game). A card's
// `interact` list (src/profile/interaction.js) says what it does; here a player decides whether it is worth it and does it.
//
// Worth it, as agreed for the pilot: removal only on a real threat (not as soon as the mana is there), the commander only
// when necessary (it has dealt a lot of commander damage to this player, or this player's life is low), and a board
// wipe only when the other players lose clearly more than this player does.
import { OPPOSITION } from './opposition.js';
import { matchesFilter, isBasicLand } from '../profile/filter.js';
import { runEffects } from './effects.js';
import { countOf } from '../profile/amounts.js';

const isCreature = p => p.types.includes('Creature');
// (x.shield: protection until the end of the turn or until its owner's next turn, from a response on the stack:
// { hexproof, indestructible, phased }; a phased-out permanent is treated as though it doesn't exist)
// a permanent's keywords: printed, and from equipment, auras, anthems and this turn's pumps (Game.keywordsOf)
const keywords = x => x.ctl?.keywordsOf ? x.ctl.keywordsOf(x) : x.p.keywords;
// (colors: the source's colors - protection from a color: not targeted by it, rule 702.16b)
// (protection from everything or from each of your opponents: no opponent's spell or ability targets it or damages it)
const ALL_ROUND = ['protection:everything', 'protection:opponents'];
const byColor = (k, colors) => /^protection:[WUBRG]+$/.test(k) ? colors.some(c => k.includes(c)) : k === 'protection:multicolored' && colors.length > 1;
export const targetable = (x, colors = []) => !keywords(x).some(k => ['hexproof', 'shroud', ...ALL_ROUND].includes(k) || byColor(k, colors))
  && !x.shield?.hexproof && !x.shield?.phased;
const COLOR_KEYS = ['W', 'U', 'B', 'R', 'G'];
const colorsOf = p => p.keywords?.includes('devoid') ? [] : COLOR_KEYS.filter(c => p.cost?.[c] > 0);   // (devoid: colorless)
// damage from a color the permanent has protection from is prevented (rule 702.16e)
const protectedFrom = (x, colors = []) => keywords(x).some(k => ALL_ROUND.includes(k) || byColor(k, colors));
export const indestructible = x => keywords(x).includes('indestructible') || !!x.shield?.indestructible;
const WIPE_MARGIN = 1.5;                  // a wipe: the others lose at least this many times what this player loses ...
const WIPE_MIN = OPPOSITION.wipe.boardThreat;   // ... and at least this much

// does permanent x (of player o) match the filter of an interaction
// (subtypes: any of them, next to the types - "creature or vehicle"; power and toughness as they are now)
export function matches(i, o, x) {
  const f = i.filter;
  const sub = (f.subtypes ?? []).some(s => x.p.subtypes?.includes(s));
  if (x.land && !sub && !f.types.includes('land') && !(f.types.includes('permanent') && !f.nonland)) return false;
  if (f.nonland && x.p.land) return false;
  if (f.nonbasic && isBasicLand(x.p)) return false;
  if (f.nontoken && x.token) return false;
  if (f.nonlegendary && x.p.legendary) return false;
  if (f.nonTypes?.some(t => x.p.types.some(y => y.toLowerCase() === t))) return false;
  if (f.nonSubtypes?.some(s => x.p.subtypes?.includes(s))) return false;       // ("non-Zombie")
  if (f.colors && !matchesFilter({ colors: f.colors }, x.p)) return false;
  if (f.nonColors && matchesFilter({ colors: f.nonColors }, x.p)) return false;
  if (f.tapped && !x.tapped) return false;
  if (f.damaged && !(x.marked > 0)) return false;       // (damage marked on it this turn, from combat)
  if (f.maxMv !== undefined && x.p.mv > f.maxMv) return false;
  if (f.minMv !== undefined && x.p.mv < f.minMv) return false;
  if (f.maxPower !== undefined && !(o.powerOf(x) <= f.maxPower)) return false;
  if (f.minPower !== undefined && !(o.powerOf(x) >= f.minPower)) return false;
  if (f.maxToughness !== undefined && !(o.toughnessOf(x) <= f.maxToughness)) return false;
  if (f.minToughness !== undefined && !(o.toughnessOf(x) >= f.minToughness)) return false;
  if (f.keyword && !keywords(x).includes(f.keyword)) return false;
  if (f.noKeyword && keywords(x).includes(f.noKeyword)) return false;
  // "attacking / blocking creature": in combat now (Table.combat, set by Game.tableCombat from the declared attackers to
  // the end of combat damage; outside combat nothing matches)
  if (f.combat) {
    const c = o.table?.combat;
    if (!c || !((f.combat !== 'blocking' && c.attacking.has(x)) || (f.combat !== 'attacking' && c.blocking.has(x)))) return false;
  }
  return sub || f.types.includes('permanent') || f.types.some(t => matchesFilter({ type: t }, x.p));
}
// Tapping down (kind tap): a tapped creature can't block, so a tap is worth something in the tapping player's own turn
// before combat, with attackers of its own - part of what the creature threatens (it is still there next turn), more
// when it stays tapped through its controller's next untap step (stun counters, frozen: it can't attack or block then
// either). Only untapped creatures are tapped. In any other moment a tap is worth nothing (the creature untaps anyway).
// "Target creature can't block this turn" (kind noBlock) is worth what a plain tap is: it only stops a blocker, and
// only one that could block (untapped, not "can't block" already). Both count before blockers are declared in the
// player's own turn: in the main phase with attackers to come, or in the attack (an attack trigger) with attackers.
const TAP = { blocker: 0.5, longer: 0.8 };
const holdsBack = i => i.kind === 'tap' || i.kind === 'noBlock';
const tapFactor = i => (i.stun || i.frozen ? TAP.longer : TAP.blocker);
const tapNow = g => g.table?.active === g && g.inMain && !g.combatDone
  && (g.attackedTurn === g.turn && g.attackingSet?.size ? [...g.attackingSet].some(x => g.battlefield.includes(x) && g.powerOf(x) > 0) : g.attackers().some(x => g.powerOf(x) > 0));
const tappable = (i, o, x) => isCreature(x.p) && !x.tapped && !x.shield?.phased && (i.kind !== 'noBlock' || !o.keywordsOf(x).includes("can't block"));
// what tapping all of player o's creatures that match is worth (it doesn't target: hexproof doesn't stop it)
const tapTotal = (g, i, o) => o.battlefield.filter(x => matches(i, o, x) && tappable(i, o, x)).reduce((s, x) => s + removalThreat(o, x) * tapFactor(i), 0);
const tapText = i => (i.stun ? `, ${i.stun} stun counter${i.stun > 1 ? 's' : ''}` : '') + (i.frozen ? ", doesn't untap next untap step" : '');
const tapVerb = i => (i.kind === 'noBlock' ? "can't block this turn:" : 'taps');
function tapDown(o, x, i) {
  // "can't block this turn": a keyword of this turn, as a pump's (src/engine/table.js removes it at the end of the turn)
  if (i.kind === 'noBlock') { x.pump = { turn: o.turn, ...x.pump, keywords: [...new Set([...(x.pump?.keywords ?? []), "can't block"])] }; return; }
  x.tapped = true;
  if (i.stun) o.addCounters(x, 'stun', i.stun);
  if (i.frozen) x.frozen = true;
}
// is x gone after the interaction (damage and -N/-N only kill what they are enough for; destroy doesn't kill indestructible)
function kills(i, o, x, g) {
  if (holdsBack(i)) return tappable(i, o, x);       // (not gone: tapped, or it can't block)
  if (shieldSaves(i, x)) return false;
  if (i.kind === 'damage') return !indestructible(x) && !protectedFrom(x, i.colors) && !keywords(x).includes('no damage to') && o.toughnessOf(x) - (x.marked ?? 0) + (x.prevent ?? 0) <= g.modDamage(i.n, { colors: i.colors, target: o });
  if (i.kind === 'minus') return o.toughnessOf(x) <= i.n;
  if (i.kind === 'destroy') return !indestructible(x);
  if (i.kind === 'fight') { const ours = Math.max(0, ...g.creatures().map(y => g.powerOf(y))); return !indestructible(x) && o.toughnessOf(x) <= ours; }
  return true;   // exile, bounce
}
// damage that doesn't kill stays marked until the end of the turn (prevention shields soak it first)
function markDamage(g, i, o, x) {
  if (protectedFrom(x, i.colors) || keywords(x).includes('no damage to')) return;
  const n = g.modDamage(i.n, { colors: i.colors, target: o });
  const soaked = Math.min(x.prevent ?? 0, n);
  if (soaked) x.prevent -= soaked;
  if (n - soaked > 0) x.marked = (x.marked ?? 0) + n - soaked;
}
// regeneration replaces being destroyed (destroy, lethal damage), unless the removal says it can't be regenerated
// (an Aura with umbra armor on it saves it the same way, "can't be regenerated" or not: Game.regenerate)
// a shield counter (rule 122.1c): damage or destruction removes one instead (a -N/-N, exile or bounce goes through)
const shieldSaves = (i, x) => ['destroy', 'damage', 'fight'].includes(i.kind) && (x.counters?.shield ?? 0) > 0;
function useShield(o, x, via) {
  x.counters = { ...x.counters, shield: x.counters.shield - 1 };
  o.log(`${via}: a shield counter is removed from ${x.p.name} instead`);
}
const regenerates = (i, x) => ['destroy', 'damage', 'fight'].includes(i.kind) && (((x.regen ?? 0) > 0 && !i.noRegen) || !!x.ctl?.umbraOf?.(x));
// how much a permanent of player o threatens the others (not what it is worth to o: a mana elf is worth a lot to its owner
// on turn 2, but threatens nobody): a creature by its power (flying and being a commander count extra), an engine that
// isn't a creature by its value to its owner; mana sources and lands don't count
const SPOT_MIN = 20;          // spot removal only on a threat at least this big: a 5-power creature, a flying 4, an engine
export function removalThreat(o, x) {
  if (x.land || x.p.mana || x.p.roles?.includes('ramp')) return 0;
  if (isCreature(x.p)) {
    const kw = x.p.keywords;
    return 4 * Math.max(0, o.powerOf(x)) + (kw.includes('flying') || kw.includes('trample') ? 3 : 0) + (x.p.commander ? 10 : 0)
      + Math.min(10, Math.max(0, o.pilot.permanentValue(o, x.p)) / 4);
  }
  return Math.min(35, Math.max(0, o.pilot.permanentValue(o, x.p)));
}
// the commander of player o only when necessary for player g
function commanderOk(g, o, x) {
  if (!x.p.commander) return true;
  const R = OPPOSITION.removal;
  const fromIt = o.cmdDamage[g.table.others(o).indexOf(g)] ?? 0;
  return fromIt >= R.commanderDamage || g.life <= R.commanderWhenLifeAtMost;
}

// an amount that isn't a number (src/profile/interaction.js): 'X' is the X paid for the spell (ctx.x; 0 when there is
// none), a count is worked out for player g now (ctx.src: the permanent or spell with the removal) - fixed when the
// removal is valued and planned, as the X and the count are when it is cast or triggers
// (a filter's mana value 'X' - "with mana value X or less" - is the X paid too)
const usesXFilter = f => f.maxMv === 'X' || f.minMv === 'X' || f.maxPower === 'X';
// a filter's mana value that is a count ("with mana value equal to the number of charge counters on ~"): worked out now
const usesCountFilter = f => typeof f.maxMv === 'object' || typeof f.minMv === 'object';
const withAmount = (g, i, ctx = {}) => {
  let f = i.filter;
  if (f && usesCountFilter(f)) {
    const n = k => (typeof f[k] === 'object' ? { [k]: countOf(g, f[k], { src: ctx.src, sacrificed: ctx.sacrificed }) } : {});
    f = { ...f, ...n('maxMv'), ...n('minMv') };
    i = { ...i, filter: f };
  }
  if (f && usesXFilter(f)) i = { ...i, filter: { ...f, ...(f.maxMv === 'X' ? { maxMv: ctx.x ?? 0 } : {}), ...(f.minMv === 'X' ? { minMv: ctx.x ?? 0 } : {}), ...(f.maxPower === 'X' ? { maxPower: ctx.x ?? 0 } : {}) } };
  return i.n === undefined || typeof i.n === 'number' ? i : { ...i, n: i.n === 'X' ? ctx.x ?? 0 : countOf(g, i.n, { src: ctx.src, sacrificed: ctx.sacrificed }) };
};
// the X worth paying for a spell with an X in its mana cost and "mana value X (or less)" removal: the smallest X (up to
// maxX) that takes the most, or null when no X is worth it
export function bestMvX(g, p, maxX, src) {
  if (!g.table || !p.interact?.some(i => i.filter && usesXFilter(i.filter))) return null;
  let best = null;
  for (let x = 1; x <= maxX; x++) {
    const v = interactValue(g, p, p.interact[0].when, null, { x, src });
    if (v > 0 && (!best || v > best.v)) best = { x, v };
  }
  return best?.x ?? null;
}

// the best target of a spot interaction: { o, x, value } or null (only: the permanents it may choose from, e.g. attackers)
function bestTarget(g, i, only = null, taken = []) {
  let best = null;
  for (const o of g.table.others(g)) {
    if (!g.table.alive(o) || (i.filter?.defending && o !== i.defender)) continue;    // ("defending player controls")
    for (const x of o.battlefield) {
      if ((only && !only.includes(x)) || taken.includes(x) || !targetable(x, i.colors) || !matches(i, o, x) || !kills(i, o, x, g) || !commanderOk(g, o, x)) continue;
      // (ward: the removal costs extra or is countered - a target with ward is chosen only when it is clearly the best; the same
      // for a target that taxes the spells aimed at it, "spells your opponents cast that target ~ cost {2} more")
      const value = removalThreat(o, x) * (i.kind === 'bounce' ? (x.token ? 1 : 0.4) : i.kind === 'tuck' && i.to === 'top' ? (x.token ? 1 : 0.6) : holdsBack(i) ? tapFactor(i) : 1) * (x.p.keywords.includes('ward') || x.p.effects?.some(e => e.do === 'targetTax') ? 0.6 : 1) - giftCost(i);
      if (!best || value > best.value) best = { o, x, value };
    }
  }
  return best;
}
// "Any target" (rule 115.4): a creature or a player, chosen when the damage is dealt (orPlayer on a spell's damage, orCreature
// on a permanent's damage to a player, src/profile). Damage that kills a player goes to that player; otherwise the
// creature it kills that is worth more than the damage to a player (FACE, what the pilot gives it: src/engine/pilot.js
// case 'drain') and at least min; otherwise the player with the least life. Alone (a goldfish game) it always goes to a
// player. → { o, x, value } (a creature), { player: i } (that opponent: g.oppLife) or null (only: creatures only)
const FACE = n => Math.min(10, 0.6 * n);
export function anyTarget(g, n, colors = [], { only = null, min = 0 } = {}) {
  const i = only ? -1 : g.drainTarget();
  if (!g.table) return i >= 0 ? { player: i } : null;
  if (i >= 0 && g.oppLife[i] <= g.modDamage(n, { colors, target: g.table.others(g)[i], toPlayer: true })) return { player: i };
  valuing++;          // (valuing a creature values its permanents' abilities: only the outer level counts, interactValue)
  let b;
  try { b = bestTarget(g, { kind: 'damage', scope: 'one', filter: { types: ['creature'] }, n, colors }, only); } finally { valuing--; }
  if (b && b.value > FACE(n) && b.value >= min) return b;
  return i >= 0 ? { player: i } : null;
}
// what the creature side of a permanent's "any target" damage is worth to the pilot now (0: it goes to a player)
export function anyTargetValue(g, n, colors = []) {
  if (!g.table || valuing) return 0;
  const t = anyTarget(g, n, colors);
  return t?.x ? t.value : 0;
}
// a spell's "any target" damage alone (a goldfish game, no creature to choose): damage to an opponent, as drain effects
// (not for a modal spell's mode: the modes are chosen at a table)
export const faceEffects = p => (p.interact ?? []).filter(i => i.when === 'resolve' && i.orPlayer && !i.choose).map(i => ({ when: 'resolve', do: 'drain', damage: true, who: 'one', n: i.n }));
// what a spell's "any target" damage is worth now: the creature it would take, or a kill (a player it finishes)
const KILL = 100;
function anyValue(g, i, only) {
  const t = anyTarget(g, i.n, i.colors, { only, min: i.now ? 0 : SPOT_MIN });
  return !t ? 0 : t.x ? t.value : g.oppLife[t.player] <= g.modDamage(i.n, { colors: i.colors, target: g.table.others(g)[t.player], toPlayer: true }) ? KILL : i.now ? FACE(i.n) : 0;
}

// can a spot removal of player g (an activated ability of permanent src) take creature x now, and is x worth something
// (a combat trick's removal, src/engine/stack.js: x is chosen for what it changes in the fight)
export function removalTakes(g, i, x, src) {
  if (i.scope !== 'one' || holdsBack(i) || ['counter', 'protect', 'graveyard'].includes(i.kind)) return false;
  const b = bestTarget(g, { ...withAmount(g, i, { src }), colors: colorsOf(src.p) }, [x]);
  return !!b && b.value > 0;
}
// the targets of a spot interaction, best first: up to i.count (one when not said), each a real threat (SPOT_MIN); a
// trigger's removal (i.now: it happens now or never, no card or mana is spent on it) takes any target worth something
function targetsOf(g, i, only = null) {
  const list = [];
  for (let k = 0; k < (i.count ?? 1); k++) {
    const b = bestTarget(g, i, only, list.map(e => e.x));
    if (!b || (i.now ? b.value <= 0 : b.value < SPOT_MIN * (holdsBack(i) ? tapFactor(i) : 1))) break;
    list.push(b);
  }
  return list;
}
// the cheapest creature (or permanent) a player gives up to an edict
const edictChoice = (o, i) => o.battlefield.filter(x => matches(i, o, x)).map(x => ({ x, value: removalThreat(o, x) })).sort((a, b) => a.value - b.value)[0] ?? null;
// the players a one-player edict may hit: any other player, or only the defending player (filter.defending, i.defender)
const edictPlayers = (i, others) => (i.filter?.defending ? others.filter(o => o === i.defender) : others);
// a wipe or tap-all aimed at one player ("each creature defending player controls", filter.defending): only i.defender's
const aimedAt = (i, o) => !i.filter?.defending || o === i.defender;

// Graveyard hate (kind graveyard): cards leave a graveyard (to exile, or the bottom of the library), so their owner can't
// reuse them. Worth little, and only as much as the owner's deck reuses its graveyard: a card there is worth (a creature
// card 2 + its mana value, another card 1 + half of it) times how much the deck reuses it (0.1 with no card that brings
// cards back or casts them from the graveyard, 1 with eight or more). Never our own graveyard; "all graveyards" counts
// ours against us.
const GRAVE_ALT = ['graveyardCast', 'flashback', 'unearth', 'dredge', 'escape', 'retrace', 'jumpstart', 'embalm', 'eternalize', 'disturb', 'aftermath', 'encore', 'scavenge'];
const GRAVE_DO = ['reanimate', 'reanimateCopy', 'regrow', 'castFromGraveyard', 'graveyardPermission', 'returnWithCounter'];
const reusesGraveyard = q => GRAVE_ALT.some(k => q.alt?.[k]) || q.effects.some(e => GRAVE_DO.includes(e.do) || e.fromGraveyard || e.when === 'inGraveyard');
const reuseCache = new WeakMap();
function reuseOf(o) {
  const deck = o.pilot.deck;
  if (!reuseCache.has(deck)) reuseCache.set(deck, Math.min(1, 0.1 + deck.filter(reusesGraveyard).reduce((s, q) => s + (q.qty ?? 1), 0) / 8));
  return reuseCache.get(deck);
}
const graveCardMatches = (i, c) => !i.cards || ((!i.cards.types || i.cards.types.some(t => c.p.types.some(y => y.toLowerCase() === t)))
  && !(i.cards.nonTypes ?? []).some(t => c.p.types.some(y => y.toLowerCase() === t)));
// the cards of player o's graveyard it would take, with what each is worth: [{ o, c, v }]
const graveCards = (i, o) => o.gy.filter(c => graveCardMatches(i, c)).map(c => ({ o, c, v: reuseOf(o) * (isCreature(c.p) ? 2 + c.p.mv : 1 + c.p.mv / 2) }));
const graveSum = list => list.reduce((s, e) => s + e.v, 0);
// what it takes, chosen now: the best cards (scope card: up to count, from one graveyard when single), or whole graveyards
function graveChoice(g, i) {
  const others = g.table.others(g).filter(o => g.table.alive(o));
  if (i.scope === 'card') {
    const best = list => list.sort((a, b) => b.v - a.v).slice(0, i.count ?? 1);
    const pools = i.single ? others.map(o => best(graveCards(i, o))) : [best(others.flatMap(o => graveCards(i, o)))];
    return pools.sort((a, b) => graveSum(b) - graveSum(a))[0] ?? [];
  }
  if (i.scope === 'player') return others.map(o => graveCards(i, o)).sort((a, b) => graveSum(b) - graveSum(a))[0] ?? [];
  return [...others, ...(i.scope === 'all' ? [g] : [])].flatMap(o => graveCards(i, o));
}
const graveValue = (g, i) => {
  const list = graveChoice(g, i);
  const v = graveSum(list.filter(e => e.o !== g)) - graveSum(list.filter(e => e.o === g));
  return v >= 1 ? v : 0;
};
function graveTake(g, i, list, via, moved = null) {
  let n = 0;
  for (const { o, c } of list) {
    const k = o.gy.indexOf(c);
    if (k < 0) continue;          // (gone from there by now)
    o.gy.splice(k, 1);
    if (i.to === 'bottom') o.lib.push(c); else o.exile.push(c);
    moved?.push(c);
    n++;
  }
  g.log(`${via}: ${i.to === 'bottom' ? 'puts' : 'exiles'} ${n} card${n === 1 ? '' : 's'} from ${[...new Set(list.map(e => e.o === g ? 'your' : `${e.o.name}'s`))].join(', ') || 'no'} graveyard${i.to === 'bottom' ? ' on the bottom of the library' : ''}`);
}

// what one interaction is worth to player g right now (0: not worth it)
function valueOf(g, i, only = null) {
  if (i.kind === 'counter' || i.kind === 'protect') return 0;     // a counterspell answers a spell, protection is a response (src/engine/stack.js)
  if (only && i.scope !== 'one') return 0;
  if (i.kind === 'graveyard') return graveValue(g, i);
  if (holdsBack(i) && (only || !tapNow(g))) return 0;      // (tapping an attacker doesn't take it out of combat)
  if (i.orPlayer) return anyValue(g, i, only);
  if (i.scope === 'one') return targetsOf(g, i, only).reduce((s, b) => s + b.value, 0);
  const others = g.table.others(g).filter(o => g.table.alive(o) && aimedAt(i, o));
  if (holdsBack(i)) {        // every creature of the other players (theirs) or of one of them (player): no cost to us
    const each = others.map(o => tapTotal(g, i, o));
    const v = i.scope === 'player' ? Math.max(0, ...each) : each.reduce((s, v) => s + v, 0);
    if (i.now && i.filter?.defending) return v;          // (a trigger's tap-all of the defending player's creatures)
    return v >= SPOT_MIN * tapFactor(i) ? v : 0;
  }
  // (an edict aimed at one player, filter.defending: only that player, i.defender; a trigger's edict, i.now, happens now
  // or never and isn't a choice: it is done whenever another player has something to sacrifice, even a mana creature
  // worth 0 here)
  if (i.scope.startsWith('edict')) {
    const players = i.scope === 'edict' ? edictPlayers(i, others) : others;
    const lose = players.map(o => edictChoice(o, i)?.value ?? 0);
    const theirs = i.scope === 'edict' ? Math.max(0, ...lose) : lose.reduce((s, v) => s + v, 0);
    const mine = i.scope === 'edict-all' ? edictChoice(g, i)?.value ?? 0 : 0;
    if (i.now) return players.some(o => edictChoice(o, i)) ? Math.max(theirs - mine, 0.1) : 0;
    return theirs - mine >= SPOT_MIN * 0.6 ? theirs - mine : 0;
  }
  const lost = o => o.battlefield.filter(x => matches(i, o, x) && kills(i, o, x, g)).reduce((s, x) => s + removalThreat(o, x), 0);
  const theirs = others.reduce((s, o) => s + lost(o), 0);
  const mine = i.scope === 'all' ? lost(g) : 0;
  // (a trigger's wipe of the defending player's creatures, i.now: it happens now or never, whatever it kills)
  if (i.now && i.filter?.defending) return theirs > 0 ? theirs : 0;
  return theirs >= WIPE_MIN && theirs >= WIPE_MARGIN * mine ? theirs - mine : 0;
}

// what a card's interactions (cast now, or entering now) are worth to player g: the best `choose` of them for a modal card
// (valuing a target values its permanents, whose own removal abilities would value targets again: only the outer level counts)
let valuing = 0;
// (ctx: { x, src } for an amount X or a count, withAmount)
export function interactValue(g, p, when, only = null, ctx = {}) {
  if (!g.table || !p.interact || valuing) return 0;
  valuing++;
  try {
    const vals = p.interact.filter(i => i.when === when).map(i => valueOf(g, withAmount(g, i, ctx), only)).sort((a, b) => b - a);
    const n = p.interact[0]?.choose ?? vals.length;
    return vals.slice(0, n).reduce((s, v) => s + v, 0);
  } finally { valuing--; }
}

// what removal gives its victim (i.gift, src/profile/auto.js giftOf): effects for player o, the controller of the removed
// permanent x (its power or toughness as it last was) or of the countered spell (x null)
export function giveGift(o, i, x, via) {
  if (!i?.gift || !o.table?.alive(o)) return;
  o.log(`${via}: ${o.name} gets ${i.gift.map(e => e.do).join(', ')}`);
  runEffects(o, i.gift, { via, subject: x ?? undefined });
}
// what a gift is worth to the player who gets it, against the removal's value (a 3/3 token for a 5/5 is still a trade)
const giftCost = i => (i.gift ?? []).reduce((s, e) => s + (e.do === 'createToken' && e.token.types.includes('Creature') ? 4 * (Number(e.token.power) || 0) * (Number(e.n) || 1)
  : e.do === 'fetchBasic' ? 4 : e.do === 'draw' ? 4 * (Number(e.n) || 1) : e.do === 'treasure' ? 2 * (Number(e.n) || 1) : e.do === 'gainLife' ? 2 : 0), 0);

// where a removed permanent goes; a tuck to the bottom: on top first, then moved under the library (as effects.js does)
function leaveBy(o, x, kind, to) {
  o.leave(x, kind === 'exile' ? 'exile' : kind === 'bounce' ? 'hand' : kind === 'tuck' ? 'libraryTop' : 'graveyard');
  if (kind === 'tuck' && to === 'bottom' && !x.token && o.lib[0] === x.card) o.lib.push(o.lib.shift());
}
function remove(g, o, x, kind, via, to = null) {
  if (!o.battlefield.includes(x)) return;
  g.log(`${via}: ${kind === 'sacrifice' ? `${o === g ? 'you sacrifice' : `${o.name} sacrifices`}` : kind === 'bounce' ? 'returns' : kind === 'exile' ? 'exiles' : kind === 'tuck' ? 'tucks' : 'destroys'} ${x.p.name}${o === g || kind === 'sacrifice' ? '' : ` (${o.name})`}`);
  leaveBy(o, x, kind, to);
  if (o === g.table.you && o !== g) { o.rec.removed = (o.rec.removed ?? 0) + 1; }
}

// the plan of a card's interactions as it goes on the stack: the ones worth something (a modal card: the best `choose`),
// and for a spot removal its target, chosen now (rule 601.2c) - [{ i, b: { o, x } }]
// (a removal of the permanent the trigger is about, i.ref 'subject' - "destroy that creature" - takes ctx.subject, another
// player's permanent, without a choice: it is no target and the trigger is not optional)
export function planInteract(g, p, when, only = null, ctx = {}) {
  if (!g.table || !p.interact) return [];
  const ref = p.interact.find(i => i.when === when && i.ref === 'subject');
  if (ref) {
    const x = ctx.subject, o = x?.ctl;
    // (an amount of a count, "damage equal to its power": worked out now, withAmount)
    return o && o !== g && o.battlefield.includes(x) ? [{ i: withAmount(g, ref, ctx), b: { o, x } }] : [];
  }
  const list = p.interact.filter(i => i.when === when && i.kind !== 'protect').map(i => ({ ...withAmount(g, i, ctx), colors: colorsOf(p) })).map(i => ({ i, v: valueOf(g, i, only) })).filter(e => e.v > 0).sort((a, b) => b.v - a.v);
  const n = p.interact[0]?.choose ?? list.length;
  return list.slice(0, n).flatMap(({ i }) => i.kind === 'graveyard' ? [{ i, b: { cards: graveChoice(g, i) } }]
    : i.orPlayer ? anyPlan(g, i, only) : i.scope === 'one' ? targetsOf(g, i, only).map(b => ({ i, b })) : [{ i, b: null }]);
}
// "any target" chosen as it goes on the stack: the creature, or the player (b.player: that opponent, g.oppLife)
function anyPlan(g, i, only) {
  const t = anyTarget(g, i.n, i.colors, { only, min: i.now ? 0 : SPOT_MIN });
  return !t ? [] : [{ i, b: t.x ? { o: t.o, x: t.x } : { player: t.player } }];
}
// what a plan would take from player o (for a response: is it worth protecting against)
export function planHits(plan, o) {
  return plan.flatMap(({ i, b }) => holdsBack(i) || i.kind === 'graveyard' ? []          // (a tap takes nothing away: not worth a response; nor do cards in a graveyard)
    : i.scope === 'one' ? (b?.o === o ? [b.x] : [])
    : i.scope.startsWith('edict') ? [] : o.battlefield.filter(x => matches(i, o, x) && !x.shield?.phased));
}

// resolve a plan: a spot removal whose target is gone, phased out or has hexproof by now does nothing (it "fizzles")
// (moved: a list that collects what it destroyed, exiled, sacrificed or bounced, for "... this way" counts)
export function applyPlan(g, plan, via, moved = null) {
  if (plan.some(({ i, b }) => (i.scope === 'one' && b?.o && b.o !== g) || b?.player !== undefined)) g.crime();      // (a target of theirs)
  for (const { i, b } of plan) {
    if (i.kind === 'graveyard') { graveTake(g, i, b.cards, via, moved); continue; }
    if (b?.player !== undefined) { g.drain(i.n, b.player, via, { colors: i.colors ?? [] }); continue; }     // ("any target": a player)
    if (i.scope === 'one') {
      if (i.ref &&!b.o.battlefield.includes(b.x)) continue;          // (the creature it was about is gone already)
      if (!b.o.battlefield.includes(b.x) || (!i.ref && !targetable(b.x, i.colors))) { g.log(`${via}: ${b.x.p.name} is no longer a legal target`); continue; }
      // ("if you do, ~ assigns no combat damage this turn": it dealt this damage, so none in combat)
      if (i.noCombat && i.src && g.battlefield.includes(i.src)) { i.src.fog = true; g.log(`${via}: ${i.src.p.name} assigns no combat damage this turn`); }
      if (holdsBack(i)) { if (tappable(i, b.o, b.x)) { tapDown(b.o, b.x, i); g.log(`${via}: ${tapVerb(i)} ${b.x.p.name} (${b.o.name})${tapText(i)}`); } continue; }
      if (shieldSaves(i, b.x)) { useShield(b.o, b.x, via); continue; }
      if (!kills(i, b.o, b.x, g)) {
        // (damage to the creature a block trigger is about stays marked: the combat damage adds to it)
        if (i.kind === 'damage' && i.ref) markDamage(g, i, b.o, b.x);
        g.log(`${via}: ${b.x.p.name} survives`);
        continue;
      }
      if (regenerates(i, b.x)) { b.o.regenerate(b.x); continue; }
      remove(g, b.o, b.x, i.kind, via, i.to);
      moved?.push(b.x);
      giveGift(b.o, i, b.x, via);
      continue;
    }
    if (i.scope.startsWith('edict')) {
      const os = i.scope === 'edict' ? [edictPlayers(i, g.table.others(g).filter(o => g.table.alive(o))).map(o => ({ o, c: edictChoice(o, i) })).sort((a, b) => (b.c?.value ?? 0) - (a.c?.value ?? 0))[0]?.o].filter(Boolean)
        : [...g.table.others(g).filter(o => g.table.alive(o)), ...(i.scope === 'edict-all' ? [g] : [])];
      for (const o of os) { const c = edictChoice(o, i); if (c) { remove(g, o, c.x, 'sacrifice', via); moved?.push(c.x); } }      // (their choice)
      continue;
    }
    if (holdsBack(i)) {        // all of them (theirs), or all of the player who loses the most (player)
      const others = g.table.others(g).filter(o => g.table.alive(o) && aimedAt(i, o));
      const os = i.scope === 'player' ? others.sort((a, b) => tapTotal(g, i, b) - tapTotal(g, i, a)).slice(0, 1) : others;
      for (const o of os) for (const x of o.battlefield.filter(x => matches(i, o, x) && tappable(i, o, x))) tapDown(o, x, i);
      g.log(`${via}: ${tapVerb(i)} the creatures of ${os.map(o => o.name).join(', ')}${tapText(i)}`);
      continue;
    }
    const players = [...g.table.others(g).filter(o => g.table.alive(o) && aimedAt(i, o)), ...(i.scope === 'all' ? [g] : [])];
    let n2 = 0;
    for (const o of players) for (const x of o.battlefield.filter(x => matches(i, o, x) && !x.shield?.phased && shieldSaves(i, x))) useShield(o, x, via);
    for (const o of players) for (const x of o.battlefield.filter(x => matches(i, o, x) && !x.shield?.phased && kills(i, o, x, g))) { if (regenerates(i, x)) { o.regenerate(x); continue; } leaveBy(o, x, i.kind, i.to); moved?.push(x); n2++; if (o === g.table.you && o !== g) o.rec.removed = (o.rec.removed ?? 0) + 1; }
    g.log(`${via}: ${n2} permanents gone`);
    if (g.table.you !== g) g.table.you.rec.wipedTurn ??= g.table.you.turn;
  }
}
