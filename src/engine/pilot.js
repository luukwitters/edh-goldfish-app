// The generic pilot: the decisions a reasonable player makes with any deck, based only on the card profiles.
// Every play gets a value; the game plays the most valuable affordable play until nothing is worth doing.
//
// This file knows MTG and generic play value only — no deck genre. A genre's way of playing (what it likes to
// discard, which cards it tutors for, what an engine is worth to it) comes from the archetype modules in
// src/archetypes/, passed in as `archetypes`. A module's `setup(profiles, config)` gives its own state (pilot.state[id]);
// its `pilot` object may implement these hooks (all optional):
//   discardGain(g, card, pilot)          → number to replace the generic discard gain, or undefined
//   effectValue(g, effect, ctx, pilot, value) → adjusted value of an effect (value = the generic value)
//   chooseTutor(g, candidates, to, pilot) → a card, or null for the generic choice
//   castBonus(g, card, pilot)            → extra value for casting a card
//   permanentBonus(g, profile, pilot)    → extra lasting value of a permanent
//   keepHandRoles                        → extra card roles that make a 2-land hand keepable
//
// Rough value scale: ~120+ commander, a 7-drop creature 62 (+10 when it's a key card), early ramp 45 per mana,
// a card drawn 8, a treasure 12. Cards whose only use is interaction (removal, counters) are held: value 0.
import { costMv } from '../profile/cost.js';
import { matchesFilter, BASIC_NAMES } from '../profile/filter.js';
import { withoutReplaced } from './effects.js';
import { copyProfile } from './copy.js';
import { matchesEvent } from '../profile/events.js';
import { countOf } from '../profile/amounts.js';
import { sizedToken, fetchable, conditionMet, digLook, attachChoice, bestSuspended, timeWanted, movePlayers, counterCandidates, doublingTargets, tokensInstead } from './effects.js';
import { buildPool, pay, colorsAvailable, landTypesOf, unitsOf } from './mana.js';
import { diesOnArrival } from './game.js';
import { freeCastValue, freeOption, freeWorth, linkedCast } from './freecast.js';
import { keyCardNames } from '../deck-config.js';
import { returnValue, permissionValue, worksInGraveyard } from './graveyard.js';
import { interactValue, bestMvX, faceEffects, anyTargetValue } from './interact.js';

const isCreature = p => p.types.includes('Creature');
// an aura of ours with no permanent of ours it could enchant (Game.enter): it would go straight to the graveyard
const nothingToEnchant = (g, p) => !!p.enchant && !p.enchant.theirs && !p.auraLayer && !p.auraHarm && p.subtypes.includes('Aura')
  && !g.battlefield.some(c => matchesEvent(p.enchant, c.p, { x: c }));
