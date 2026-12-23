// FROZEN (2026-12-20, docs/archive/code-audit-2026-12.md C1a): table play is not used by the app or tested. The code stays in
// place, unused and unmaintained; nothing in the tests plays it.
// The stack at a table of real players (milestone 3 of the full game).
//
// A spell, a removal trigger ("when ~ enters, destroy target creature") or a response goes on the stack. Then every
// player in turn order from the active player gets priority and may respond (rule 117): a response goes on top and
// priority starts again from the active player. When all players pass in a row, the top item resolves (last in, first
// out), and priority goes round again until the stack is empty (rule 608). A removal chooses its target when it goes on
// the stack and checks it again when it resolves: a target that is gone, has hexproof or phased out by then makes it
// do nothing (it "fizzles").
//
// Responses, each only when it is worth it (the same rules as removal, src/engine/interact.js):
//   - a counterspell on a spell that is a real threat (spellThreat), or on a counterspell aimed at one's own spell;
//   - protection (hexproof, indestructible, phasing out) when a removal or wipe on the stack would take a real threat
//     of one's own;
//   - sacrificing a creature that a removal or wipe would take anyway to a sacrifice outlet (its value is not lost).
// Triggered abilities (6): at a table every trigger waits until a player would next receive priority and then goes on the
// stack, all waiting ones at once in APNAP order (rules 603.3, 101.4), so players can respond to them; activated and
// loyalty abilities go on the stack too (mana abilities don't, rule 605), and "counter target activated or triggered
// ability" can counter one that is worth a lot to its controller or would take a real threat.
// Instant removal in combat and at the end of a turn goes on the stack too (and can be countered or answered), and before
// its own turn a player uses what is left of its open mana at instant speed (flash, instants, activated abilities).
// Mana: the active player pays from its pool, the others from what they left untapped in their own turn (openMana);
// a player holding an instant answer keeps its cost open (Game.reserve).
import { pay } from './mana.js';
import { abilities } from './game.js';
import { runEffects } from './effects.js';
import { interactValue, removalThreat, planInteract, planHits, applyPlan, targetable, giveGift, removalTakes } from './interact.js';
import { matchesFilter } from '../profile/filter.js';
import { matchesEvent } from '../profile/events.js';
import { countOf } from '../profile/amounts.js';
import { boosted, fightValue } from './combat.js';

const COUNTER_MIN = 20;       // a spell is countered only if it is at least this big a threat (as for spot removal)
const PROTECT_MIN = 15;       // a permanent is protected when what the removal would take from its player is this big
const TRICK_MIN = 6;          // a combat trick is cast when it changes the fight by at least this much (a card for a creature)
const MAX_ITEMS = 200;        // a safety net: past this many resolutions in one go, no more responses (and at ten times this, stop)
const isCreature = p => p.types.includes('Creature');
const isPermanentType = p => p.types.some(t => ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle', 'Land'].includes(t));
const instantSpeed = p => p.types.includes('Instant') || p.keywords.includes('flash');
const manaOf = (table, o) => (o === table.active ? o.pool : (o.openMana ??= []));

// how big a threat a spell on the stack is to the other players: a permanent as it would be on the battlefield (a
// creature by its power and keywords, the commander extra, an engine by its value), a removal or a wipe by what it
// takes away, anything else not (card draw and ramp aren't worth a counterspell here)
export function spellThreat(caster, card, plan = null) {
  const p = card.p;
  if (p.land) return 0;
  if (plan?.length) return plan.reduce((s, { i, b }) => s + (i.scope === 'one' && b?.x ? removalThreat(b.o, b.x) : 0), 0) || interactValue(caster, p, isPermanentType(p) ? 'etb' : 'resolve');
  if (!isPermanentType(p)) return 0;
  if (p.mana || p.roles?.includes('ramp')) return 0;
  if (isCreature(p)) {
    const kw = p.keywords;
    return 4 * Math.max(0, Number(p.power) || 0) + (kw.includes('flying') || kw.includes('trample') ? 3 : 0) + (p.commander ? 10 : 0)
      + Math.min(10, Math.max(0, caster.pilot.permanentValue(caster, p)) / 4);
  }
  return Math.min(35, Math.max(0, caster.pilot.permanentValue(caster, p)));
}

const counterFits = (i, p) => i.spells === 'ability' ? false : i.spells === 'any' || (i.spells === 'noncreature' ? !isCreature(p)
  : i.spells.split(' or ').some(t => t === 'legendary' ? p.legendary : matchesFilter({ type: t }, p)));
// (with the cost changes on the table: "spells your opponents cast cost {1} more")
// (and with the restrictions on casting: "your opponents can't cast spells during your turn")
const affordable = (table, o, c) => !o.castBanned(c.p, 'hand') && pay(o, manaOf(table, o), o.reducedCost(c.p, c.p.cost), { dry: true });

// how early a trigger should resolve among its player's own: 0 makes something (resolve first), 2 counts something or
// spends something (resolve last), 1 neither
const MAKES = ['createToken', 'createTokenCopy', 'addCounter', 'putCounters', 'proliferate', 'draw', 'treasure', 'fetchBasic', 'investigate', 'mill', 'addMana', 'untapLands', 'surveil'];
const COUNTS = e => (e.n && typeof e.n === 'object') || e.n === 'variable' || e.perCount || e.condition || (e.do === 'pump' && e.who === 'all')
  || ['sacrifice', 'reanimate', 'reanimateCopy', 'castFromGraveyard', 'drain', 'anthem'].includes(e.do);
export function triggerRank(item) {
  const effects = item.effects ?? [];
  if (!effects.length) return 1;
  const counts = effects.some(COUNTS), makes = effects.some(e => MAKES.includes(e.do));
  return counts && !makes ? 2 : makes && !counts ? 0 : 1;
}

export class Stack {
  constructor(table) { this.table = table; this.items = []; this.pending = []; this.settling = false; this.resolved = 0; this.seen = { spell: 0, trigger: 0, ability: 0 }; }

  // put an item on the stack; outside a resolution, play it out right away (the rest of the engine is synchronous)
  // item: { kind: 'spell'|'trigger'|'ability', g, card, p, plan, label, resolve(), onCounter() }
  push(item) {
    item.passed = new Set();
    this.items.push(item);
    this.seen[item.kind] = (this.seen[item.kind] ?? 0) + 1;
    if (!this.settling) this.settle();
  }

  // a triggered ability waits until a player would receive priority (rule 603.3): then all waiting triggers go on the
  // stack, the active player's first (so they resolve last: APNAP order, rule 101.4)
  trigger(g, effects, ctx, label) {
    this.pending.push({ kind: 'trigger', g, effects, ctx, label: `${label} trigger`, resolve: () => runEffects(g, effects, ctx) });
  }
  // (each player puts its own waiting triggers on the stack in the order it chooses, rule 603.3b: the ones that make
  // something - tokens, counters, cards, mana, lands - resolve first, the ones that count something resolve after them;
  // the last one placed resolves first)
  place() {
    if (!this.pending.length) return;
    const order = this.table.apnap();
    const waiting = this.pending.splice(0).sort((a, b) => order.indexOf(a.g) - order.indexOf(b.g) || triggerRank(b) - triggerRank(a));
    if (waiting.some((item, k) => k && item.g === waiting[k - 1].g && triggerRank(item) !== triggerRank(waiting[k - 1]))) this.seen.ordered = (this.seen.ordered ?? 0) + 1;
    for (const item of waiting) { item.passed = new Set(); this.items.push(item); this.seen.trigger++; }
  }
  // a point where a player would receive priority (before an action, after a step): waiting triggers go on the stack
  flush() { if (this.settling) return; this.table.stateBased(); if (this.pending.length) this.settle(); }

  settle() {
    this.settling = true;
    this.resolved = 0;
    try {
      this.place();
      while (this.items.length) {
        // (a safety net against loops the real game ends with choices: past MAX_ITEMS no more responses, only resolving)
        if (this.resolved < MAX_ITEMS && this.priority()) { this.place(); continue; }   // a response went on top: priority again
        const top = this.items.pop();
        this.resolved++;
        if (!top.countered) top.resolve();
        this.table.stateBased();                            // state-based actions before anyone gets priority (rule 704.3)
        this.place();                                       // triggers from that resolution go on the stack now
        if (this.resolved > 10 * MAX_ITEMS) { this.items.length = 0; this.pending.length = 0; }
      }
    } finally { this.settling = false; }
  }

  // every player in turn order from the active player may respond to the top item; true when one did
  priority() {
    const top = this.items.at(-1);
    for (const o of this.table.apnap()) {
      if (!this.table.alive(o) || top.passed.has(o)) continue;
      top.passed.add(o);                                    // (one response per player per item)
      if (respondTo(this.table, o, top)) return true;
    }
    return false;
  }
}

// cast a card from the hand as a response, with the mana for that moment
function castResponse(table, o, c, what) {
  o.hand.splice(o.hand.indexOf(c), 1);
  pay(o, manaOf(table, o), o.reducedCost(c.p, c.p.cost));
  o.noteCast(c.p);
  o.log(`${what}: ${c.p.name}`);
  o.rec.instantCasts = (o.rec.instantCasts ?? 0) + 1;
}

// a spell that can't be countered: by its own text, or by a permanent's "creature spells you control can't be countered"
function uncounterable(table, top) {
  return top.p.uncounterable || table.apnap().some(g => g.battlefield.some(x => {
    const u = x.p.uncounterableSpells;
    return u && (u.who === 'all' || g === top.g) && matchesFilter(u.filter, top.p);
  }));
}

// player o's response to the top item, if any is worth it: a counterspell, or protection
function respondTo(table, o, top) {
  if (top.countered) return false;           // (a countered spell waits to leave the stack: nothing to respond to)
  // a counterspell: on another player's spell that is a real threat, or on a counterspell aimed at o's own spell
  if (top.kind === 'spell' && top.g !== o && !uncounterable(table, top)) {
    const mine = top.counters?.g === o;
    if (mine || spellThreat(top.g, top.card, top.plan) >= COUNTER_MIN) {
      const c = o.hand.filter(h => h.p.interact?.some(i => i.kind === 'counter' && counterFits(i, top.p)) && affordable(table, o, h)).sort((a, b) => a.p.mv - b.p.mv)[0];
      if (c) {
        const i = c.p.interact.find(x => x.kind === 'counter');
        // "unless its controller pays {3}": only when the caster can't pay it
        if (!(i.unless && pay(top.g, manaOf(table, top.g), { generic: i.unless }, { dry: true }))) {
          castResponse(table, o, c, `counters ${top.p.name} with`);
          table.stack.push({ kind: 'spell', g: o, card: c, p: c.p, counters: top, label: c.p.name,
            resolve: () => {
              o.gy.push(c);
              if (!table.stack.items.includes(top) || top.countered) return;
              top.countered = true;
              top.g.log(`${top.p.name} is countered`);
              top.onCounter?.(i.to);
              giveGift(top.g, i, null, c.p.name);
              if (top.g === table.you) table.you.rec.countered = (table.you.rec.countered ?? 0) + 1;
            },
            onCounter: () => o.gy.push(c) });
          return true;
        }
      }
    }
  }
  // an ability on the stack (a trigger or an activated ability) of another player: countered by "counter target activated or
  // triggered ability" when it would take a real threat of o's (a removal trigger) or is worth a lot to its controller
  if ((top.kind === 'trigger' || top.kind === 'ability') && top.g !== o) {
    const worth = top.plan?.length ? planHits(top.plan, o).reduce((s, x) => s + removalThreat(o, x), 0) : top.effects ? top.g.pilot.effectsValue(top.g, top.effects, top.ctx ?? {}) : 0;
    if (worth >= COUNTER_MIN) {
      const c = o.hand.filter(h => h.p.interact?.some(i => i.kind === 'counter' && i.spells === 'ability') && affordable(table, o, h)).sort((a, b) => a.p.mv - b.p.mv)[0];
      if (c) {
        castResponse(table, o, c, `counters ${top.label} with`);
        table.stack.push({ kind: 'spell', g: o, card: c, p: c.p, counters: top, label: c.p.name,
          resolve: () => { o.gy.push(c); if (table.stack.items.includes(top) && !top.countered) { top.countered = true; top.g.log(`${top.label} is countered`); giveGift(top.g, c.p.interact.find(i => i.kind === 'counter'), null, c.p.name); } },
          onCounter: () => o.gy.push(c) });
        return true;
      }
    }
  }
  // protection: a removal or wipe on the stack would take o's permanents (worth at least PROTECT_MIN together)
  if (top.plan?.length && top.g !== o) {
    const hit = planHits(top.plan, o).filter(x => targetable(x) || top.plan.some(e => e.i.scope !== 'one'));
    const loss = hit.reduce((s, x) => s + removalThreat(o, x), 0);
    if (loss >= PROTECT_MIN) {
      const cands = o.hand.filter(h => instantSpeed(h.p) && h.p.interact?.some(i => i.kind === 'protect') && affordable(table, o, h))
        .map(h => ({ h, i: h.p.interact.find(i => i.kind === 'protect') }))
        // a spot protection covers one permanent: the biggest one hit; against a wipe only an "all" protection helps much
        .filter(({ i }) => i.scope === 'all' || top.plan.every(e => e.i.scope === 'one'))
        .sort((a, b) => (b.i.scope === 'all') - (a.i.scope === 'all') || a.h.p.mv - b.h.p.mv);
      if (cands.length) {
        const { h, i } = cands[0];
        const target = i.scope === 'one' ? hit.filter(x => !(i.bounce && (x.token || x.p.commander)) && matchesFilter({ type: i.filter.types[0] === 'permanent' ? 'permanent' : i.filter.types[0] }, x.p)).sort((a, b) => removalThreat(o, b) - removalThreat(o, a))[0] : null;
        if (i.scope === 'all' || target) {
          castResponse(table, o, h, `protects ${target ? target.p.name : 'its permanents'} with`);
          table.stack.push({ kind: 'spell', g: o, card: h, p: h.p, label: h.p.name,
            resolve: () => { protect(table, o, i, target); o.gy.push(h); },
            onCounter: () => o.gy.push(h) });
          return true;
        }
      }
    }
  }
  // regeneration in response: a creature that a destroy or damage removal would take gets a regeneration shield from
  // its own ability ("{B}: Regenerate ~"), unless the removal says it can't be regenerated
  if (top.plan?.length && top.g !== o) {
    const regenFits = top.plan.filter(e => ['destroy', 'damage', 'fight'].includes(e.i.kind) && !e.i.noRegen);
    const hit = regenFits.length ? planHits(regenFits, o).filter(x => !(x.regen > 0) && removalThreat(o, x) >= PROTECT_MIN) : [];
    for (const x of hit) for (const ab of abilities(x.p)) {
      if (ab.fromHand || ab.fromGraveyard || !ab.effects.some(e => e.do === 'regenerate' && e.who === 'self') || !o.canActivate(x, ab)) continue;
      const cost = o.abilityCost(x, ab.cost, ab);
      if (cost && !pay(o, manaOf(table, o), cost, { dry: true })) continue;
      o.log(`regenerates ${x.p.name} in response`);
      const pool = o.pool;
      if (o !== table.active) o.pool = manaOf(table, o);
      try { o.activate({ ability: ab, perm: x, cost }); } finally { if (o !== table.active) { o.openMana = o.pool; o.pool = pool; } }
      return true;
    }
  }
  // protection from an ability in response (an activated `shield`: "sacrifice this creature: another target creature you control
  // gains indestructible until end of turn", "{5}: permanents you control gain indestructible until end of turn"): the same
  // moment and threshold as a protection spell; hexproof stops a targeted removal, indestructible a destroy or damage
  if (top.plan?.length && top.g !== o) {
    const hit = planHits(top.plan, o).filter(x => !x.shield?.indestructible && (targetable(x) || top.plan.some(e => e.i.scope !== 'one')));
    if (hit.reduce((s, x) => s + removalThreat(o, x), 0) >= PROTECT_MIN) {
      const helps = sh => top.plan.every(e => (e.i.scope === 'one' && sh.grants.some(k => k === 'hexproof' || k === 'shroud'))
        || (sh.grants.includes('indestructible') && ['destroy', 'damage'].includes(e.i.kind)));
      for (const y of o.battlefield) for (const ab of abilities(y.p)) {
        const sh = ab.effects.find(e => e.do === 'shield');
        if (!sh || ab.effects.length > 1 || ab.fromHand || ab.fromGraveyard || ab.sacrificeOther || !helps(sh) || !o.canActivate(y, ab)) continue;
        const target = sh.scope !== 'one' ? null : hit.filter(x => matchesFilter(sh.filter, x.p) && !(sh.another && x === y) && !(ab.sacrifice && x === y))
          .sort((a, b) => removalThreat(o, b) - removalThreat(o, a))[0];
        if (sh.scope === 'one' && !target) continue;
        const cost = o.abilityCost(y, ab.cost, ab);
        if (cost && !pay(o, manaOf(table, o), cost, { dry: true })) continue;
        o.log(`protects ${target ? target.p.name : 'its permanents'} with ${y.p.name}`);
        const pool = o.pool;
        if (o !== table.active) o.pool = manaOf(table, o);
        try { o.activate({ ability: ab, perm: y, cost, ...(target ? { target } : {}) }); } finally { if (o !== table.active) { o.openMana = o.pool; o.pool = pool; } }
        return true;
      }
    }
  }
  // sacrifice in response: a creature that a removal or wipe on the stack would take anyway goes to a sacrifice outlet
  // first (its death triggers and the outlet's effect still happen; a spot removal then fizzles). Not against a bounce.
  if (top.plan?.length && top.g !== o && !top.plan.every(e => e.i.kind === 'bounce')) {
    const doomed = planHits(top.plan, o).filter(x => isCreature(x.p) && !x.p.commander && !x.shield?.phased && o.battlefield.includes(x));
    let used = 0;
    for (const x of doomed) {
      const outlet = outletFor(table, o, x);
      if (!outlet) break;
      sacrificeInResponse(table, o, x, outlet);
      used++;
    }
    if (used) return true;
  }
  return false;
}

// a sacrifice outlet of player o that can take creature x now: an activated ability with "sacrifice a creature" as its
// cost (not x itself), usable now and payable with the mana of this moment, with an effect worth something
function outletFor(table, o, x) {
  for (const y of o.battlefield) {
    if (y === x) continue;
    for (const ab of abilities(y.p)) {
      if (!ab.sacrificeOther || !/creature/.test(ab.sacrificeOther) || ab.fromHand || ab.fromGraveyard) continue;
      if (!o.canActivate(y, ab)) continue;
      const cost = o.abilityCost(y, ab.cost, ab);
      if (cost && !pay(o, manaOf(table, o), cost, { dry: true })) continue;
      if (o.pilot.effectsValue(o, ab.effects, { src: y }) < 0) continue;
      return { y, ab, cost };
    }
  }
  return null;
}
function sacrificeInResponse(table, o, x, { y, ab, cost }) {
  o.log(`sacrifices ${x.p.name} in response (${y.p.name})`);
  const pool = o.pool;
  if (o !== table.active) o.pool = manaOf(table, o);        // the other players pay from the mana they kept open
  o.sacrificeFirst = x;
  try { o.activate({ ability: ab, perm: y, cost }); } finally { o.sacrificeFirst = null; if (o !== table.active) o.pool = pool; }
}

// shields until the end of the turn (phasing out: until o's next turn)
function protect(table, o, i, target) {
  // bounce: the permanent goes back to its owner's hand (cast again later); a spot removal then has nothing to take
  if (i.bounce) {
    if (target && o.battlefield.includes(target)) { o.leave(target, 'hand'); o.log(`${target.p.name} returns to hand`); }
    return;
  }
  const shield = Object.fromEntries(i.grants.map(k => [k, true]));
  const on = i.scope === 'one' ? [target].filter(x => o.battlefield.includes(x))
    : o.battlefield.filter(x => i.filter.types.includes('permanent') || i.filter.types.some(t => matchesFilter({ type: t }, x.p)));
  for (const x of on) x.shield = { ...(x.shield ?? {}), ...shield, until: shield.phased ? 'owner' : 'eot' };
  o.log(`${on.length === 1 ? on[0].p.name : `${on.length} permanents`} ${shield.phased ? 'phase out' : `gain ${i.grants.join(' and ')}`}`);
}

// a spell cast at a table goes on the stack (Game.cast); resolve: the rest of casting it
export function castOnStack(table, g, card, plan, resolve) {
  const p = card.p;
  table.stack.push({ kind: 'spell', g, card, p, plan, label: p.name, resolve,
    onCounter: (to = 'graveyard') => {
      if (card.token) return;        // (a copy of a card ceases to exist)
      if (p.commander) g.toCommandZone(card);
      else if (to === 'exile') { if (card.owner) g.toOwner(card, 'exile'); else g.exile.push(card); }
      else if (to === 'libraryTop') { if (card.owner) g.toOwner(card, 'lib', true); else g.lib.unshift(card); }
      else g.toGraveyard(card);
    } });
}
// a removal trigger ("when ~ enters, destroy target creature") goes on the stack with its target
// (ctx: { x, src } - the X paid and the permanent, for an amount X or a count in the removal)
export function triggerOnStack(table, g, p, when, via = p.name, ctx = {}) {
  const plan = planInteract(g, p, when, ctx.only ?? null, ctx);
  if (!plan.length) return;
  table.stack.push({ kind: 'trigger', g, p, plan, label: `${via} trigger`, resolve: () => applyPlan(g, plan, via) });
}

// instant removal from player o's hand, on the best target among `only` (attackers) or anything (end of turn): on the stack
export function instantRemoval(o, only = null, what = 'at the end of the turn') {
  const table = o.table;
  if (!table.alive(o) || !(manaOf(table, o).length)) return false;
  const cands = o.hand.filter(c => instantSpeed(c.p) && c.p.interact?.some(i => !['counter', 'protect'].includes(i.kind)) && affordable(table, o, c))
    .map(c => ({ c, v: interactValue(o, c.p, isPermanentType(c.p) ? 'etb' : 'resolve', only) })).filter(x => x.v > 0)
    .sort((a, b) => b.v - a.v);
  if (!cands.length) return false;
  const { c } = cands[0];
  castResponse(table, o, c, what);
  if (isPermanentType(c.p)) { castOnStack(table, o, c, null, () => o.enter(c, { how: 'flash' })); return true; }
  const plan = planInteract(o, c.p, 'resolve', only);
  castOnStack(table, o, c, plan, () => { applyPlan(o, plan, c.p.name); o.gy.push(c); });
  return true;
}

// combat tricks, in the declare blockers step (rule 509.4: after blocks, before damage): each player in turn order,
// the attacking player first, may cast an instant that changes a fight - a pump ("target creature gets +3/+3 and gains
// first strike until end of turn", or all its creatures), protection that keeps a creature alive (indestructible), or
// removal on a creature in combat (a blocker gone: the attacker stays blocked; an attacker gone: no damage). A trick is
// cast when it changes the fights by TRICK_MIN or more for that player (fightValue: creatures killed and lost, damage);
// it goes on the stack, where the others can respond, and then everyone may answer it with a trick of their own.
// groups: [{ i, o, st }] (combat.js fightState per attacker, at defending player o); refresh(): recompute the numbers
export function combatTricks(table, attacker, groups, refresh) {
  const players = table.apnap().filter(o => o === attacker || groups.some(gr => gr.o === o));
  for (let round = 0; round < 4; round++) {
    let cast = false;
    for (const o of players) if (table.alive(o) && trickFor(table, o, attacker, groups)) { refresh(); cast = true; }
    if (!cast) return;
  }
}

// the change a trick makes to the fights, for player o (the attacking player's side, or minus that for a defender)
function trickGain(o, attacker, groups, swap, removed = null) {
  let d = 0;
  for (const { i, st } of groups) {
    const life = attacker.oppLife[i];
    const before = fightValue(st, life);
    let after;
    if (removed && removed === st.a.x) after = 0;
    else if (removed && st.bs.some(b => b.x === removed)) after = fightValue({ ...st, gone: st.bs.map((b, k) => st.gone[k] || b.x === removed) }, life);
    else after = swap.size ? fightValue(st, life, swap) : before;
    d += after - before;
  }
  return o === attacker ? d : -d;
}

// what a pump adds to one creature in combat (a count, "+1/+1 for each forest you control", worked out for that creature)
function pumpBoost(o, e, ctx) {
  const k = e.per ? countOf(o, e.per, ctx) : 1;
  return { power: k * e.power, toughness: k * (typeof e.toughness === 'number' ? e.toughness : 0), keywords: e.keywords ?? [] };
}

function trickFor(table, o, attacker, groups) {
  if (!manaOf(table, o).length) return false;
  // o's creatures in combat (its attackers, or its blockers), and the other side's
  const mine = groups.flatMap(({ st }) => o === attacker ? [st.a] : st.bs.filter(b => b.owner === o));
  const theirs = groups.flatMap(({ o: d, st }) => o === attacker ? st.bs : d === o ? [st.a] : []);
  if (!mine.length && !theirs.length) return false;
  let best = null;
  const consider = (gain, c, apply) => { if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, c, apply }; };
  for (const c of o.hand.filter(c => (c.p.types.includes('Instant') || c.p.keywords.includes('flash')) && !isPermanentType(c.p) && !c.p.cost?.X && affordable(table, o, c))) {
    // a pump on one creature or on all of o's creatures
    const pump = c.p.effects.find(e => e.do === 'pump' && e.when === 'resolve' && e.who !== 'self' && typeof e.power === 'number');
    if (pump) {
      const fits = mine.filter(s => (pump.on ? matchesEvent(pump.on, s.x.p, { x: s.x }) : matchesFilter(pump.filter, s.x.p)) && (!pump.which || matchesEvent(pump.which, s.x.p, { x: s.x })));
      if (pump.who === 'all') consider(trickGain(o, attacker, groups, new Map(fits.map(s => [s, boosted(s, pumpBoost(o, pump, { target: s.x }))]))), c, null);
      else for (const s of fits) consider(trickGain(o, attacker, groups, new Map([[s, boosted(s, pumpBoost(o, pump, { target: s.x }))]])), c, s.x);
    }
    // a fog: no combat damage this turn (by the creatures it names)
    const fog = c.p.effects.find(e => e.do === 'fog' && e.when === 'resolve');
    if (fog?.you) {
      const at = groups.filter(gr => gr.o === o).map(gr => gr.st.a);
      if (at.length) consider(trickGain(o, attacker, groups, new Map(at.map(s => [s, { ...s, noPlayer: true }]))), c, null);
    } else if (fog?.who === 'target') {
      for (const s of theirs) consider(trickGain(o, attacker, groups, new Map([[s, boosted(s, { prevented: true })]])), c, s.x);
    } else if (fog) {
      const all = groups.flatMap(({ st }) => [st.a, ...st.bs]).filter(s => !fog.on || matchesEvent({ ...fog.on, yours: undefined }, s.x.p, { x: s.x }));
      consider(trickGain(o, attacker, groups, new Map(all.map(s => [s, boosted(s, { prevented: true })]))), c, null);
    }
    // a damage shield on one of o's creatures in combat ("prevent the next 3 damage that would be dealt to any target")
    const ward = c.p.effects.find(e => e.do === 'preventDamage' && e.when === 'resolve' && (e.to === 'any' || e.to === 'creature') && e.n !== 'X');
    if (ward) for (const s of mine) consider(trickGain(o, attacker, groups, new Map([[s, boosted(s, { prevent: ward.n === 'all' ? Infinity : ward.n })]])), c, s.x);
    // protection that keeps a creature alive in combat: indestructible
    const shield = c.p.interact?.find(i => i.kind === 'protect' && i.grants.includes('indestructible'));
    if (shield) {
      const keep = { keywords: ['indestructible'] };
      if (shield.scope === 'one') for (const s of mine) consider(trickGain(o, attacker, groups, new Map([[s, boosted(s, keep)]])), c, s.x);
      else consider(trickGain(o, attacker, groups, new Map(mine.map(s => [s, boosted(s, keep)]))), c, null);
    }
  }
  // activated abilities of o's permanents: "{1}: ~ gets +1/+1 until end of turn", "{B}: Regenerate ~", "target creature
  // can't be blocked this turn" (not before blocks: then it is the main phase's choice)
  for (const y of o.battlefield) for (const ab of abilities(y.p)) {
    if (ab.fromHand || ab.fromGraveyard || !o.canActivate(y, ab)) continue;
    const cost = o.abilityCost(y, ab.cost, ab);
    if (cost && !pay(o, manaOf(table, o), cost, { dry: true })) continue;
    // (an ability that prevents the damage of one attacking creature: Kor Haven)
    const shield = ab.effects.find(e => e.do === 'preventNext');
    if (shield) for (const { st } of groups.filter(gr => gr.o === o)) {
      if (st.a.at || o.preventShields?.some(s => s.source === st.a.x) || (shield.colors && !shield.colors.some(c => st.a.colors?.includes(c)))) continue;
      const gain = trickGain(o, attacker, groups, new Map([[st.a, { ...st.a, noPlayer: true }]]));
      if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, ability: { y, ab, cost, target: st.a.x } };
    }
    const fogOne = ab.effects.find(e => e.do === 'fog' && e.who === 'target');
    if (fogOne) for (const s of theirs) {
      const gain = trickGain(o, attacker, groups, new Map([[s, boosted(s, { prevented: true })]]));
      if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, ability: { y, ab, cost, target: s.x } };
    }
    // a healer's ability: "{T}: prevent the next 1 damage that would be dealt to any target this turn" (or to ~)
    const ward = ab.effects.find(e => e.do === 'preventDamage' && e.to !== 'you' && e.n !== 'X');
    if (ward) for (const s of ward.to === 'self' ? mine.filter(s => s.x === y) : mine) {
      const gain = trickGain(o, attacker, groups, new Map([[s, boosted(s, { prevent: ward.n === 'all' ? Infinity : ward.n })]]));
      if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, ability: { y, ab, cost, target: ward.to === 'self' ? null : s.x } };
    }
    // removal in an ability ("{T}: ~ deals 2 damage to target attacking or blocking creature") on a creature in combat
    const rm = ab.effects.find(e => e.do === 'interaction' && e.interact);
    if (rm) for (const s of theirs) {
      if (!removalTakes(o, rm.interact, s.x, y)) continue;
      const gain = trickGain(o, attacker, groups, new Map(), s.x);
      if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, ability: { y, ab, cost, target: s.x } };
    }
    const e = ab.effects.find(e => (e.do === 'pump' && typeof e.power === 'number') || e.do === 'regenerate');
    if (!e || e.who === 'all') continue;
    for (const s of e.who === 'self' ? mine.filter(s => s.x === y) : mine.filter(s => !(e.another && s.x === y) && (!e.which || matchesEvent(e.which, s.x.p, { x: s.x })))) {
      const boost = e.do === 'regenerate' ? { regen: 1 } : pumpBoost(o, e, { src: y, target: s.x });
      const gain = trickGain(o, attacker, groups, new Map([[s, boosted(s, boost)]]));
      if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, ability: { y, ab, cost, target: e.who === 'target' ? s.x : null } };
    }
  }
  // removal on a creature in combat (instantRemoval picks the card and checks it can hit that creature)
  const hasRemoval = o.hand.some(c => instantSpeed(c.p) && c.p.interact?.some(i => !['counter', 'protect'].includes(i.kind)) && affordable(table, o, c));
  if (hasRemoval) for (const s of theirs) {
    const gain = trickGain(o, attacker, groups, new Map(), s.x);
    if (gain >= TRICK_MIN && (!best || gain > best.gain)) best = { gain, removal: s.x };
  }
  if (!best) return false;
  if (best.removal) return instantRemoval(o, [best.removal], `kills ${best.removal.p.name} in combat with`);
  if (best.ability) {
    const { y, ab, cost, target } = best.ability;
    o.log(`combat trick: ${y.p.name}'s ability${target ? ` on ${target.p.name}` : ''}`);
    const pool = o.pool;
    if (o !== table.active) o.pool = manaOf(table, o);
    try { o.activate({ ability: ab, perm: y, cost, target }); } finally { if (o !== table.active) { o.openMana = o.pool; o.pool = pool; } }
    return true;
  }
  const { c, apply: target } = best;
  castResponse(table, o, c, `combat trick${target?.p ? ` on ${target.p.name}` : ''}`);
  const shield = c.p.interact?.find(i => i.kind === 'protect');
  castOnStack(table, o, c, null, () => {
    if (target?.p && !o.battlefield.includes(target)) o.log(`${c.p.name}: its target is gone`);
    else {
      if (shield) protect(table, o, shield, target);
      runEffects(o, c.p.effects.filter(e => e.when === 'resolve'), { src: null, via: c.p.name, ...(target?.p ? { target } : {}) });
    }
    o.toGraveyard(c);
  });
  return true;
}