const isPermanent = p => p.types.some(t => ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle', 'Land'].includes(t));
// an instant or sorcery whose first effect returns one creature card from our graveyard targets that card: with no such
// card it can't be cast at all, whatever else it would do ("return target creature card ..., then create two tokens")
const noReanimateTarget = (g, p, x) => {
  if (isPermanent(p)) return false;
  const e = p.effects.find(f => f.when === 'resolve');
  return !!e && e.do === 'reanimate' && (e.from ?? 'own') === 'own' && !e.all
    && !g.gy.some(c => c.p.types.includes('Creature') && matchesFilter(e.filter, c.p, { x }));
};
const num = n => (typeof n === 'number' ? n : 0);
const HELD_ROLES = ['removal', 'wipe', 'counter', 'graveyard-hate'];
// zone moves (effects.js move) and what one card is worth to its owner in each zone (playersMove, at a table): in hand a card to
// play, on the battlefield more, in the library a draw to come, in the graveyard a little (recursion), in exile nothing
const MOVE_KINDS = new Set(['draw', 'discard', 'mill', 'putBack', 'move']);
const ZONE_WORTH = { hand: 6, battlefield: 8, library: 1, libraryTop: 1.5, libraryBottom: 0.5, graveyard: 0.5, exile: 0 };
// how many times per turn our own actions happen, roughly (times the share of the deck that matches the trigger)
const EVENT_RATE = { youCreateToken: 1, youCreateTokens: 0.6, youCommitCrime: 0.5, youRoll: 0.3, youRollDice: 0.3, youPlayLand: 0.15, youCast: 1.5, permanentEnters: 1.2, creatureDies: 0.3, permanentLeaves: 0.4, youSacrifice: 0.4, youDiscard: 0.3, youDraw: 1.5, youAttack: 2.5, youCombatDamageEach: 1.5, youExploit: 0.3, youTargets: 0.3 };     // youAttack: attackers per turn once the board is up
// how many times the three opponents together do the thing in one turn cycle, roughly
// (opponentCreatureDies: their creatures that die in a cycle, in combat and to removal; opponentDiscard: mostly to the hand size;
// opponentLosesLife: combat damage and drains among all players)
const OPP_EVENT_RATE = { opponentUpkeep: 3, opponentDraw: 4, opponentCast: 3, opponentEndStep: 3, opponentDrawStep: 3, opponentCreatureDies: 1, opponentDiscard: 0.5, opponentLosesLife: 3, opponentLandEnters: 2.5, opponentPermanentEnters: 2, opponentUntap: 3 };
// "their first noncreature spell each turn": at most once per opponent; "their second spell / card each turn": now and then
const OPP_NTH_RATE = { 1: 2, 2: 0.6, 3: 0.2 };
// a trigger the opponent may pay to stop ("unless that player pays {1}"): they pay about half the time (Game.opponentPays)
const OPP_TAX_SHARE = 0.5;
const MIN_CREATURE_EFFECT = 40;   // a one-shot "put a creature onto the battlefield" effect isn't worth spending on less (a 5-drop)
const KEEP_HAND_ROLES = ['ramp', 'loot', 'draw'];
// what a mulligan rule can ask of an opening hand ("keep only with at least n of"): counted from the profiles' roles
const isLand = c => !!(c.p.land || c.p.backLand);
const spells = (hand, test) => hand.filter(c => !isLand(c) && test(c.p)).length;
export const HAND_KINDS = {
  land: { label: 'lands', count: hand => hand.filter(isLand).length },
  ramp: { label: 'ramp cards', count: hand => spells(hand, p => p.roles.includes('ramp')) },
  cheapRamp: { label: 'ramp cards with mana value 2 or less', count: hand => spells(hand, p => p.roles.includes('ramp') && p.mv <= 2) },
  draw: { label: 'card draw', count: hand => spells(hand, p => p.roles.includes('draw') || p.roles.includes('loot')) },
  interaction: { label: 'removal or other interaction', count: hand => spells(hand, p => ['removal', 'wipe', 'counter'].some(r => p.roles.includes(r))) },
  creature: { label: 'creatures', count: hand => spells(hand, p => p.roles.includes('creature')) },
  tutor: { label: 'tutors', count: hand => spells(hand, p => p.roles.includes('tutor')) },
  key: { label: 'key cards', count: (hand, pilot) => hand.filter(c => pilot.isKey(c.p)).length },
  castable: { label: 'spells castable with the lands in hand', count: hand => { const n = hand.filter(isLand).length; return spells(hand, p => p.mv <= n); } },
  colors: { label: "of the commander's colors made by the lands in hand", count: (hand, pilot) => {
    const made = new Set(hand.filter(c => c.p.land).flatMap(c => c.p.land.produces ?? []));
    return pilot.identity.filter(c => made.has(c)).length;
  } },
};
const PRIORITY_WEIGHT = 2;        // the deck's priority (config.priority): ramp, board or cards weigh this much more
const COMMANDER_DUE = 150;        // the commander's bonus once its turn (config.commanderByTurn) has come: before anything else
const COMMANDER_EARLY = 20;       // ... and before that turn (as config.commander "low")
// granted keywords that get damage through (equipValue) and that keep a creature on the battlefield
const EVASION = ['flying', 'trample', 'menace', 'unblockable', 'shadow', 'fear', 'intimidate', 'horsemanship', 'skulk', 'double strike'];
const PROTECTION = ['hexproof', 'shroud', 'indestructible'];

export class Pilot {
  constructor(profiles, { config = {}, identity = ['W', 'U', 'B', 'R', 'G'], archetypes = [] } = {}) {
    // key cards: what the deck most wants to find and play (from the question round)
    this.keyCards = keyCardNames(config);
    this.deck = profiles;
    // does life matter to this deck? a "whenever you gain life" trigger, an "if you have N or more life" condition, or
    // life paid as a cost (2 or more, not a land's); without any of those, life gained is worth little in a goldfish game
    this.lifeMatters = profiles.some(p => p.effects.some(e => e.when === 'youGainLife' || (e.lifeCost && !p.land && (e.lifeCost === 'variable' || e.lifeCost >= 2)) || e.condition?.lifeAtLeast));
    // the tokens the deck makes, weighted by how often (a repeating trigger makes more over a game than a one-shot)
    this.tokenMakers = [];
    for (const p of profiles) for (const e of p.effects) if (e.do === 'createToken' && e.token?.types?.includes('Creature')) {
      const per = typeof e.n === 'number' ? e.n : 2;
      const repeats = ['etb', 'resolve', 'dies'].includes(e.when) ? 1 : 3;
      this.tokenMakers.push({ token: e.token, weight: p.qty * per * repeats });
    }
    // "choose a creature type": the most common one among the deck's creatures and the creature tokens it makes
    const typeCount = {};
    for (const p of profiles) if (p.types.includes('Creature')) for (const s of p.subtypes) typeCount[s] = (typeCount[s] ?? 0) + p.qty;
    for (const t of this.tokenMakers) for (const s of t.token.subtypes ?? []) typeCount[s] = (typeCount[s] ?? 0) + t.weight / 2;
    this.chosenType = Object.entries(typeCount).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    // "choose a color": the color the most of the deck's creatures are
    const colorCount = {};
    for (const p of profiles) if (p.types.includes('Creature')) for (const c of ['W', 'U', 'B', 'R', 'G']) if ((p.cost?.[c] ?? 0) > 0) colorCount[c] = (colorCount[c] ?? 0) + p.qty;
    this.chosenColor = Object.entries(colorCount).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    this.eventRates = new Map();
    // archetype modules: their own state (e.g. which creatures they care about) and their strategy hooks
    this.state = Object.fromEntries(archetypes.filter(m => m.setup).map(m => [m.id, m.setup(profiles, config)]));
    const strategies = archetypes.map(m => m.pilot).filter(Boolean);
    this.identity = identity;
    this.strategies = strategies;
    // the deck builder's answers (config.json): commander priority, per-card roles, mulligan rules
    this.commanderBonus = { high: 100, normal: 60, low: 20 }[config.commander ?? 'normal'] ?? 60;
    // "the commander by turn N": from that turn on it comes before everything else (before it, the bonus above)
    this.commanderByTurn = config.commanderByTurn ?? null;
    // the deck's priority for its mana: ramp, board presence (creatures and creature tokens) or cards; the chosen one
    // weighs PRIORITY_WEIGHT times as much in the values below (no priority: all 1, the generic pilot)
    const weigh = k => (config.priority === k ? PRIORITY_WEIGHT : 1);
    this.weight = { ramp: weigh('ramp'), board: weigh('board'), cards: weigh('cards') };
    this.cardRole = config.cards ?? {};
    // require: [{ atLeast: n, kind }] (HAND_KINDS), all must hold for a 7- or 6-card hand · maxMulligans: then keep
    // anything · freeFirst: the first mulligan draws 7 again (multiplayer Commander); the defaults are the old behaviour
    this.mulligan = { minLands: 3, maxLands: 5, twoLanders: false, require: [], maxMulligans: 3, freeFirst: true, ...(config.mulligan ?? {}) };
    this.keepHandRoles = [...KEEP_HAND_ROLES, ...strategies.flatMap(s => s.keepHandRoles ?? [])];
  }

  isKey(p) { return this.keyCards.has(p.name); }

  // the commander's priority when it can be cast: from config.commander, or with a turn for it (config.commanderByTurn)
  // a low one before that turn (the mana goes to the rest of the deck first) and the highest from that turn on
  commanderBonusAt(g) {
    if (!this.commanderByTurn) return this.commanderBonus;
    return g.turn >= this.commanderByTurn ? Math.max(COMMANDER_DUE, this.commanderBonus) : Math.min(COMMANDER_EARLY, this.commanderBonus);
  }

  // first strategy answer that isn't undefined/null, else undefined
  ask(hook, ...args) {
    for (const s of this.strategies) {
      if (typeof s[hook] !== 'function') continue;
      const v = s[hook](...args, this);
      if (v !== undefined && v !== null) return v;
    }
    return undefined;
  }
  sum(hook, ...args) {
    return this.strategies.reduce((t, s) => t + (typeof s[hook] === 'function' ? s[hook](...args, this) ?? 0 : 0), 0);
  }

  // ---------- values ----------
  // what a creature is worth on the battlefield, without looking at the game state (so it can't recurse):
  // bigger creatures are bigger threats (2 → 12, 4 → 29, 5 → 40, 7 → 62), plus enter-the-battlefield effects and key cards
  creatureValue(p) {
    if (!isCreature(p)) return 0;
    const mv = Math.min(p.mv, 10);
    const etb = p.effects.filter(e => e.when === 'etb' && e.do !== 'none').length * 8;
    return 6 * mv + 5 * Math.max(0, mv - 3) + etb + (this.isKey(p) ? 10 : 0);
  }

  rampValue(g, mana) {
    const t = g.turn;
    return this.weight.ramp * mana * (t <= 2 ? 45 : t <= 4 ? 32 : t <= 6 ? 15 : 5);
  }

  // the most valuable creature card among these (a legendary one we already control would die to the legend rule)
  bestTarget(g, cards) {
    let best = null;
    const usable = cards.filter(c => !(c.p.legendary && g.battlefield.some(y => y.p.name === c.p.name)));
    for (const c of usable) if (!best || this.creatureValue(c.p) > this.creatureValue(best.p)) best = c;
    return best && this.creatureValue(best.p) > 0 ? best : null;
  }

  // value of one effect if it happened now
  effectValue(g, e, ctx = {}) {
    if (e.n && typeof e.n === 'object') e = { ...e, n: countOf(g, e.n, ctx) };      // a variable amount, as it stands now
    // a zone move by other players (each player, the opponents, target player): playersMove, with each player's own amount
    if (e.who && e.who !== 'self' && MOVE_KINDS.has(e.do) && !e.symmetric) {
      const v = this.playersMove(g, e, ctx);
      return this.strategies.reduce((value, s) => (typeof s.effectValue === 'function' ? s.effectValue(g, e, ctx, this, value) ?? value : value), v);
    }
    // "draw X cards": the X it is cast with
    if (e.n === 'X' && MOVE_KINDS.has(e.do)) e = { ...e, n: num(ctx.x) };
    // "then draws that many cards (minus one)" after a move of the hand: as many as the hand holds now (effects.js move)
    if (e.n === 'thatMany') e = { ...e, n: Math.max(0, g.hand.filter(c => c !== ctx.src && c !== ctx.src?.card).length + (e.plus ?? 0)) };
    if (e.perCount) e = { ...e, amount: countOf(g, e.perCount, ctx), perCount: undefined };
    // counters on what the effect put onto the battlefield or pumped ("... Put a +1/+1 counter on it"), as putCounters values them
    const c = e.counters && !/^-|^stun$/.test(e.counters.kind) ? 2 * (typeof e.counters.n === 'object' ? countOf(g, e.counters.n, ctx) : Number(e.counters.n) || 1) + this.countersReaders(g) : 0;
    const base = this.genericEffectValue(g, e, ctx), v = base > 0 ? base + c : base;      // (only when the effect itself does something)
    return this.strategies.reduce((value, s) => (typeof s.effectValue === 'function' ? s.effectValue(g, e, ctx, this, value) ?? value : value), v);
  }

  genericEffectValue(g, e, ctx) {
    const n = num(e.n);
    switch (e.do) {
      case 'draw': {
        const k = e.n === 'variable' ? 1 : n;
        return this.weight.cards * 8 * k + this.drawPayoff(g, 'youDraw', k, {});
      }
      case 'discard': {
        const hand = g.hand.filter(c => c !== ctx.exclude && c !== ctx.src);
        const k = e.n === 'hand' ? hand.length : Math.min(n, hand.length);
        const payoff = this.drawPayoff(g, 'youDiscard', k, {});
        // at random: an average card of the hand, not the worst ones
        if (e.random) return payoff + k * (hand.length ? hand.reduce((s, c) => s + this.discardGain(g, c), 0) / hand.length : 0) - 3 * Math.max(0, n - hand.length);
        // the whole hand, with a draw in the same effect ("discard your hand, then draw seven"): the hand is replaced by new
        // cards, so a card in it costs about an average card (a land the new hand brings too, a ramp card), except the
        // cards the deck must keep; the draw counts the new cards
        if (e.n === 'hand' && ctx.refill) return payoff + hand.reduce((s, c) => { const d = this.discardGain(g, c); return s + (d <= -100 ? d : Math.max(d, -12)); }, 0);
        return payoff + this.discardValue(g, e.n === 'hand' ? g.hand.length : n, ctx.exclude);
      }
      case 'putBack': return -2 * n;
      case 'surveil': return 3 * n;
      case 'scry': return 2 * n;
      case 'tutor': return /graveyard/.test(e.to ?? '') ? 0 : /battlefield/.test(e.to ?? '') ? 30 : 25;
      case 'fetchBasic': {
        const found = Math.min(num(e.n) || 1, fetchable(g, e).length);
        const toHand = Math.min(num(e.toHand), found);
        return this.rampValue(g, found - toHand) + 6 * toHand;
      }
      case 'treasure': return 12 * (e.n === 'variable' ? 0 : n);
      case 'untapLands': return 5 * n;
      case 'untapSelf': { const s = ctx.src; return s && (s.land || s.p.mana || s.p.effects.some(x => x.when === 'activated' && x.tap)) ? 4 : 0; }
      case 'reanimate': case 'reanimateCopy': {
        // a creature card from a graveyard onto the battlefield: worth that creature
        if (e.from === 'opponent') return 0;
        const cands = g.gy.filter(c => isCreature(c.p) && matchesFilter(e.filter, c.p, { x: ctx.x }));
        // "all creature cards": with symmetric ones our own creatures on the battlefield leave first
        if (e.all) return cands.reduce((s, c) => s + this.creatureValue(c.p), 0)
          - (e.symmetric ? g.creatures().filter(x => !x.temporary).reduce((s, x) => s + this.creatureValue(x.p) + (x.p.commander ? 60 : 0), 0) : 0);
        const t = this.bestTarget(g, cands);
        if (!t || this.creatureValue(t.p) < MIN_CREATURE_EFFECT) return 0;
        // condition not met: the creature card goes to hand instead
        if (e.otherwise === 'hand' && e.condition?.graveyardAtLeast && g.gy.length < e.condition.graveyardAtLeast) return 10;
        return e.sticks === false ? 0.3 * this.creatureValue(t.p) : this.creatureValue(t.p);
      }
      case 'regrow': return g.gy.some(c => matchesFilter(e.filter, c.p)) ? 15 : 0;
      case 'dig': return this.digValue(g, e, ctx);
      case 'digLand': return this.rampValue(g, 0.6);
      case 'impulse': return 6 * (n || 1);
      case 'investigate': return 6 * (n || 1);
      case 'landManaBonus': return this.rampValue(g, e.amount ?? 1);
      case 'graveyardPermission': return permissionValue(g, e, ctx);
      case 'castFromGraveyard': return g.gy.some(c => matchesFilter(e.filter, c.p)) ? 20 : 0;
      case 'prepared': return 20;
      case 'extraLand': {
        if (e.when === 'static') return 15;
        // an extra land drop now is only ramp with a land in hand to use it on (the normal drop may still be free)
        const lands = g.hand.filter(c => c.p.land).length;
        return lands >= (e.thisTurn && g.landsPlayed === 0 ? 2 : 1) ? this.rampValue(g, 1) : 0;
      }
      case 'noMaxHandSize': return 2;
      case 'addCounter': return 2;
      // time counters (src/engine/effects.js): off our suspended card - a step to casting it, much more when it is cast
      // now; onto an opponent's - a little; "each" counts ours against theirs
      case 'timeCounters': {
        const k = e.n === 'X' ? ctx?.x ?? 0 : n || 1;
        const ours = g.suspended.filter(s => !s.rebound);
        const theirs = g.table ? g.table.others(g).flatMap(o => o.suspended.filter(s => !s.rebound)) : [];
        const step = s => (s.n <= k ? 6 + Math.max(0, this.castValue(g, s.card, { from: 'suspend' })) : 2 * k);
        if (e.scope === 'each') return (e.op === 'remove' ? 1 : -1) * (ours.reduce((t, s) => t + step(s), 0) - theirs.reduce((t, s) => t + step(s), 0));
        if (e.op === 'remove') { const s = bestSuspended(g, k); return s ? step(s) : g.battlefield.some(x => x.counters?.time > 0 && timeWanted(g, x) < 0) ? 2 * k : 0; }
        return theirs.length && e.scope === 'one' ? k : g.battlefield.some(x => x.counters?.time > 0 && timeWanted(g, x) > 0) ? 2 * k : 0;
      }
      case 'timeTravel': {
        const ours = g.suspended.filter(s => !s.rebound);
        return (n || 1) * (ours.reduce((t, s) => t + (s.n <= (n || 1) ? 6 + Math.max(0, this.castValue(g, s.card, { from: 'suspend' })) : 2), 0) + 2 * g.battlefield.filter(x => x.counters?.time > 0 && timeWanted(g, x) !== 0).length);
      }
      // removing named counters from itself: a step towards its "when ~ has no <kind> counters on it" (a share of it)
      case 'removeCounter': {
        const x = ctx?.src, left = x?.counters?.[e.kind] ?? 0;
        const then = (x?.p.effects ?? []).filter(f => f.when === 'noCounters' && f.on?.counterKind === e.kind);
        if (!left || !then.length) return 0;
        return this.effectsValue(g, then, ctx) * (e.n === 'all' ? 1 : Math.min(1, num(e.n) / left));
      }
      // an equip cost granted to all our Equipment: worth the Equipment it makes cheap to move
      case 'equipGrant': return Math.min(6, 2 * g.battlefield.filter(y => y.p.subtypes?.includes('Equipment')).length);
      // the creature an Equipment left is sacrificed (the pilot doesn't move such an Equipment): a creature lost
      case 'sacrificeSubject': return ctx?.subject?.p ? -this.permanentValue(g, ctx.subject.p) : -3;
      case 'entersWithCounters': return 0;
      case 'selfCostReduction': return 0;
      // replacement effects: worth what they multiply (rough, from the battlefield and the deck)
      case 'tokenDoubler': return 6 + 8 * g.battlefield.filter(y => y.p.effects.some(x => ['createToken', 'createTokenCopy', 'treasure', 'investigate'].includes(x.do))).length;
      case 'counterModifier': return 4 + 6 * g.battlefield.filter(y => y.p.effects.some(x => ['putCounters', 'addCounter', 'proliferate', 'entersWithCounters'].includes(x.do))).length;
      case 'etbDoubler': return 6 + 30 * this.deck.filter(q => !q.land && q.effects.some(x => x.when === 'etb' && x.do !== 'none') && matchesEvent(e.on, q)).reduce((s, q) => s + q.qty, 0) / Math.max(1, this.deck.length);
      case 'drawDoubler': return 20;
      case 'impulseExile': return 0;
      case 'freeIfCommander': return 0;
      // (self: only this ability gets cheaper, worth nothing of its own: the lower cost is what the engine pays)
      case 'abilityCostReduction': return e.self ? 0 : 6;
      // an activated removal at a table (src/engine/interact.js): what it takes, only when worth it ("defending player
      // controls" before the attack: any other player's, as we choose whom to attack; "destroy that creature" after combat
      // damage to a creature, ref subject: about what deathtouch is worth, the creature it fights isn't known yet; "each
      // creature they control" after damage to one player, hitPlayer: the creatures of the player that damage hits)
      case 'interaction': return g.table && e.interact?.ref ? 3 : g.table && e.interact ? interactValue(g, { interact: [{ ...e.interact, when: 'activated', ...(e.interact.filter?.defending ? ctx?.defender ? { defender: ctx.defender } : e.interact.hitPlayer ? { defender: g.table.others(g)[g.drainTarget()] ?? null } : { filter: { ...e.interact.filter, defending: false } } : {}) }] }, 'activated', null, { src: ctx?.src }) : 0;
      // another combat: about the board's power again (only before this turn's combats are over)
      case 'extraCombat': return g.combatDone || g.extraCombat === 'done' ? 0 : Math.min(12, 0.4 * g.creatures().reduce((s, x) => s + g.powerOf(x), 0));
      case 'untapCreatures': return 0.5;
      // our permanents untapping in another player's untap step: open mana and blockers in their turn, worth a little
      // per permanent it untaps now (OPP_EVENT_RATE times it)
      case 'untapYours': return Math.min(10, 0.5 * g.battlefield.filter(x => e.on?.self || matchesEvent(e.on ?? {}, x.p, { x })).length);
      // haste for creatures that arrived this turn: attacks now (power) and mana creatures that can tap now
      case 'grantHaste': return g.creatures().filter(x => x.sick && !x.p.keywords.includes('defender') && matchesFilter(e.filter, x.p) && (!e.self || x === ctx?.src))
        .reduce((s, x) => s + (x.p.mana ? this.rampValue(g, x.p.mana.amount ?? 1) : g.inMain && !g.combatDone ? 1.5 * Math.max(0, Number(x.p.power) || 0) : 0), 0);
      // (keywords: half a point each per creature it reaches, as for a creature's own; a protective one a point at a table,
      // where it answers removal and wipes; "can't attack" on our own creatures costs; a rule on the opponents' creatures
      // ("can't block") is worth the creatures it stops, only at a table)
      case 'anthem': {
        // (its own: a drawback - "can't block", "can't attack" - counts against it; one whose condition doesn't hold
        // now - "as long as you control your commander" - half)
        if (e.on?.self) {
          const kw = (e.keywords ?? []).reduce((s, k) => s + (k === "can't attack" ? -1.5 : k === "can't block" ? -0.5 : k === 'must attack' ? 0 : 0.5), 0);
          const now = !e.condition || conditionMet(g, e.condition, { src: ctx?.src }) ? 1 : 0.5;
          return now * (1.5 * (e.power ?? 0) + kw);
        }
        if (e.on?.theirs) return g.table ? Math.min(6, 0.75 * (e.keywords?.length ?? 1) * g.table.others(g).filter(o => g.table.alive(o))
          .flatMap(o => o.creatures()).filter(x => matchesEvent({ ...e.on, theirs: undefined }, x.p, { x })).length) : 0.25;
        const kw = (e.keywords ?? []).reduce((s, k) => s + (k === "can't attack" ? -1.5 : k === "can't block" ? 0 : PROTECTION.includes(k) && g.table ? 1 : 0.5), 0);
        return Math.min(8, (1.5 * (e.power ?? 1) * (e.per ? Math.max(1, countOf(g, e.per, {})) : 1) + kw) * g.creatures().filter(x => matchesEvent({ ...e.on, another: undefined }, x.p, { x, chosenType: this.chosenType, chosenColor: this.chosenColor })).length);
      }
      // a pump is extra combat damage, only before this turn's combat (a point of damage is worth as much as drain)
      // gaining a level: what that level adds (its lasting abilities, and its "becomes level N" trigger)
      case 'levelUp': {
        const x = ctx?.src;
        const base = x?.p.levelBase;
        if (!base) return 0;
        const added = base.effects.filter(f => f.level === e.level && f.do !== 'levelUp');
        const now = added.filter(f => f.when === 'levelUp');
        const lasting = added.filter(f => f.when !== 'levelUp');
        const plain = { ...base, levelBase: base, effects: [] };
        return this.effectsValue(g, now, ctx) + (lasting.length ? this.permanentValue(g, { ...plain, effects: lasting }) - this.permanentValue(g, plain) : 0);
      }
      case 'pump': {
        if (!g.inMain || g.combatDone) return 0;
        const att = g.attackers();
        // (one target: the strongest attacker it may pump, which a count "x is its power" reads)
        // (who 'enchanted': the creature the source aura or equipment is on, when it attacks)
        const cands = e.who === 'enchanted' ? att.filter(x => x === ctx?.src?.equippedTo) : e.who !== 'self' && e.who !== 'all' && e.who !== 'subject' ? att.filter(x => matchesFilter(e.filter, x.p) && (!e.which || matchesEvent(e.which, x.p, { x })) && !(e.another && x === ctx?.src)).sort((a, b) => g.powerOf(b) - g.powerOf(a)) : [];
        const one = e.who === 'subject' ? (ctx?.subject?.p && att.includes(ctx.subject) ? ctx.subject : null) : cands[0];
        const power = (e.power === 'X' ? (ctx?.x ?? 0) : e.power) * (e.per ? countOf(g, e.per, { ...(ctx ?? {}), ...(one ? { target: one } : {}) }) : 1);
        const hits = e.who === 'self' ? (att.includes(ctx?.src) ? 1 : 0) : e.who === 'all' ? att.filter(x => !(e.team?.another && x === ctx?.src)
          && (e.team ? matchesEvent({ ...e.team, another: undefined, attacking: undefined }, x.p, { x, chosenType: this.chosenType, chosenColor: this.chosenColor }) : matchesFilter(e.filter, x.p))).length : e.who === 'subject' ? (one ? 1 : 0) : Math.min(e.count ?? 1, cands.length);
        // (granted keywords: half a point each per attacker it reaches, up to four)
        return Math.min(10, 0.6 * power * hits + 0.5 * (e.keywords?.length ?? 0) * Math.min(hits, 4));
      }
      // ("any target", orCreature: at a table also what the creature it would kill is worth, src/engine/interact.js)
      case 'drain': if (e.unless) return OPP_TAX_SHARE * this.effectValue(g, { ...e, unless: undefined }, ctx);
        return e.orCreature && e.who === 'one' && g.table ? Math.max(Math.min(10, 0.6 * (n || 1)), anyTargetValue(g, n || 1, ['W', 'U', 'B', 'R', 'G'].filter(c => ctx?.src?.p?.cost?.[c] > 0))) : Math.min(10,0.6 * (n || 1) * (e.who === 'each' ? (g.opponents ?? 3) : e.who === 'others' ? Math.max(0, (g.opponents ?? 3) - 1) : 1));
      case 'gainLife': if (e.who && e.who !== 'self' && e.who !== 'you') return -Math.min(1, 0.05 * (n || 1)) * (e.who === 'opponents' ? (g.opponents ?? 3) : 1);     // (their life: a little longer to win)
        return (this.lifeMatters ? Math.min(4, 0.5 * (n || 1)) : Math.min(1.5, 0.15 * (n || 1))) + 2 * g.battlefield.filter(x => x.p.effects.some(f => f.when === 'youGainLife')).length;
      case 'loseLife': return -Math.min(4, 0.3 * (n || 1));
      case 'exileLinked': {
        if (e.from !== 'hand') return 5;                                   // hideaway: a free card later
        const src = ctx.src?.p;
        if (src?.effects.some(f => f.do === 'copyCast')) return Math.max(0, ...g.hand.filter(c => c !== ctx.exclude && matchesFilter(e.filter, c.p)).map(c => 1.5 * freeWorth(g, c)));   // (cast again and again)
        return src?.mana?.fromLinked ? this.rampValue(g, 1) - 4 : 0;      // imprint: a card for a mana source
      }
      case 'freeCast': case 'copyCast': case 'freeSpells': return freeCastValue(g, e, ctx);
      case 'playLinked': { const c = (ctx.src?.linked ?? []).find(k => g.exile.includes(k)); return c && (c.p.land || linkedCast(g, e, ctx.src)) ? this.castValue(g, c) : 0; }
      case 'digUntil': {
        const k = num(e.n) || 1;
        if (e.to === 'battlefield') return e.filter?.type === 'land' ? this.rampValue(g, k) : 15 * k;
        return 8 * k;
      }
      case 'move': {
        if (e.self && e.from === 'graveyard' && ctx.src && !g.battlefield.includes(ctx.src)) return returnValue(g, ctx.src.card ?? ctx.src, e.to);
        if (e.self) return e.to === 'battlefield' ? 10 : e.to === 'hand' ? 4 : 0;
        if (this.valuingMove) return 5;       // a card that returns a card that returns a card ...
        this.valuingMove = true;
        try { return this.moveValue(g, e); } finally { this.valuingMove = false; }
      }
      case 'blink': {
        if (this.valuingBlink) return 0;      // blink → enter effects → a creature card that blinks → ...
        this.valuingBlink = true;
        try {
          return Math.max(0,...g.battlefield.filter(x => !x.token && !x.land && matchesFilter(e.filter, x.p) && !x.p.effects.some(f => f.do === 'blink')).map(x => this.effectsValue(g, x.p.effects.filter(f => f.when === 'etb'))));
        } finally { this.valuingBlink = false; }
      }
      case 'transform': { const s = ctx.src?.p; return s?.back ? Math.max(3, this.permanentValue(g, s.back) - this.permanentValue(g, s)) : 0; }
      case 'extraTurn': return 30 + this.rampValue(g, Math.min(8, g.manaEstimate())) * num(e.n ?? 1);
      case 'win': return conditionMet(g, e.condition, ctx) ? 1000 : 2;
      case 'winOnEmptyDraw': return g.lib.length <= 3 ? 1000 : 2;
      // mana and land statics (F9): fixing is worth more when colors are missing
      case 'landTypesAdd': case 'anyColorSpend': return 4 + 3 * this.missingColors(g);
      case 'grantMana': return e.filter.type === 'land' ? 4 + 3 * this.missingColors(g)
        : this.rampValue(g, Math.min(4, g.battlefield.filter(x => !x.land && !x.p.mana && matchesFilter(e.filter, x.p)).length));
      case 'landExtraMana': return this.rampValue(g, Math.min(10, g.lands().filter(x => !e.landType || landTypesOf(g, x).includes(e.landType)).length));
      case 'extraBeginningPhase': return 25 + this.rampValue(g, Math.min(6, g.manaEstimate()));
      case 'freeCastExiled': return g.monarch ? 15 : 3;
      // other zones: like an extra card now and then
      case 'playFromTop': return (e.lands ? 8 : 0) + (e.spells.length ? 15 * this.deck.filter(q => !q.land && e.spells.some(on => matchesEvent(on, q))).length / Math.max(1, this.deck.filter(q => !q.land).length) + (e.payLife ? 25 : 0) : 0);
      case 'playFromGraveyard': return (e.lands ? 8 : 0) + (e.spells.length ? 10 : 0);
      case 'copySpell': return ctx.subject?.p ? Math.min(40, this.castValue(g, ctx.subject)) : 10;
      case 'copyTarget': return g.respondingTo ? Math.min(40, this.castValue(g, g.respondingTo)) * (e.n ?? 1) : 0;   // only with a spell to copy
      case 'discover': return 25;
      case 'tokenExtra': return 6 + 8 * g.battlefield.filter(y => y.p.effects.some(x => ['createToken', 'createTokenCopy', 'treasure', 'investigate'].includes(x.do))).length;
      case 'manaMultiplier': return this.rampValue(g, Math.min(10, g.manaEstimate() * (e.factor - 1)));
      case 'enterDiscard': return g.hand.some(c => c.p.land) ? -15 : -1000;
      // "spells you cast cost {1} less": like ramp, for the share of the deck it applies to
      // (an increase is a cost to us when it reaches our spells, and a small brake on the other players at a table; "the
      // first creature spell each turn" at most once a turn; a condition is about half the time)
      case 'costReduction': {
        const mana = ((e.n ?? 0) + Object.values(e.pips ?? {}).reduce((s, k) => s + k, 0)) * (e.spec ? Math.max(1, countOf(g, e.spec, { src: ctx.src })) : 1);
        // (outside our own turn or from another zone: a small share of our spells)
        const rate = ((e.whose ?? 'you') === 'opponents' ? 0 : e.nth ? Math.min(1, this.eventRate({ when: 'youCast', on: e.on })) : this.eventRate({ when: 'youCast', on: e.on }))
          * (e.notCasterTurn || e.from || e.condition?.not?.yourTurn ? 0.15 : 1);
        const theirs = e.more && e.whose ? 3 * mana : 0;
        // (for this turn only: what it saves on the spells still to cast this turn)
        if (e.until) return Math.min(mana, 3) * (e.next ? 1 : 2) * (g.hand.some(c => !c.p.land && matchesEvent(e.on, c.p, { chosenType: this.chosenType })) ? 1.5 : 0.3);
        return ((e.more ? -1 : 1) * 25 * mana * rate / 1.5 + theirs) * (e.condition ? 0.5 : 1);
      }
      // "can't cast" (rule 101.2): a brake on the other players at a table; a cost to us for the share of our spells it bars
      // (a limit of one a turn bars only the spells after the first)
      case 'targetTax': return 2;     // (like ward: only at a table)
      case 'cantCast': {
        const ours = e.who === 'you' || e.who === 'each' ? 20 * this.eventRate({ when: 'youCast', on: e.on }) * (e.limit ? 0.3 : e.sorcery || e.ownTurn || e.from ? 0.1 : 1) : 0;
        return (e.who === 'you' ? 0 : 4) - ours;
      }
      // counters: worth something through what reads them (power filters, "remove a counter" costs, mana per counter, triggers)
      // attach an Equipment or Aura (rule 701.3): what the best equip it allows is worth (an Equipment that enters and attaches
      // itself is valued with the card: its boost)
      case 'attach': return Math.max(0, attachChoice(g, e, ctx)?.v ?? 0);
      case 'putCounters': {
        // (a count of its own: counted now; "that creature's power": of the creature that would get them; divided ones: n in all)
        const k = e.n?.of === 'target' ? Math.max(0, g.powerOf(this.bestCounterTarget(g, counterCandidates(g, e, ctx ?? {}), e.kind) ?? { p: {} })) : e.n && typeof e.n === 'object' ? countOf(g, e.n, ctx ?? {}) : e.n === 'X' ? ctx?.x ?? 1 : Number(e.n) || 1;
        if (k <= 0) return 0;
        const on = e.target === 'each' ? 2 : e.distribute ? 1 : typeof e.count === 'number' ? Math.min(e.count, 4) : 1;
        return on * 2 * k + this.countersReaders(g) + this.countersGainsValue(g, e, ctx);
      }
      case 'playerCounter': return 3 * n;
      // a die: what our "whenever you roll ..." triggers do with it, by the chance of their results
      case 'rollDie': return g.battlefield.reduce((s, y) => s + y.p.effects.filter(f => f.when === 'youRoll' || f.when === 'youRollDice').reduce((t, f) => t + Array.from({ length: e.sides }, (_, i) => i + 1)
        .filter(r => !f.on?.rolled || (r >= f.on.rolled[0] && r <= f.on.rolled[1])).reduce((u, r) => u + (f.condition?.rolled && !(r >= f.condition.rolled[0] && r <= f.condition.rolled[1]) ? 0 : this.effectValue(g, { ...f, condition: undefined }, { src: y, amount: r })), 0) / e.sides, 0), 0);
      case 'tokenReplace': return 6 + 8 * g.battlefield.filter(y => y.p.effects.some(x => ['createToken', 'createTokenCopy'].includes(x.do))).length;
      // an ability for a group: what it is worth to each of them now, a few at most
      case 'grantAbility': return Math.min(4, 0.5 + g.battlefield.filter(x => matchesEvent(e.on, x.p, { x, src: ctx.src, chosenType: this.chosenType })).length) * Math.max(0, e.gives.reduce((s, f) => s + (f.when === 'attack' ? 1 : 0.5) * this.effectValue(g, f, {}), 0));
      case 'countersOrTokens': {
        const k = num(e.n) || 1;
        return Math.max(this.effectValue(g, tokensInstead(e, k), ctx), 2 * k + this.countersReaders(g));
      }
      case 'proliferate': return g.battlefield.some(y => Object.values(y.counters ?? {}).some(n => n > 0)) ? 4 + this.countersReaders(g) : 0;
      // a token: what the permanent is worth, plus its body (bodies count for sacrifice, "creatures you control", ...)
      case 'createToken': {
        const n = e.n === 'X' ? (ctx.x ?? 0) : e.n === 'variable' ? 1 : typeof e.n === 'number' ? e.n : (Number(e.n) || 1);
        const token = sizedToken(g, e, ctx);
        if (e.size !== undefined && !(Number(token.toughness) > 0)) return 0;            // (a 0/0 dies at once)
        return n * this.tokenValue(g, token) * (e.sticks === false ? 0.3 : 1);
      }
      case 'createTokenCopy': {
        // a copy of each permanent of a group: worth each copy (another player's group: the best player's)
        if (e.of === 'each') {
          const games = g.table?.games ?? [g];
          const ok = y => (!e.filter.token || y.token) && matchesFilter({ ...e.filter, token: undefined }, y.p, { x: y, chosenType: this.chosenType });
          const groups = e.whose === 'opponent' ? games.filter(o => o !== g).map(o => o.battlefield.filter(ok)) : [g.battlefield.filter(ok)];
          return Math.max(0, ...groups.map(list => list.reduce((s, y) => s + this.effectValue(g, { ...e, of: 'subject' }, { ...ctx, subject: y }), 0)));
        }
        if (this.valuingSacrifice) return 0;            // valuing a copy of a permanent that itself makes copies: recursion
        this.valuingSacrifice = true;
        try {
          const from = ['self', 'card'].includes(e.of) ? ctx.src : e.of === 'subject' ? ctx.subject : e.of === 'attached' ? ctx.src?.equippedTo ?? ctx.src?.attachedTo
            : this.bestCopy(g, (e.of === 'best' && g.copyCandidates ? g.copyCandidates(e) : g.battlefield).filter(y => (e.of !== 'bestToken' || y.token) && matchesFilter(e.filter, y.p)), e);
          if (!from?.p) return 0;
          // worth what it copies, with the exceptions (a 1/1 copy, a nonlegendary one, one with haste), times how many
          const cp = copyProfile(from, e.mods);
          const n = e.n === 'X' ? (ctx.x ?? 0) : e.n === undefined ? 1 : (Number(e.n) || 1);
          const v = n * (from.token ? this.tokenValue(g, cp) : Math.min(60, this.permanentValue(g, cp)));
          // a temporary copy: its enter-the-battlefield effects are what's left
          return e.sticks === false || e.mods?.temporary ? n * this.effectsValue(g, cp.effects.filter(x => x.when === 'etb')) + 0.2 * v : v;
        } finally { this.valuingSacrifice = false; }
      }
      // sacrificing as part of an effect costs the cheapest permanent of that type (a cost paid on casting is counted elsewhere)
      // (valuing a permanent whose own effects sacrifice something would recurse: then it counts as a flat cost)
      case 'sacrifice': {
        if (e.asCost || (e.edict && g.table)) return 0;      // (at a table the edict's value counts our loss: interactValue)
        if (this.valuingSacrifice) return -10;
        const cands = g.battlefield.filter(x => x.p.types.some(t => (e.what ?? 'creature').includes(t.toLowerCase())) && !x.p.commander && !(e.nontoken && x.token));
        // ("when ~ enters, each player sacrifices a creature" with no other creature of ours: it takes itself)
        if (!cands.length && e.edict && e.when === 'etb' && ctx?.exclude?.p && isCreature(ctx.exclude.p)) return -this.creatureValue(ctx.exclude.p);
        this.valuingSacrifice = true;
        try { return cands.length ? -Math.min(...cands.map(x => this.permanentValue(g, x.p))) : 0; } finally { this.valuingSacrifice = false; }
      }
      case 'sacrificeSelf': {
        if (!ctx.src?.p || this.valuingSacrifice) return 0;
        this.valuingSacrifice = true;
        try { return -this.permanentValue(g, ctx.src.p); } finally { this.valuingSacrifice = false; }
      }
      case 'selfToLibraryTop': return ctx.src?.p ? -Math.min(8, this.permanentValue(g, ctx.src.p) / 3) : -4;
      case 'reorder': return g.reorderedTurn === g.turn ? 0 : 3;   // once a turn is enough: the order doesn't change after that
      case 'shuffleHandGraveyard': return -2 * g.hand.length;   // the cards in hand are given up (the draw that follows counts on its own)
      // a card every end step; an opponent made the monarch draws it instead (what we gain from that is valued on its own:
      // "whenever an opponent becomes the monarch" triggers)
      case 'monarch': return e.who === 'opponent' ? (g.monarch ? -24 : -8) : g.monarch ? 0 : 24;
      case 'noMonarchThisTurn': return 0;
      // a room now (about a small card's worth) and, for the initiative, another one every upkeep while we hold it
      case 'venture': return 6 * (num(e.n) || 1);
      case 'initiative': return g.initiative ? 6 : 20;
      case 'opponentCards': {
        if (!g.opps.length) return 0;
        // only exiled from their library, or a card they lose from their hand: nothing for us to cast (at a table, a card
        // taken from a hand is a card that player won't play)
        if (!e.keep) return g.table ? (e.zone === 'hand' && !e.redraw ? 4 * (e.pick === 'X' ? ctx?.x ?? 1 : num(e.pick) || 1) : 1) : 0;
        const zone = e.zone ?? 'library';
        const zoneOf = o => (zone === 'graveyard' ? o.gy : zone === 'exile' ? o.exile : zone === 'battlefield' ? o.battlefield.filter(c => !c.p.land) : o.hand);
        // a permanent of theirs put onto the battlefield under our control: the best one a zone in sight holds
        if (e.to === 'battlefield' && zone !== 'library') {
          const best = this.bestSteal(g, [...g.opps.flatMap(o => zoneOf(o).filter(c => matchesFilter(e.filter, c.p, { x: ctx?.x }))), ...(e.who === 'any' ? g.gy.filter(c => matchesFilter(e.filter, c.p, { x: ctx?.x })) : [])]);
          return best ? this.permanentValue(g, best.p) * (e.chooser === 'they' ? 0.5 : 1) * (e.who === 'each' ? Math.max(1, g.opps.length) : 1) : 0;
        }
        const per = e.to === 'battlefield' ? 30 : e.free ? 28 : 18;      // an unknown card of theirs: worth about a card drawn, more when free
        if (zone !== 'library' && !g.opps.some(o => zoneOf(o).some(c => matchesFilter(e.filter, c.p)))) return 0;
        // (a whole hand: as many cards as it holds, up to 3; the cards they choose themselves are their least useful ones)
        const all = zone === 'hand' ? Math.max(0, ...g.opps.map(o => o.hand.length)) : (e.look === 'X' ? ctx?.x : num(e.look)) || 1;
        const n = e.keep === 'all' ? Math.min(3, all) : (num(e.keep) || 1) * (e.chooser === 'they' ? 0.5 : 1);
        return per * n * (e.who === 'each' ? Math.max(1, g.opps.length) : e.who === 'all' ? g.opps.length + 1 : 1);
      }
      case 'gainControl': {
        const brief = e.until === 'eot' || e.sticks === false;
        // all of them: of the opponent with the most worth taking, or of every opponent
        if (e.all) {
          const landOk = /\bland\b/.test(e.filter?.type ?? '');
          const worth = o => o.battlefield.filter(c => (!c.p.land || landOk) && matchesFilter(e.filter, c.p, { x: ctx?.x })).reduce((s, c) => s + (brief ? (e.haste && g.inMain && !g.combatDone ? 1.5 * this.briefStealValue(c.p) : 0) : this.permanentValue(g, c.p) + 5), 0);
          const ws = (g.opps ?? []).map(worth);
          return !ws.length ? 0 : e.all === 'each' ? ws.reduce((a, b) => a + b, 0) : Math.max(...ws);
        }
        const best = this.bestSteal(g, g.opps.flatMap(o => o.battlefield.filter(c => (!c.p.land || /\bland\b/.test(e.filter?.type ?? '')) && matchesFilter(e.filter, c.p, { x: ctx.x }))), { brief });
        if (!best) return 0;
        // (n targets: the best one n times, a fair guess; one held until our next turn ends: about half of keeping it)
        const n = e.n === 'X' ? ctx.x ?? 0 : e.n ?? 1;
        if (!brief) return n * (this.permanentValue(g, best.p) + 5) * (e.until === 'nextTurn' ? 0.5 : 1);
        // for one turn: its attack (with haste, before combat: a point of damage as grantHaste counts it); one sacrificed
        // at end of turn is also gone for its owner
        return (e.haste && g.inMain && !g.combatDone ? 1.5 * this.briefStealValue(best.p) : 0) + (e.sticks === false ? 5 : 0);
      }
      // an exchange of control: theirs we take less ours we give (a "may" one is never worse than nothing)
      case 'exchangeControl': {
        if (!g.opps?.length) return 0;
        const ours = e.give === 'self' ? ctx?.src : this.worstToGive(g, g.battlefield.filter(x => !x.token && (!x.p.land || /\bland\b/.test(e.give.filter?.type ?? '')) && matchesFilter(e.give.filter, x.p, { x: ctx?.x })));
        if (!ours && e.give !== 'self') return 0;      // (the source itself, valued before it is cast: about a small creature)
        const landOk = /\bland\b/.test(e.filter?.type ?? '');
        const best = this.bestSteal(g, g.opps.flatMap(o => o.battlefield.filter(c => (!c.p.land || landOk) && (!e.share || !ours || c.p.types.some(t => ours.p.types.includes(t))) && matchesFilter(e.filter, c.p, { x: ctx?.x }))));
        if (!best) return 0;
        const v = this.permanentValue(g, best.p) - (ours ? this.permanentValue(g, ours.p) : 10);
        return e.may ? Math.max(0, v) : v;
      }
      // giving a permanent away: what it was worth to us (a burden, a negative value, makes it a gain)
      case 'giveControl': {
        if (!g.opps?.length) return 0;
        if (e.what === 'self') return (ctx?.src ? -this.permanentValue(g, ctx.src.p) : -10) * (e.to ? 0.3 : 1);      // (to the player with the most: only sometimes an opponent)
        if (e.what === 'allOther') return -g.battlefield.filter(x => x !== ctx?.src && !x.token).reduce((s, x) => s + this.permanentValue(g, x.p), 0);
        const x = this.worstToGive(g, g.battlefield.filter(x => !x.token && (!e.other || x !== ctx?.src) && matchesFilter(e.filter, x.p, { x: ctx?.x })));
        if (!x) return 0;
        const v = -this.permanentValue(g, x.p);
        return e.upTo ? Math.max(0, v) : v;
      }
      // control goes back to the owners: ours that others hold come back, and (each) what we took goes back
      case 'ownersControl': {
        const fits = x => !x.token && matchesFilter(e.filter, x.p);
        const v = g.table?.views.get(g);
        const ours = g.table ? g.table.others(g).flatMap(h => h.battlefield.filter(x => fits(x) && x.card.owner === v)) : g.givenAway.filter(fits);
        const taken = e.who === 'each' ? g.battlefield.filter(x => fits(x) && x.card.owner) : [];
        return ours.reduce((s, x) => s + this.permanentValue(g, x.p), 0) - taken.reduce((s, x) => s + this.permanentValue(g, x.p), 0);
      }
      case 'opponentLibraryToBattlefield': return g.opps.length ? 45 : 0;
      // mana only for spells we don't own: worth it when a card of theirs we may cast still costs mana this turn
      case 'notOwnedMana': {
        const left = g.notOwnedManaTurn === g.turn ? g.notOwnedMana : 0;
        const need = g.borrowed.filter(b => !b.saved && !b.card.p.land && !b.free && b.freeTurn !== g.turn).reduce((s, b) => s + b.card.p.mv, 0);
        return need > left ? 3 * Math.min(num(e.amount) || 1, need - left) : 0;
      }
      case 'castSaved': {
        const best = this.bestBorrow(g, g.borrowed.filter(b => b.saved === ctx.src?.p?.name && !b.card.p.land && freeOption(g, b.card, 'borrowed')).map(b => b.card), { free: true });
        return best ? Math.max(0, this.castValue(g, best)) : 0;
      }
      case 'enterAsCopy': {
        // a clone is worth what it copies (its copiable values with the exceptions) and that card's enter effects
        // ("if you attacked this turn": only then; "mana value up to the mana spent": its own mana value plus X)
        if (e.condition && !conditionMet(g, e.condition, { x: ctx.x ?? 0 })) return 0;
        const ce = e.spentMax ? { ...e, filter: { ...e.filter, maxMv: (ctx?.src?.p?.mv ?? ctx?.exclude?.p?.mv ?? 0) + (ctx.x ?? 0) } } : e;
        const best = this.bestCopy(g, g.copyCandidates ? g.copyCandidates(ce) : g.battlefield.filter(y => matchesFilter(ce.filter, y.p)), ce);
        if (!best) return 0;
        const cp = copyProfile(best, e.mods, { source: ctx?.src?.p });
        const etb = this.effectsValue(g, cp.effects.filter(x => x.when === 'etb'));
        // a copy until end of turn: its enter effects, and a little for the turn it has the copied body
        return e.eot ? etb + 0.2 * this.permanentValue(g, cp) : this.permanentValue(g, cp) + etb;
      }
      // an attack tax: at a table, fewer attacks at us (nothing in goldfish)
      case 'attackTax': return g.table ? 4 * e.n : 0;
      case 'layer': {
        if (e.theirs) return g.table ? 6 : 0;
        if (!g.inMain || g.combatDone || e.power === undefined) return 0;
        const x = e.who === 'self' ? ctx?.src : null;
        if (x && (x.overlays?.length || x.tapped || (x.land && x.arrived === g.turn))) return 0;
        return Math.min(10, 0.6 * e.power + 0.5 * e.keywords.length + (e.gives ? this.effectsValue(g, e.gives, ctx) : 0));
      }
      case 'returnWithCounter': return 8;
      case 'manifest': return 6;
      // a new object as its back face: what the back adds, plus its enter-the-battlefield effects (a saga back: chapter I)
      case 'returnTransformed': { const s = ctx?.src?.p; return s?.back ? Math.max(3, this.permanentValue(g, s.back) - this.permanentValue(g, s) + this.effectsValue(g, s.back.effects.filter(x => x.when === 'etb'))) : 0; }
      // a new object front face up: the front's enter-the-battlefield effects again
      case 'returnFront': { const f = ctx?.src?.card?.p; return f ? this.effectsValue(g, f.effects.filter(x => x.when === 'etb')) : 0; }
      case 'copyOf': {
        const best = e.of === 'subject' ? ctx?.subject : this.bestCopy(g, g.copyCandidates ? g.copyCandidates({ filter: { type: 'creature' }, ...e }) : [...(g.table?.games ?? [g])].flatMap(o => o.creatures()), e);
        return best && ctx?.src ? Math.max(0, (e.eot ? 0.3 : 1) * (this.permanentValue(g, copyProfile(best, e.mods, { source: ctx.src.p })) - this.permanentValue(g, ctx.src.p))) : 0;
      }
      case 'evolve': return 2;
      case 'mentor': case 'training': return 1.5;
      case 'riot': return 2;
      case 'exploit': return 0;
      case 'moveCounters': return e.remove ? 0 : 2;       // moving a counter between our creatures gains nothing
      // (targets: worth the counters they would gain)
      case 'doubleCounters': {
        if (e.target !== 'best') return 3 + this.countersReaders(g);
        const gain = doublingTargets(g, e, ctx ?? {}).reduce((s, y) => s + Object.entries(y.counters).reduce((t, [k, c]) => t + ((e.kind ? k === e.kind : !/^-/.test(k)) ? c : 0), 0), 0);
        return gain ? Math.min(20, 2 * gain) + this.countersReaders(g) : 0;
      }
      case 'amass': return 3 * (Number(e.n) || 1);
      case 'explore': return 4;
      case 'adapt': return ctx?.src && ctx.src.counters?.['+1/+1'] > 0 ? 0 : 3 * (Number(e.n) || 1);
      // (plus what its "when ~ becomes monstrous" triggers do)
      case 'monstrosity': return ctx?.src?.monstrous ? 0 : 3 * (Number(e.n) || 1) + this.effectsValue(g, (ctx?.src?.p.effects ?? []).filter(x => x.when === 'monstrous'), ctx);
      case 'graveyardReplace': return g.table && e.who === 'opponents' ? 4 : 0;
      case 'lifeMod': return 2;
      case 'dieReplace': return e.then ? 6 : g.table && e.who === 'opponents' ? 3 : 0;
      case 'goad': return g.table ? (e.who === 'player' ? 8 : 4) : 0;
      default: return 0;     // mill, sacrifice, none, ...: neutral unless a strategy says otherwise
    }
  }

  effectsValue(g, effects, ctx = {}) {
    // "choose one" / "choose two": the effects without a mode, plus the best mode(s)
    if (effects.some(e => e.mode !== undefined)) {
      const shared = effects.filter(e => e.mode === undefined);
      const n = effects.find(e => e.mode !== undefined).choose ?? 1;
      const modes = [...new Set(effects.filter(e => e.mode !== undefined).map(e => e.mode))];
      const values = modes.map(m => this.effectsValue(g, effects.filter(e => e.mode === m).map(({ mode, choose, ...e }) => e), ctx)).sort((a, b) => b - a);
      return this.effectsValue(g, shared, ctx) + values.slice(0, n).reduce((s, v) => s + Math.max(0, v), 0);
    }
    // "discard your hand, then draw": a refill (genericEffectValue discard)
    if (!ctx.refill && effects.some(e => e.do === 'discard' && e.n === 'hand') && effects.some(e => e.do === 'draw')) ctx = { ...ctx, refill: true };
    // (valued before the die is rolled: its average)
    const die = ctx.roll === undefined && effects.find(e => e.do === 'rollDie');
    if (die) ctx = { ...ctx, expectedRoll: (die.dice ?? 1) * (die.sides + 1) / 2 };
    let v = 0;
    for (const e of withoutReplaced(g, effects, ctx)) {
      if (e.condition && !(e.otherwise) && !conditionMet(g, e.condition, ctx) && !e.condition.creaturesInGraveyardAtLeast) continue;
      v += this.effectValue(g, e, ctx);
    }
    return v;
  }

  // the lasting value of a permanent on the battlefield (mana, triggers each turn, abilities, body)
  // (valuing a permanent can value others - the token it makes, what it steals or copies, and those again: past a few
  // levels deep that counts as nothing, so the valuation always ends)
  permanentValue(g, p, opts) {
    if ((this.valueDepth ?? 0) >= 4) return 0;
    this.valueDepth = (this.valueDepth ?? 0) + 1;
    try { return this.permanentValueOf(g, p, opts); } finally { this.valueDepth--; }
  }
  permanentValueOf(g, p, opts = {}) {
    // a permanent whose mode is chosen as it enters: the best mode's worth (its chosen one, once on the battlefield)
    if (p.entryChoice) {
      const modes = [...new Set(p.effects.filter(e => e.entryMode !== undefined).map(e => e.entryMode))];
      const only = m => ({ ...p, entryChoice: undefined, effects: p.effects.filter(e => e.entryMode === undefined || e.entryMode === m) });
      const chosen = opts.src?.chosenMode;
      return chosen !== undefined ? this.permanentValueOf(g, only(chosen), opts) : Math.max(0, ...modes.map(m => this.permanentValueOf(g, only(m), opts)));
    }
    const { entering = false } = opts;
    let v = 0;
    // a Class counts at level 1 (as it enters), plus a little for the levels it can still gain
    if (!p.levelBase && p.effects.some(e => e.do === 'levelUp')) {
      v += p.effects.filter(e => e.do === 'levelUp').length;
      p = g.levelProfile ? g.levelProfile(p, 1) : p;
    }
    if (p.mana) {
      const amount = p.mana.perCount ? Math.max(1, countOf(g, p.mana.perCount, {})) : p.mana.amount;
      const net = amount - (p.mana.cost ? costMv(p.mana.cost) : 0);
      v += p.mana.noUntap || p.mana.oneShot ? 10 * p.mana.amount : this.rampValue(g, Math.max(0, net));
      // a mana source that gives more mana right away than it cost
      if (entering && !p.mana.sick && !p.mana.cost && p.mana.amount > p.mv && !p.mana.noUntap) v += 100;
    }
    const repeating = p.effects.filter(e => ['upkeep', 'drawStep', 'mainPhase', 'postcombatMain', 'combat', 'attack', 'combatDamage', 'selfTapped', 'youTapped', 'youAttack', 'youCombatDamage', 'endStep', 'landfall', 'equippedAttack', 'attachedCombatDamage', 'damagesCreature', 'dealtDamage'].includes(e.when));
    // (a lasting ability under a condition that doesn't hold now - "if you control three or more artifacts", "as long as
    // ~ is equipped" - counts half: it may hold later; a replacing "instead" pair stays as it is)
    const later = e => e.condition && !e.otherwise && !e.replacesPrevious && !conditionMet(g, e.condition, { src: opts?.src });
    v += 1.5 * (this.effectsValue(g, repeating.filter(e => !later(e))) + 0.5 * this.effectsValue(g, repeating.filter(later).map(({ condition, ...e }) => e)));
    const half = e => (later(e) ? 0.5 : 1);
    // triggers on our own actions: as often as this deck does the thing
    for (const e of p.effects.filter(e => EVENT_RATE[e.when] !== undefined)) v += 1.5 * this.eventRate(e) * half(e) * this.effectValue(g, e);
    // triggers on what the opponents do: per turn cycle, all of them together (a filter on their spell: about half);
    // nothing in a goldfish game without simulated opponents, where they never act
    // (a condition, "if that player has two or fewer cards in hand": the share of opponents it holds for now)
    if (g.opps?.length) for (const e of p.effects.filter(e => OPP_EVENT_RATE[e.when] !== undefined)) {
      const share = e.condition ? g.opps.filter(o => conditionMet(g, e.condition, { opp: o })).length / g.opps.length : 1;
      const { nth, ...filter } = e.on ?? {};
      const rate = nth ? OPP_NTH_RATE[nth] ?? 0 : OPP_EVENT_RATE[e.when];
      // (the opponents' half of a symmetric step trigger, "at the beginning of each player's draw step, that player draws
      // an additional card": what it gives them doesn't count against the card, which is valued by its own half)
      const own = (e.when === 'opponentUpkeep' || e.when === 'opponentDrawStep') && e.who === 'that' && MOVE_KINDS.has(e.do);
      v += 1.5 * rate * (Object.keys(filter).length ? 0.5 : 1) * (e.tax !== undefined ? OPP_TAX_SHARE : 1) * share * (own ? Math.max(0, this.effectValue(g, e)) : this.effectValue(g, e));
    }
    const activated = p.effects.filter(e => e.when === 'activated');
    if (activated.length) v += Math.min(30, 0.5 * activated.reduce((s, e) => s + half(e) * this.effectValue(g, e), 0));
    // (its own anthem halves itself: effectValue)
    v += p.effects.filter(e => e.when === 'static').reduce((s, e) => s + (e.do === 'anthem' && e.on?.self ? 1 : half(e)) * this.effectValue(g, e), 0);
    const loyalty = p.effects.filter(e => e.when === 'loyalty');
    if (loyalty.length) v += 1.5 * Math.max(...loyalty.map(e => (e.do === 'addMana' ? 6 * (e.amount || 0) : this.effectValue(g, e))));
    v += p.effects.filter(e => e.when === 'landTapped').reduce((s, e) => s + this.effectValue(g, e), 0);
    // saga chapters after the first (chapter I is its enter-the-battlefield effect): each one once, in a later turn
    v += 0.8 * p.effects.filter(e => e.when?.startsWith('saga:')).reduce((s, e) => s + e.when.slice(5).split(',').length * this.effectValue(g, e), 0);
    v += this.sum('permanentBonus', g, p);
    if (isCreature(p)) v += this.weight.board * this.creatureValue(p);
    // an aura that turns another player's creature into something harmless or holds it down: removal, at a table (one
    // that only keeps it from untapping or from blocking: half)
    if ((p.auraLayer || p.auraHarm) && g.table) v += (p.auraLayer || p.auraHarm.lose || p.auraHarm.keywords.includes("can't attack") ? 1 : 0.5)
      * Math.min(30, Math.max(0, ...g.table.others(g).flatMap(o => o.creatures()).map(y => 2 * y.ctl.powerOf(y) + (y.p.commander ? 10 : 0))));
    // a battle at a table: its back face, once it is defeated (in goldfish nobody protects it, so it never flips)
    if (p.types.includes('Battle') && p.back && g.table) v += 0.4 * this.permanentValue(g, p.back);
    else if (!v && isPermanent(p) && p.effects.some(e => e.when !== 'etb')) v += 3;   // something on the battlefield that may matter later
    return v;
  }

  // echo: pay to keep this permanent, or let it go? Keeping it is worth its value without its enter effects (done
  // already), minus what its dies triggers would give; paying costs the best spell in hand the mana can then no longer
  // cast, the discarded card, or the sacrificed lands.
  payEcho(g, x, echo) {
    const p = { ...x.p, effects: x.p.effects.filter(e => e.when !== 'etb') };
    const keep = this.permanentValue(g, p) - this.effectsValue(g, x.p.effects.filter(e => e.when === 'dies'), { src: x });
    if (keep <= 0) return false;
    if (echo.discard) return g.hand.length >= echo.discard && keep + this.discardValue(g, echo.discard) > 0;
    if (echo.sacrifice) return g.canSacrifice(echo.sacrifice, echo.n) && keep > g.sacrificeCost(echo.sacrifice, echo.n, x);
    const pool = buildPool(g);
    if (!pay(g, pool, echo, { dry: true })) return false;
    const rest = [...pool];
    pay(g, rest, echo, { virtual: true });
    const costOf = c => { const k = g.reducedCost(c.p, c.p.cost); return g.commandZone.includes(c) ? { ...k, generic: (k.generic ?? 0) + g.commanderTax(c) } : k; };
    const fits = (units, c) => pay(g, [...units], costOf(c), { dry: true, forCommander: !!c.p.commander, forCard: c.p });
    const spells = [...g.hand, ...g.commandZone].filter(c => !c.p.land && c.p.cost);
    const lost = Math.max(0, ...spells.filter(c => fits(pool, c) && !fits(rest, c)).map(c => this.castValue(g, c)));
    return keep >= lost;
  }

  // cumulative upkeep paid in life: worth keeping, and the life left stays above a safe margin
  payCumulativeLife(g, x, life) {
    const p = { ...x.p, effects: x.p.effects.filter(e => e.when !== 'etb') };
    return this.permanentValue(g, p) > 0 && g.life - life > 10;
  }

  // delve: which graveyard cards to exile first (the ones least worth keeping in the graveyard)
  delveOrder(g, cards) { return cards.slice().sort((a, b) => this.discardGain(g, a) - this.discardGain(g, b)); }

  // permanents that do something with counters being put on things (a rough bonus for counter effects)
  // "put a +1/+1 counter on target creature. It gains trample until end of turn": the keywords on this turn's attack (before
  // combat), on the attacker that gains the most (each: all of them); "untap it" lets a tapped one attack
  countersGainsValue(g, e, ctx) {
    if (!e.gains?.length && !e.untap && !e.haste) return 0;
    if (!g.inMain || g.combatDone) return 0;
    const cands = g.creatures().filter(y => (e.which ? matchesEvent(e.which, y.p, { x: y, src: ctx?.src }) : matchesFilter(e.filter, y.p)) && !y.p.keywords.includes('defender'));
    const vals = cands.map(y => {
      const able = (!y.tapped || e.untap) && (!y.sick || e.haste || g.keywordsOf(y).includes('haste'));
      if (!able) return 0;
      const has = g.keywordsOf(y), power = Math.max(0, g.powerOf(y) + (e.kind === '+1/+1' ? Number(e.n) || 1 : 0));
      let v = (y.tapped && e.untap) || (y.sick && e.haste) ? 0.6 * power : 0;
      for (const k of (e.gains ?? []).filter(k => !has.includes(k)))
        v += EVASION.includes(k) ? 0.5 * power : k === 'lifelink' ? 0.3 * power : PROTECTION.includes(k) || k.startsWith('protection:') ? 1 : 0;
      return v;
    }).sort((a, b) => b - a);
    return Math.min(10, e.target === 'each' ? vals.reduce((a, b) => a + b, 0) : vals.slice(0, e.count ?? 1).reduce((a, b) => a + b, 0));
  }

  countersReaders(g) { return 4 * g.battlefield.filter(y => y.p.effects.some(e => e.when === 'countersPut')).length; }
  // which permanent gets the counters: one that reads them, else the best creature
  // (counters that shrink it, when they must go on one of ours: the creature worth the least)
  bestCounterTarget(g, cands, kind) {
    if (/^-/.test(kind)) return cands.filter(y => y.p.types.includes('Creature')).sort((a, b) => this.permanentValue(g, a.p) - this.permanentValue(g, b.p))[0] ?? null;
    return cands.find(y => y.p.effects.some(e => e.removeCounter?.kind === kind || e.when === 'countersPut' || y.p.mana?.perCounter === kind))
      ?? cands.filter(y => y.p.types.includes('Creature')).sort((a, b) => this.permanentValue(g, b.p) - this.permanentValue(g, a.p))[0] ?? cands[0] ?? null;
  }

  // "distribute N counters among ...": one on each target while something of ours rewards more creatures with counters (an
  // ability of "creatures with a counter on them", one more counter each time counters are put), else all on the best one
  divideCounters(g, targets, n) {
    const spread = g.battlefield.some(y => y.p.effects.some(e => (e.do === 'counterModifier' && e.plus) || e.on?.counter || e.which?.counter || e.n?.withCounter || e.when === 'countersPut' && !e.on?.self));
    const on = targets.slice(0, spread ? n : 1);
    return new Map(on.map((y, i) => [y, i ? 1 : n - on.length + 1]));
  }
  // fabricate, endure: the counters on the creature rather than the tokens? (a token is a body of its own; counters are
  // worth more on a creature that gets through or while something reads counters)
  countersOver(g, x, n, tokens, ctx) {
    const evasive = isCreature(x.p) && g.keywordsOf(x).some(k => EVASION.includes(k) || k === 'lifelink' || k === 'double strike');
    const readers = this.countersReaders(g) + 3 * g.battlefield.filter(y => y.p.effects.some(e => e.on?.counter || e.which?.counter || e.n?.withCounter || e.do === 'counterModifier')).length;
    return (evasive ? 3 : 2) * n + readers > this.effectValue(g, tokens, ctx);
  }

  tokenValue(g, p) {
    const body = isCreature(p) ? this.weight.board * (3 + 2 * Math.min(6, Number(p.power) || 0)) : 2;
    // (a token whose own effects make more of it - "create a token that's a copy of ~" - would value itself forever)
    if ((this.tokenDepth ?? 0) >= 2) return body;
    this.tokenDepth = (this.tokenDepth ?? 0) + 1;
    try { return this.permanentValue(g, p) + body; } finally { this.tokenDepth--; }
  }

  // how often per turn an event trigger fires in this deck: the share of the deck's cards that match its filter,
  // times how many such things happen in a turn (EVENT_RATE)
  eventRate(e) {
    const key = `${e.when}|${JSON.stringify(e.on ?? {})}`;
    if (!this.eventRates.has(key)) {
      const pool = e.when === 'youCast' ? this.deck.filter(p => !p.land) : this.deck;
      const n = pool.reduce((s, p) => s + p.qty, 0) || 1;
      const share = ['youCast', 'permanentEnters', 'creatureDies', 'youAttack', 'youCombatDamageEach'].includes(e.when)
        ? pool.filter(p => matchesEvent(e.on, p, { chosenType: this.chosenType }) && (e.when !== 'permanentEnters' || isPermanent(p))).reduce((s, p) => s + p.qty, 0) / n : 1;
      const nth = e.on?.nth ? 1 / e.on.nth : 1;
      // creature tokens enter (and die) too: per turn, the share of the deck that makes matching tokens times how many
      const tokens = ['permanentEnters', 'creatureDies', 'youAttack', 'youCombatDamageEach'].includes(e.when)
        ? this.tokenMakers.filter(t => matchesEvent(e.on, { ...t.token, token: true }, { chosenType: this.chosenType })).reduce((s, t) => s + t.weight, 0) / n : 0;
      this.eventRates.set(key, EVENT_RATE[e.when] * share * nth + 0.5 * tokens);
    }
    return this.eventRates.get(key);
  }

  // what the triggers on the battlefield add when this card is cast and (for a permanent) enters
  triggerValue(g, card) {
    const p = card.p;
    let v = 0;
    for (const y of g.battlefield) {
      const fire = y.p.effects.filter(e => (e.when === 'youCast' || (e.when === 'permanentEnters' && isPermanent(p) && !p.land))
        && matchesEvent(e.on, p, { nth: e.on?.nth ? (g.spellsThisTurn ?? 0) + 1 : null, chosenType: this.chosenType, kindNth: on => g.castsThisTurn().filter(q => matchesEvent(on, q)).length + 1 }));
      if (fire.length) v += this.effectsValue(g, fire, { src: y });
    }
    return v;
  }

  // "choose one" / "choose two": the modes to use, best first (as many as the card lets you choose)
  bestModes(g, effects, ctx = {}) {
    const n = effects.find(e => e.mode !== undefined)?.choose ?? 1;
    const modes = [...new Set(effects.filter(e => e.mode !== undefined).map(e => e.mode))];
    const value = m => this.effectsValue(g, effects.filter(e => e.mode === m).map(({ mode, choose, ...e }) => e), ctx);
    return modes.map(m => [m, value(m)]).sort((a, b) => b[1] - a[1]).slice(0, n).map(([m]) => m);
  }

  // ---------- opponents' cards ----------
  // the opponent to take from: the one with the most cards in that zone
  chooseOpponent(g, zone) {
    const size = o => (zone === 'graveyard' ? o.gy : zone === 'hand' ? o.hand : zone === 'battlefield' ? o.battlefield : o.lib).length;
    return g.opps.reduce((a, b) => (size(b) > size(a) ? b : a));
  }
  // which of their cards to keep for casting: the most valuable one we could use
  bestBorrow(g, cards, e) {
    let best = null, bv = -Infinity;
    for (const c of cards) {
      const v = c.p.land ? (e.play ? 10 : -1) : this.castValue(g, c) - (e.free ? 0 : 2 * c.p.mv);
      if (v > bv) { bv = v; best = c; }
    }
    return best;
  }
  // which of their permanents to take: the most valuable one
  // a creature of theirs for one turn: its attack (a defender doesn't attack)
  briefStealValue(p) {
    if (!isCreature(p) || p.keywords.includes('defender')) return 0;
    return Math.max(0, Number(p.power) || 0) + (p.keywords.some(k => ['flying', 'trample', 'menace'].includes(k)) ? 0.5 : 0);
  }
  // brief: only for this turn (until end of turn, or sacrificed at its end): the creature that hits hardest
  bestSteal(g, cards, { brief = false } = {}) {
    // (valuing a steal effect values what it would take; when that is another steal effect, once deep is enough)
    if ((this.stealDepth ?? 0) >= 2) return null;
    this.stealDepth = (this.stealDepth ?? 0) + 1;
    try {
      let best = null, bv = 0;
      for (const c of cards) { const v = brief ? this.briefStealValue(c.p) : this.permanentValue(g, c.p); if (v > bv) { bv = v; best = c; } }
      return best;
    } finally { this.stealDepth--; }
  }

  // the permanent of ours we miss least when another player gains control of it (giveControl)
  worstToGive(g, perms) {
    let worst = null, wv = Infinity;
    for (const x of perms) { const v = this.permanentValue(g, x.p) + (x.p.commander ? 100 : 0); if (v < wv) { wv = v; worst = x; } }
    return worst;
  }

  // the best permanent to copy: the most valuable one that the legend rule doesn't make useless
  // (e: the copy effect: a copy that isn't legendary may copy a legendary one; one that copies lands may take a land)
  bestCopy(g, perms, e = null) {
    let best = null, bv = 0;
    const legendOk = !!e?.mods?.nonlegendary, landOk = /\bland\b/.test(e?.filter?.type ?? '');
    for (const y of perms) {
      // not legendary (legend rule), not a land, and not a clone that found nothing to copy
      if ((y.p.legendary && !legendOk) || ((y.land || y.p.types.includes('Land')) && !landOk) || y.p.effects.some(x => x.do === 'enterAsCopy')) continue;
      const p = copyProfile(y, e?.mods);
      const v = this.permanentValue(g, p) + 8 * p.effects.filter(x => x.when === 'etb' && x.do !== 'none').length + (landOk && (y.land || p.types.includes('Land')) ? 1 : 0);   // (a land that copies a land: any land beats none)
      if (v > bv) { bv = v; best = y; }
    }
    return best;
  }

  // value of casting a card (or the commander) now
  castValue(g, card, { from = 'hand', x = 0 } = {}) {
    const p = card.p;
    if (p.legendary && isPermanent(p) && g.battlefield.some(y => y.p.name === p.name)) return 0;   // legend rule: one would go right away
    const role = this.cardRole[p.name];
    if (role === 'hold') return 0;
    if (diesOnArrival(p)) return 0;                      // a 0/0 with nothing to become
    // an aura that boosts a creature: only with a creature of ours to enchant, worth its power on that attacker
    if (p.auraBoost) {
      const best = g.creatures().filter(c => !p.enchantWhich || matchesEvent(p.enchantWhich, c.p, { x: c })).map(c => this.equipValue(g, card, c)).sort((a, b) => b - a)[0];
      if (best === undefined) return 0;
    }
    if (nothingToEnchant(g, p)) return 0;
    if (noReanimateTarget(g, p, x)) return 0;
    // a counterspell needs a spell on the stack: in our own turn there is none (opponents act in their turns)
    if (p.roles.includes('counter') && !isPermanent(p) && p.modal !== 'one') return 0;   // (a modal spell may have another mode)
    const ctx = { x, fromGraveyard: from === 'graveyard', exclude: card };
    let v = this.effectsValue(g, p.effects.filter(e => e.when === 'cast'), ctx);
    // at a table: removal and wipes are worth what they take away (only a real threat: src/engine/interact.js)
    if (g.table && p.interact) v += interactValue(g, p, isPermanent(p) ? 'etb' : 'resolve', null, { x, src: card });
    if (p.auraBoost) v += 2 * Math.max(0, ...g.creatures().filter(c => !p.enchantWhich || matchesEvent(p.enchantWhich, c.p, { x: c })).map(c => this.equipValue(g, card, c)));
    if (p.effects.some(e => e.do === 'enterAsCopy')) {
      v += this.effectsValue(g, p.effects.filter(e => e.do === 'enterAsCopy'), ctx);
    } else if (isPermanent(p)) {
      v += this.permanentValue(g, p, { entering: true });
      v += this.effectsValue(g, p.effects.filter(e => e.when === 'etb'), ctx);
      // ("when ~ enters, sacrifice it unless it escaped": cast from hand only its other effects are left)
      if (from !== 'graveyard' && p.effects.some(e => e.condition?.notEscaped)) v -= this.permanentValue(g, p, { entering: true });
    } else {
      v += this.effectsValue(g, p.effects.filter(e => e.when === 'resolve'), ctx);
      if (!g.table) v += this.effectsValue(g, faceEffects(p), ctx);      // "any target" alone: damage to an opponent
    }
    if (role === 'priority') v += 40;
    // a key card that isn't a creature (creatures count it in their value) and isn't interaction to hold
    if (this.isKey(p) && !isCreature(p) && !p.roles.some(r => HELD_ROLES.includes(r))) v += 30;
    if (p.commander) v += this.commanderBonusAt(g);
    if (p.keywords.includes('cascade')) v += 25;
    if (p.keywords.includes('storm')) v += 10 * (g.spellsThisTurn ?? 0) * this.effectsValue(g, p.effects.filter(e => e.when === 'resolve')) / Math.max(1, this.effectsValue(g, p.effects.filter(e => e.when === 'resolve')));
    v += this.triggerValue(g, card);
    return v + this.sum('castBonus', g, card);
  }

  // with nothing better to do, a permanent whose effect isn't simulated still goes onto the battlefield (equipment,
  // anthems, cost reducers): a player wouldn't keep it in hand. Interaction and cards to hold stay in hand.
  deployable(g, card) {
    const p = card.p;
    if (!isPermanent(p) || p.land || diesOnArrival(p)) return false;
    if (this.cardRole[p.name] === 'hold' || p.roles.some(r => HELD_ROLES.includes(r))) return false;
    if (p.legendary && g.battlefield.some(y => y.p.name === p.name)) return false;
    if (nothingToEnchant(g, p)) return false;
    return !p.cost.X;
  }

  // ---------- discarding, surveil, keeping cards ----------
  // > 0: better in the graveyard than in hand; < 0: we lose something
  discardGain(g, c) {
    const p = c.p;
    const role = this.cardRole[p.name];
    if (role === 'keep' || role === 'priority') return -100;
    if (role === 'discard') return 40;
    const strategy = this.ask('discardGain', g, c);
    if (strategy !== undefined) return strategy;
    // madness: discarding it is how it gets cast cheaply
    if (p.alt.madness && !this.valuingMadness && pay(g, g.pool ?? [], p.alt.madness, { dry: true })) {
      this.valuingMadness = true;      // casting it may discard again
      try { return 10 + this.castValue(g, c); } finally { this.valuingMadness = false; }
    }
    if (p.land) {
      const lands = g.lands().length + g.hand.filter(h => h.p.land).length;
      return lands >= 7 ? 15 : lands >= 6 ? 5 : lands >= 5 ? -10 : -40;
    }
    // cards that do something from the graveyard (flashback, "as long as this card is in your graveyard")
    if (p.alt.flashback || p.outOfScope.some(o => /in your graveyard/.test(o.text))) return 15;
    if (p.mana || p.roles.includes('ramp')) return g.turn >= 6 ? 0 : -30;
    if (worksInGraveyard(p)) return 5;
    if (p.roles.some(r => HELD_ROLES.includes(r))) return -8;
    return -10;
  }

  worstCards(g, n, exclude) {
    return g.hand.filter(c => c !== exclude).map(c => ({ c, s: this.discardGain(g, c) }))
      .sort((a, b) => b.s - a.s).slice(0, n).map(x => x.c);
  }

  discardValue(g, n, exclude) {
    return this.worstCards(g, n, exclude).reduce((s, c) => s + this.discardGain(g, c), 0) - 3 * Math.max(0, n - g.hand.length);
  }

  // surveil (to: 'graveyard') or scry (to: 'bottom'): keep the cards we need, the rest goes away
  surveil(g, n, to) {
    const seen = g.lib.splice(0, n);
    const keep = [];
    for (const c of seen) {
      if (this.discardGain(g, c) < -12) keep.push(c);
      else if (to === 'graveyard') g.gy.push(c); else g.lib.push(c);
    }
    g.lib.unshift(...keep);
    g.log(`${to === 'graveyard' ? 'surveil' : 'scry'} ${n}: keep ${g.names(keep)}, ${to === 'graveyard' ? 'graveyard' : 'bottom'} ${g.names(seen.filter(c => !keep.includes(c)))}`);
  }

  // a look at the top cards, by what the library holds: per pick the cards it can expect to find among those seen (with a
  // filter, the chance that one of them matches), worth what the zone they go to gives
  digValue(g, e, ctx) {
    const lib = g.lib.length;
    let left = Math.min(digLook(g, e, ctx), lib), v = 0;
    const seen = left;
    for (const pick of [e, ...(e.also ?? [])]) {
      if (left <= 0) break;
      const k = pick.take === 'all' ? left : pick.take === 'half' ? Math.floor(seen / 2) : pick.take === 'X' ? ctx.x ?? 0
        : typeof pick.take === 'object' ? countOf(g, pick.take, ctx) : num(pick.take ?? 1);
      const match = g.lib.filter(c => matchesFilter(pick.filter, c.p, { x: ctx.x, chosenType: this.chosenType ?? null }));
      const p = match.length / lib;
      const found = k === 1 ? 1 - (1 - p) ** left : Math.min(k, left * p);
      const land = match.length && match.filter(c => c.p.land).length / match.length > 0.5;
      const per = { battlefield: land ? this.rampValue(g, 1) : 15, impulse: 6, libraryTop: 2 }[pick.to] ?? (pick.to ? 0 : 8);
      v += found * per;
      left -= Math.min(k, left);
    }
    return v;
  }

  bestCard(g, cards) {
    let best = null, bv = -Infinity;
    for (const c of cards) {
      const v = -this.discardGain(g, c) + (c.p.mv <= g.manaEstimate() + 1 ? 10 : 0);
      if (v > bv) { bv = v; best = c; }
    }
    return best;
  }

  chooseTutor(g, filter, to, x) {
    const cands = g.lib.filter(c => matchesFilter(filter, c.p, { x }));
    if (!cands.length) return null;
    const strategy = this.ask('chooseTutor', g, cands, to);
    if (strategy) return strategy;
    if (to === 'graveyard') return cands.reduce((a, b) => (this.discardGain(g, b) > this.discardGain(g, a) ? b : a));   // what is best in the graveyard
    if (to === 'battlefield') return this.bestTarget(g, cands.filter(c => isCreature(c.p))) ?? this.bestCard(g, cands);
    // to hand / top: a land when short, else what this hand can use soonest
    const lands = g.lands().length + g.hand.filter(c => c.p.land).length;
    if (lands < 4) { const land = cands.find(c => c.p.land); if (land) return land; }
    return this.bestCard(g, cands.filter(c => !c.p.land)) ?? cands[0];
  }

  // a basic land of the color we have the fewest sources of; on a tie, the color the commander and the hand ask for most
  chooseBasic(g, e, sameType = null) {
    const options = fetchable(g, e).filter(c => !sameType || c.p.subtypes.includes(sameType));
    if (!options.length) return null;
    const have = {};
    for (const x of g.lands()) for (const c of x.land.produces ?? []) have[c] = (have[c] ?? 0) + 1;
    const demand = {};
    for (const c of [...g.commandZone, ...g.hand.filter(h => !h.p.land)]) {
      for (const k of Object.keys(BASIC_NAMES)) demand[k] = (demand[k] ?? 0) + (c.p.cost[k] ?? 0) * (c.p.commander ? 2 : 1);
      for (const h of c.p.cost.hybrid ?? []) for (const k of h.split('/')) if (BASIC_NAMES[k]) demand[k] = (demand[k] ?? 0) + 0.5;
    }
    const colorOf = c => Object.keys(BASIC_NAMES).find(k => c.p.land.produces?.includes(k)) ?? 'C';
    const score = c => 10 * (have[colorOf(c)] ?? 0) - (demand[colorOf(c)] ?? 0);
    return options.slice().sort((a, b) => score(a) - score(b))[0];
  }

  // where an aura of ours goes (rule 303.4): a creature by what its boost is worth there, then by the attacker it rides
  // ("whenever enchanted creature deals damage to an opponent"; a commander first: it stays); a land or another
  // permanent by what it is worth to us
  attachValue(g, x, c) {
    if (!isCreature(c.p)) return Math.min(20, this.permanentValue(g, c.p) / 3) + (c.tapped ? 0 : 0.5);
    const evasive = g.keywordsOf(c).some(k => EVASION.includes(k)) ? 1 : 0;
    return this.equipValue(g, x, c) + 0.3 * Math.max(0, g.powerOf(c)) + evasive + (c.p.commander ? 2 : 0) - (c.p.keywords.includes('defender') ? 2 : 0);
  }

  // attach x to creature c: what x is worth on c minus what it is worth where it is now (attachWorth on both, measured
  // with x on neither), so an Aura or Equipment moves only to a creature that gains more than its bearer loses
  equipValue(g, x, c) {
    const on = x.equippedTo && x.equippedTo !== c && g.battlefield.includes(x.equippedTo) ? x.equippedTo : null;
    const was = x.equippedTo;
    if (was) x.equippedTo = null;
    try {
      return this.attachWorth(g, x, c) - (on ? this.attachWorth(g, x, on) : 0);
    } finally { if (was) x.equippedTo = was; }
  }

  // what Aura or Equipment x (not attached to anything while this is measured) is worth on creature c of ours:
  // - a death trigger worth more than the creature (a clamp on a 1/1): that, and nothing else
  // - haste for a creature that arrived this turn and has no haste of its own: it can tap for mana, use a tap ability, or
  //   attack now (its power and its own attack and combat-damage triggers)
  // - power on an attacker: half a point per turn, twice on a double striker, plus what each point adds to its own
  //   combat-damage triggers that count the damage ("create that many"); as much again when it can attack this turn
  // - keywords it doesn't have: evasion or double strike about half its power, lifelink a third, protection a point
  // - toughness: a little, more on a commander
  // - x's own triggers when the creature attacks or deals combat damage: their worth when it can attack this turn, a
  //   third later; the mana a combat-damage trigger gives back this turn (Game.combatManaOf)
  // - a token copy of the creature each turn: a third of the copy's worth
  attachWorth(g, x, c) {
    // (an attach valued inside another one's triggers, deeper than one step: nothing, so valuations can't recurse)
    if ((this.attachDepth ?? 0) > 1) return 0;
    this.attachDepth = (this.attachDepth ?? 0) + 1;
    try { return this.attachWorthOnce(g, x, c); } finally { this.attachDepth--; }
  }
  attachWorthOnce(g, x, c) {
    // (with the parts that hold on c: "as long as equipped creature is legendary, it has hexproof")
    const parts = g.attachedParts(x, c);
    const b = { ...(x.p.equipBoost ?? {}), power: g.boost(x, 'power', c), toughness: g.boost(x, 'toughness', c),
      haste: !!x.p.equipBoost?.haste || parts.some(part => part.haste), keywords: [...(x.p.equipBoost?.keywords ?? []), ...parts.flatMap(part => part.keywords ?? [])] };
    const dies = x.p.effects.filter(e => e.when === 'attachedDies');
    if (dies.length && g.toughnessOf(c) + (b.toughness ?? 0) <= 0) return this.effectsValue(g, dies) - Math.min(20, this.creatureValue(c.p));
    const has = g.keywordsOf(c);
    const defender = has.includes('defender');
    const tapAbility = c.p.effects.some(e => e.when === 'activated' && e.tap && !(g.tapOtherShort && g.tapOtherShort(c, e)));
    const fighter = !defender && !c.p.mana && !c.p.tapMana && !tapAbility;
    // (summoning-sick: it arrived this turn without haste, or only has haste from x)
    const needsHaste = (c.sick || (c.hasteBy === x && c.arrived === g.turn)) && !has.includes('haste') && !(g.staticHaste && g.staticHaste(c.p));
    const preCombat = g.inMain && !g.combatDone && !g.instantSpeed;
    const attacksNow = fighter && preCombat && !c.tapped && (!needsHaste || b.haste);
    // (not a trigger that attaches Equipment itself: that is an attach choice of its own, and valuing it here recurses)
    const own = when => c.p.effects.filter(e => e.when === when && e.do !== 'attach');
    const scaling = own('combatDamage').filter(e => e.n?.count === 'eventAmount' || e.amount?.count === 'eventAmount');
    const perPoint = scaling.length ? Math.max(0, Math.min(5, this.effectsValue(g, scaling, { src: c, amount: 1 }))) : 0;
    const trig = Math.min(20, Math.max(0, this.effectsValue(g, own('attack'), { src: c })) + Math.max(0, this.effectsValue(g, own('combatDamage'), { src: c, amount: Math.max(1, g.powerOf(c)) })));
    const power = Math.max(0, g.powerOf(c));
    let v = 0;
    if (b.haste && needsHaste && !c.tapped)
      v += c.p.mana ? this.rampValue(g, c.p.mana.amount ?? 1) : tapAbility ? 5
        : preCombat && fighter ? 1.5 * Math.max(0, power + (b.power ?? 0)) + trig : 0;
    if ((b.power ?? 0) > 0 && fighter) {
      const per = 0.5 * ((has.includes('double strike') || b.keywords.includes('double strike')) ? 2 : 1) + perPoint;
      v += b.power * per * (attacksNow ? 2 : 1);
    }
    if (!defender && !c.p.mana) for (const k of b.keywords.filter(k => !has.includes(k)))
      v += EVASION.includes(k) ? 0.5 * (power + (b.power ?? 0)) * (1 + (k === 'double strike' ? 2 * perPoint : 0)) : k === 'lifelink' ? 0.3 * power : PROTECTION.includes(k) || k.startsWith('protection:') ? 1 : 0;
    if ((b.toughness ?? 0) > 0) v += Math.min(3, 0.2 * b.toughness) * (c.p.commander ? 2 : 1);
    const gear = x.p.effects.filter(e => ['equippedAttack', 'attachedCombatDamage', 'attachedAnyCombatDamage'].includes(e.when));
    if (gear.length && fighter) v += Math.max(0, Math.min(20, this.effectsValue(g, gear, { src: x, subject: c }))) * (attacksNow ? 1 : 1 / 3);
    // it copies the creature it is attached to ("create a token that's a copy of equipped creature")
    const copies = x.p.effects.filter(e => e.do === 'createTokenCopy' && e.of === 'attached');
    // (a legendary one only when the copy isn't legendary: the legend rule)
    if (copies.length && (!c.p.legendary || copies[0].mods?.nonlegendary))
      v += copies.length * Math.min(20, this.permanentValue(g, copyProfile(c, copies[0].mods)) / 3);
    if (g.combatManaOf) v += 2 * g.combatManaOf(x, c);
    return v;
  }

  // A zone move by other players (effects.js move, `who`), for the players the engine moves (movePlayers), each with
  // their own amount: their hand for "discards their hand", their own count for "that many", the greatest hand for "the
  // greatest number of cards a player discarded". Our part is the kind's own value. What an opponent gains or loses
  // counts only through what it makes our permanents do ("whenever an opponent draws a card, ...": drawPayoff): in a
  // goldfish game the opponents never use their cards against us. At a table they do, and a card is worth something to
  // its owner in each zone (ZONE_WORTH).
  playersMove(g, e, ctx) {
    if (!g.opps) return this.effectValue(g, { ...e, who: 'self' }, ctx);
    const from = e.do === 'draw' || e.do === 'mill' ? 'library' : e.do === 'discard' || e.do === 'putBack' ? 'hand' : e.from;
    const to = e.do === 'draw' ? 'hand' : e.do === 'mill' || e.do === 'discard' ? 'graveyard' : e.do === 'putBack' ? 'libraryTop' : e.to;
    // (an opponent's own trigger valued ahead, "at the beginning of each opponent's draw step, that player draws": one of them)
    const alive = g.opps.filter(o => !g.table || g.table.alive(o.seat ?? o));
    if (e.who === 'that' && ctx.opp === undefined && e.when?.startsWith('opponent') && alive.length) ctx = { ...ctx, opp: alive[0] };
    const players = movePlayers(g, { ...e, from }, ctx);
    const handOf = p => (p === g ? g.hand.filter(c => c !== ctx.exclude && c !== ctx.src).length : (p.seat ?? p).hand?.length ?? 0);
    const most = Math.max(0, ...players.map(handOf));
    const amount = p => (e.n === 'hand' ? handOf(p) : e.n === 'thatMany' ? Math.max(0, handOf(p) + (e.plus ?? 0)) : e.n === 'mostDiscarded' ? most
      : e.n === 'X' ? num(ctx.x) : e.n === 'variable' ? 0 : e.n === 'all' ? 10 : num(e.n));
    const event = e.do === 'draw' ? 'opponentDraw' : from === 'hand' && to === 'graveyard' ? 'opponentDiscard' : null;
    const theirs = o => {
      const k = from === 'hand' ? Math.min(amount(o), handOf(o)) : amount(o);
      return (event ? this.drawPayoff(g, event, k, { opp: o }) : 0) - (g.table ? k * ((ZONE_WORTH[to] ?? 0) - (ZONE_WORTH[from] ?? 0)) : 0);
    };
    return players.reduce((s, p) => s + (p === g ? this.effectValue(g, { ...e, who: 'self', n: e.n === 'mostDiscarded' ? most : e.n }, ctx) : theirs(p)), 0);
  }

  // what our permanents do when a player draws or discards k cards (when: youDraw, youDiscard, opponentDraw,
  // opponentDiscard; opp: the opponent): each trigger once per card (one with a filter, half; "the second card each
  // turn", at most once and half)
  drawPayoff(g, when, k, { opp } = {}) {
    if (k <= 0 || (this.payoffDepth ?? 0) >= 2) return 0;
    this.payoffDepth = (this.payoffDepth ?? 0) + 1;
    try {
      let v = 0;
      for (const y of g.battlefield) for (const f of y.p.effects) {
        if (f.when !== when || (f.condition && !conditionMet(g, f.condition, { src: y, opp }))) continue;
        const { nth, ...filter } = f.on ?? {};
        const times = nth ? 0.5 * Math.min(1, k) : k * (Object.keys(filter).length ? 0.5 : 1);
        v += times * (f.tax !== undefined ? OPP_TAX_SHARE : 1) * this.effectValue(g, f, { src: y, opp });
      }
      return v;
    } finally { this.payoffDepth--; }
  }

  moveValue(g, e) {
    const zone =e.from === 'graveyard' ? g.gy : e.from === 'hand' ? g.hand : e.from === 'library' ? g.lib : [];
    const cands = zone.filter(c => matchesFilter(e.what, c.p));
    if (!cands.length) return 0;
    const k = e.n === 'all' ? cands.length : Math.min(cands.length, num(e.n) || 1);
    if (e.to === 'battlefield') return Math.max(...cands.map(c => this.permanentValue(g, c.p))) * Math.min(k, 3);
    if (e.to === 'hand') return e.from === 'graveyard' ? 12 * Math.min(k, 3) : 0;
    if (e.to === 'libraryTop') return e.from === 'graveyard' ? 5 : 0;
    return 0;
  }

  // ---------- lands and mulligans ----------
  // colors of the commander's identity we can't make yet
  missingColors(g) {
    const have = colorsAvailable(g);
    return this.identity.filter(c => !have.has(c)).length;
  }

  chooseLand(g, cards) {
    const have = colorsAvailable(g);
    const avail = buildPool(g).length;
    // does one more mana this turn let us cast more? (the mana value we can use, filled by value)
    const plays = [...g.hand.filter(c => !c.p.land).map(c => ({ mv: c.p.mv, v: this.castValue(g, c) })),
      ...g.commandZone.map(c => ({ mv: c.p.mv + g.commanderTax(c), v: this.castValue(g, c) }))].filter(x => x.v > 0).sort((a, b) => b.v - a.v);
    const usable = m => plays.reduce((s, x) => (s + x.mv <= m ? s + x.mv : s), 0);
    // ... or one more spell, counting the mana that spells cast first add this turn (Game.spellsPayable), per land's colors
    const pool = buildPool(g), spells = g.spellsToCast(), base = g.spellsPayable(pool, spells);
    const more = land => !!land.produces?.length && g.spellsPayable([...pool, ...unitsOf(land.produces, land.amount ?? 1, 'ritual', null)], spells) > base;
    const gains = new Map(cards.map(o => [o.card, more(o.land)]));
    const needUntapped = usable(avail + 1) > usable(avail) || [...gains.values()].some(Boolean);
    let best = null, bs = -Infinity;
    for (const { card, land } of cards) {
      // a land that fetches another one ("sacrifice: search for a basic land, put it onto the battlefield tapped"):
      // it counts as the land it becomes
      const fetch = card.p.effects.find(e => e.when === 'activated' && e.sacrifice && e.do === 'fetchBasic');
      const tapped = g.entersTapped(land, card) || !!fetch?.tapped;
      const produces = fetch ? [...new Set(fetchable(g, fetch).flatMap(c => c.p.land.produces ?? []))] : land.produces ?? [];
      let s = 0;
      for (const c of produces) if (this.identity.includes(c) && !have.has(c)) s += 3;
      if (!tapped && needUntapped) s += (gains.get(card) || usable(avail + 1) > usable(avail)) ? 10 : 2;
      if (tapped && !needUntapped) s += 6;
      if (land.entry === 'check' && tapped) s -= 2;
      if (land.condition && !conditionMet(g, land.condition)) s -= 3;     // a land that only makes mana under a condition (five or more lands)
      if (card.p.backLand && !card.p.land) s -= 4;            // MDFC: the spell side is worth something too
      if (s > bs) { bs = s; best = { card, land }; }
    }
    return best;
  }

  keepHand(hand, size) {
    if (size <= 5) return true;
    const lands = hand.filter(c => c.p.land || c.p.backLand).length;
    const { minLands, maxLands, twoLanders, require = [] } = this.mulligan;
    if (require.some(r => HAND_KINDS[r.kind] && HAND_KINDS[r.kind].count(hand, this) < r.atLeast)) return false;
    if (lands >= minLands && lands <= maxLands) return true;
    if (!twoLanders) return size === 6 && lands >= minLands - 1 && lands <= maxLands;
    const cheapHelp = hand.some(c => !c.p.land && c.p.mv <= 2 && (c.p.mana || c.p.roles.some(r => this.keepHandRoles.includes(r))));
    if (lands === 2 && cheapHelp) return true;
    return size === 6 && lands >= 2 && lands <= maxLands;
  }

  // which cards go to the bottom after a mulligan: excess lands, then the most expensive spells
  chooseBottom(hand, n) {
    const lands = hand.filter(c => c.p.land).length;
    const score = c => (c.p.land ? (lands > 4 ? 60 : -100) : 5 * c.p.mv - (c.p.mana ? 20 : 0));
    return hand.slice().sort((a, b) => score(b) - score(a)).slice(0, n);
  }

  // X for spells with X in the cost: the profiles only use X as "mana value X or less" in an effect filter,
  // so X is the mana value of the best card that filter can then reach
  // cost: another cost than its mana cost, with X in it (cast from the graveyard)
  chooseX(g, card, manaPool, cost = card.p.cost) {
    // (removal of "mana value X (or less)" at a table: the X that takes the most, bestMvX)
    if (g.table && card.p.interact?.some(i => i.filter?.maxMv === 'X' || i.filter?.minMv === 'X' || i.filter?.maxPower === 'X')) {
      let top = 0;
      while (top < 8 && pay(g, manaPool, cost, { x: top + 1, dry: true })) top++;
      return bestMvX(g, card.p, top, card);
    }
    const e = card.p.effects.find(e => e.filter?.maxMv === 'X');
    if (!e) {
      // (an X in its removal, "~ deals X damage to target creature": as much as the mana allows, at a table only)
      if (!card.p.effects.some(x => x.n === 'X') && !(g.table && card.p.interact?.some(i => i.n === 'X'))) return null;
      let x = 0;
      while (x < 8 && pay(g, manaPool, cost, { x: x + 1, dry: true })) x++;
      return x >= 1 ? x : null;
    }
    // the cards the filter can reach: an opponent's permanents when taking control, else creature cards in graveyards
    const pool = e.do === 'tutor' ? g.lib : e.do === 'gainControl' ? g.opps.flatMap(o => o.battlefield.filter(c => !c.p.land)) : [...g.gy, ...(e.from === 'any' ? g.opps.flatMap(o => o.gy) : [])].filter(c => isCreature(c.p));
    const cands = pool.filter(c => matchesFilter({ ...e.filter, maxMv: undefined }, c.p));
    let best = null;
    for (const c of cands) {
      const x = Math.max(c.p.mv, e.condition?.xAtLeast ?? 0);
      if (pay(g, manaPool, cost, { x, dry: true }) && (!best || this.permanentValue(g, c.p) > this.permanentValue(g, best.c.p))) best = { c, x };
    }
    return best ? best.x : null;
  }
}