// at the end of the turn of the player before o (o's last chance before its own turn): o plays at instant speed with
// the mana it kept open - flash permanents, instants, cycling and activated abilities (the engine's instant-speed mode,
// the same valuation as in its own turn); mana kept for an answer that wasn't needed isn't wasted
export function instantSpeedPlays(o) {
  const table = o.table;
  if (!table.alive(o) || !(o.openMana?.length)) return;
  const pool = o.pool, inMain = o.inMain, reserve = o.reserve;
  o.pool = o.openMana; o.instantSpeed = true; o.inMain = false; o.reserve = null;
  const before = o.pool.length;
  o.log('— instant speed, before its own turn');
  try { o.actionLoop(true); } finally { o.openMana = o.pool; o.pool = pool; o.instantSpeed = false; o.inMain = inMain; o.reserve = reserve; }
  if (o.openMana.length < before) o.rec.instantSpeedUses = (o.rec.instantSpeedUses ?? 0) + 1;
  else if (o.logs?.at(-1)?.endsWith('— instant speed, before its own turn')) o.logs.pop();      // nothing done: no line
}

// the cheapest instant answer in a hand (a counterspell, instant removal or protection): its cost is kept open (Game.reserve)
export function answerToHold(g) {
  return g.hand.filter(c => instantSpeed(c.p) && c.p.interact?.some(i => !['tap', 'noBlock', 'graveyard'].includes(i.kind))).sort((a, b) => a.p.mv - b.p.mv)[0] ?? null;
}
