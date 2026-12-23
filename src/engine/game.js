// One goldfish game: zones, turn structure, casting and activating, with the pilot making the choices.
//
// Turn: untap → upkeep triggers → draw (miracle) → main phase (land, mana pool, "beginning of main phase" triggers,
// plays) → combat triggers → second main phase → end step (activations with leftover mana, temporary creatures leave,
// discard to hand size). Multiplayer rules: nobody skips the first draw, the first mulligan is free.
// Simplifications: mana is pooled at the start of the main phase; there is no combat damage. With an opponent pool,
// simulated opponents (engine/opponents.js) take simple turns after ours; they never attack or interact.
import { buildPool, pay, feedFilter, unitsOf, colorsAvailable, landCanTap, manaFactor, landProduces, unitLimits } from './mana.js';
import { runEffects, runEffect, isReanimation, conditionMet, fetchable } from './effects.js';
import { copyProfile, copyCounters } from './copy.js';   // isReanimation: the effect types reanimate/reanimateCopy
import { matchesFilter, isBasicLand } from '../profile/filter.js';
import { matchesEvent, parseSubject } from '../profile/events.js';
import { countOf } from '../profile/amounts.js';
import { parseToken } from '../profile/tokens.js';
import { costMv } from '../profile/cost.js';
import { addFreeCasts, freeOption, heldForFreeCast } from './freecast.js';
import { evaluate, missing } from './goals.js';
import { makeOpponents } from './opponents.js';
import { growBoards, assignBlocks, blockResult, isEvasive, opponentsInteract } from './opposition.js';
import { planInteract, applyPlan, indestructible, targetable, faceEffects } from './interact.js';
import { DUNGEONS, roomEffects } from './dungeons.js';
import { graveyardWays, livePermits, hasTerms, extraPrice, payExtra, canPayExtra, graveyardTriggers } from './graveyard.js';
import { castOnStack, triggerOnStack, instantRemoval, answerToHold, combatTricks, triggerRank } from './stack.js';
import { planAttack as planTableAttack, defenders as planDefenders, blockPlan, blockTaxOf, canBlock, strikesNow, fight, combatant, fightState, damageStep, damageSteps } from './combat.js';

const isCreature = p => p.types.includes('Creature');
const RESERVE_BREAK = 60;      // a play worth this much is made even if it spends the mana kept open for an instant answer
// a face-down permanent (rule 708.2): a 2/2 creature with no name, text, types or mana cost
export const FACE_DOWN = { name: 'Face-down creature', qty: 1, mv: 0, cost: { generic: 0, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] }, types: ['Creature'], subtypes: [],
  legendary: false, commander: false, keywords: [], power: '2', toughness: '2', roles: ['creature'], effects: [], alt: {}, outOfScope: [], modeled: 'full', notes: [], source: 'auto', faceDown: true };
// the cost to cast a card face down (rule 702.37c, 702.168a): morph, megamorph and disguise cards, for {3}
const faceDownCastable = p => ['morph', 'megamorph', 'disguise'].some(k => p.alt?.[k] && typeof p.alt[k] === 'object');
// what turning a card face up does for it: its own "when ~ is turned face up" abilities
const turnUpEffects = p => p.effects.filter(e => e.when === 'turnedFaceUp' && e.on?.self);
// mana from a source that makes one mana per counter ("for each charge counter on ~")
export const manaAmount = (g, x) => (x.p.mana?.perCounter ? (x.counters?.[x.p.mana.perCounter] ?? 0)
  : x.p.mana?.perCount ? countOf(g, x.p.mana.perCount, { src: x }) : x.p.mana?.amount ?? 0);
// a cost plus k times another cost (multikicker)
const addCost = (a, b, k) => {
  const out = { ...a, hybrid: [...(a.hybrid ?? [])] };
  for (const key of ['generic', 'W', 'U', 'B', 'R', 'G', 'C']) out[key] = (a[key] ?? 0) + k * (b[key] ?? 0);
  for (let i = 0; i < k; i++) out.hybrid.push(...(b.hybrid ?? []));
  return out;
};
// a creature with toughness 0 that doesn't enter with counters ("enters with N +1/+1 counters", X counters) and has no
// ability of its own that raises its power/toughness ("gets +1/+1 for each ...", "power and toughness are each equal to ...")
export const diesOnArrival = p => isCreature(p) && String(p.toughness) === '0'
  && !p.effects.some(e => e.do === 'entersWithCounters' && /\+1\/\+1/.test(e.kind))
  && !p.outOfScope.some(o => /enters? with|counters? on (?:it|~)|\+\d+\/\+\d+|\+x\/\+x|power|toughness/.test(o.text))
  && !p.effects.some(e => e.do === 'enterAsCopy');
// a player's graveyard: a card put into it is exiled instead while an effect says so ("if a card would be put into a
// graveyard from anywhere, exile it instead", rule 614.1a) - one place for every way cards get there (dying, spells,
// discard, mill, a countered spell)
class Graveyard extends Array {
  static get [Symbol.species]() { return Array; }
  bind(g) { Object.defineProperty(this, 'owner', { value: g, enumerable: false }); return this; }
  push(...cards) { return super.push(...cards.filter(c => !this.owner?.exiledInstead(c))); }
  unshift(...cards) { return super.unshift(...cards.filter(c => !this.owner?.exiledInstead(c))); }
}
// "whenever an opponent casts their second (noncreature) spell each turn", "draws their second card each turn": how
// many such spells or cards that player has had this turn (with the one now). A real player's counts run from the start
// of its own turn; a simulated opponent (goldfish) keeps its own.
function oppNth(when, opp, on) {
  if (!on?.nth) return null;
  const who = opp.seat ?? opp;
  if (when === 'opponentDraw') return who.drawsThisTurn ?? 0;
  if (when !== 'opponentCast') return null;
  const { nth, ...f } = on;
  return (who.castThisTurn ?? []).filter(p => matchesEvent(f, p)).length;
}
const isAura = p => p.types.includes('Enchantment') && p.subtypes.includes('Aura');
const isPermanentType = p => p.types.some(t =>['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle'].includes(t));
const LATE_VALUE = 40;
const MAX_UNTAPPED_USES = 3;
const MAX_EVENT_DEPTH = 4;      // a trigger that causes its own event again (draw → draw) stops here
const MAX_TRIGGERS_PER_TURN = 20;
const MAX_TOKENS_PER_TURN = 30;      // tokens that make tokens (each with its own trigger) would otherwise grow without end
const MAX_LOG_LINES = 50000;
// a work budget per game (effects run, permanents entered, counters put): growth without end (token copies of a doubler,
// counters doubling) becomes an error that names what piles up, instead of running out of memory
const MAX_WORK = 200000;
const MAX_PERMANENTS = 1000;
const LIFE_BUDGET = 25;         // life the pilot is willing to pay instead of mana in a game (life is otherwise not simulated)   // per permanent and event, as a guard against loops from imperfect profiles
// a Treasure as the subject of "whenever you sacrifice ..." (treasures are counted, not permanents)
const CLUE = { name: 'Clue', types: ['Artifact'], subtypes: ['Clue'], legendary: false, keywords: [], cost: {}, mv: 0, effects: [] };
const CRIME = { name: 'crime', types: [], subtypes: [], keywords: [], cost: {}, mv: 0, effects: [] };
const TREASURE = { name: 'Treasure', types: ['Artifact'], subtypes: ['Treasure'], legendary: false, keywords: [], cost: {}, mv: 0, effects: [] };   // abilities without {T}: at most this often per turn (guards against loops from imperfect profiles)     // tap abilities worth less than this wait for the end step (keep the creature/rock for better uses)

// the parts of an equipment's or aura's boost that hold on creature c (Game.attachedParts)
function attachedParts(g, y, c) {
  const parts = y.p.equipBoost?.parts;
  if (!parts || !c) return [];
  return parts.filter(part => (!part.is || matchesEvent(part.is, c.p, { x: c })) && (!part.condition || conditionMet(g, part.condition, { src: y })));
}

export class Game {
  // table: a full game (src/engine/table.js) where this is one of the players (seat); the other players are real decks
  constructor(profiles, { pilot, rnd, turns = 7, opponents = 3, opponentTappedShare = 0.7, checkTurn = 5, log = false, invariants = false, opposition = false, goals = [], opponentPool = null, table = null, seat = 0, idBase = 0 }) {
    Object.assign(this, { pilot, rnd, turns, opponents, opponentTappedShare, checkTurn, invariants, goals, table, seat });
    this.opposition = !!opposition || !!table;    // opponents block (src/engine/opposition.js, or a table's real creatures); off: goldfish
    if (table) opponentPool = null;               // the other players are real decks, not the opponent pool
    this.size = profiles.reduce((s, p) => s + p.qty, 0);
    this.logs = log ? [] : null;
    this.nextId = 1 + idBase;          // (at a table every player has its own range: cards change hands)
    this.lib = []; this.hand = []; this.gy = new Graveyard().bind(this); this.exile = []; this.battlefield = []; this.commandZone = [];
    for (const p of profiles) for (let i = 0; i < p.qty; i++) (p.commander ? this.commandZone : this.lib).push({ p, id: this.nextId++ });
    this.treasures = 0; this.clues = 0; this.turn = 0; this.pool = []; this.impulse = [];
    this.commanderCasts = new Map();
    this.life = 40;                    // your life total
    this.oppLife = Array.from({ length: opponents }, () => 40);   // the opponents' life totals (damage and life loss from our cards)
    // (goldfish: an opponent's life going down is its "loses life" moment for our triggers, the simulated opponent as
    // that player; at a table the Table raises it for each player's real life)
    if (!table) {
      const lives = [...this.oppLife];
      lives.forEach((_, i) => Object.defineProperty(this.oppLife, i, { enumerable: true, get: () => lives[i], set: v => {
        const lost = lives[i] - v; lives[i] = v;
        if (lost > 0 && this.opps?.[i]) this.opponentEvent('opponentLosesLife', this.opps[i], null, lost);
      } }));
    }
    this.cmdDamage = Array.from({ length: opponents }, () => 0);
    this.oppBoard = Array.from({ length: opponents }, () => []);    // the opponents' blockers (opposition)
    this.poison = Array.from({ length: opponents }, () => 0);     // poison counters on each opponent (infect, toxic)  // combat damage from our commander to each opponent (21: out)
    this.givenAway = [];               // cards of ours a goldfish opponent gained control of (giveAway)
    this.suspended = [];               // { card, n }: exiled with time counters   // commander name -> times cast from the command zone (tax per commander)
    // opponents' cards we may cast or play for now: { card, owner, free, anyMana, until (turn), play (lands too) }
    this.borrowed = [];
    this.opps = makeOpponents(opponents, opponentPool, this);
    this.oppSizes = this.opps.map(o => o.size());
    this.rec = { mull: 0, manaAt: {}, mvCastAt: {}, leftAt: {}, landsAt: {}, handLandsAt: {}, colorsAt: {}, rampTurn: null, commanderTurn: null,
      // firstKey: first turn a key card was cast or put onto the battlefield; firstKeyHow / firstKeyVia: how, and which card did it
      // entries: every creature that entered the battlefield to stay ({ turn, name, how, via }), for archetype modules
      wonTurn: null, wonVia: null, damageAt: {}, creaturesAt: {}, tokensMadeAt: {}, extraDrawsAt: {},
      // per card: turns it ended in hand, and of those the turns it was affordable (mana value ≤ the mana of that turn)
      inHandTurns: {}, heldAffordable: {},
      // per card: the first turn it was in hand by being drawn or kept in the opening hand (turn 1)
      firstInHand: {},
      firstKey: null, firstKeyHow: null, firstKeyVia: null, entries: [], used: {}, landPlayed: {},
      // spells and lands of opponents that we cast or played, per turn; the first turn we cast something without paying its mana cost
      notOwned: {}, firstNotOwned: null, firstFreeCast: null, stolen: 0,
      goals: goals.map(() => null), goalMissing: goals.map(() => null) };
  }

  // a readable game log (only when asked for: --log)
  log(msg) {
    if (!this.logs) return;
    this.logs.push(`T${this.table?.round ?? this.turn}  ${this.table && this.seat ? `[${this.name}] ` : ''}${msg}`);
    // with the rule checks on, a game that never ends becomes an error with a log excerpt
    if (this.invariants && this.logs.length > MAX_LOG_LINES) throw new Error(`game runs away: more than ${MAX_LOG_LINES} log lines`);
  }
  budget(what) {
    this.work = (this.work ?? 0) + 1;
    if (this.work <= MAX_WORK && this.battlefield.length <= MAX_PERMANENTS) return;
    const pile = Object.entries(this.battlefield.reduce((m, x) => ({ ...m, [x.p.name]: (m[x.p.name] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([n, k]) => `${k}× ${n}`).join(', ');
    const tail = (this.logs ?? []).slice(-12).join('\n');
    throw new Error(`game runs away (${what}) on turn ${this.turn}: ${this.work} steps, ${this.battlefield.length} permanents (most: ${pile})${tail ? '\n' + tail : ''}`);
  }
  names(cards) { return cards.map(c => c.p.name).join(', ') || '—'; }

  // ---------- zones ----------
  lands() { return this.battlefield.filter(x => x.land); }
  creatures() { return this.battlefield.filter(x => isCreature(x.p)); }
  manaEstimate() { return this.lands().length + this.battlefield.filter(x => x.p.mana && !x.land).reduce((s, x) => s + x.p.mana.amount, 0) + this.treasures; }

  draw(n = 1) {
    for (let i = 0; i < n; i++) {
      if (!this.lib.length) {
        const w = this.battlefield.find(y => y.p.effects.some(e => e.do === 'winOnEmptyDraw'));
        if (w) this.win(w.p.name); else this.decked = true;
        return;
      }
      const doublers = this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'drawDoubler')).length;
      if (doublers && !(this.inDrawStep && !this.drawsThisTurn) && !this.replacingDraw) {
        this.replacingDraw = true;
        try { this.draw(2 ** doublers); } finally { this.replacingDraw = false; }
        continue;
      }
      const card = this.lib.shift();
      this.hand.push(card);
      this.drawnTotal = (this.drawnTotal ?? 0) + 1;
      this.rec.firstInHand[card.p.name] ??= Math.max(1, this.turn ?? 1);
      this.log(`draw ${card.p.name}`);
      this.drawsThisTurn = (this.drawsThisTurn ?? 0) + 1;
      this.event('youDraw', card.p, { card, nth: this.drawsThisTurn, what: `drew ${card.p.name}` });
      if (this.table) this.table.notify(this, 'opponentDraw', card);
    }
  }
  mill(n) { const m = this.lib.splice(0, n); this.gy.push(...m); this.log(`mill ${n}: ${this.names(m)}`); }
  // token doublers: how many tokens an effect makes
  tokenFactor(creature = false) {
    // capped: many doublers (token copies of one) would otherwise multiply without end
    return Math.min(MAX_TOKENS_PER_TURN, this.battlefield.reduce((f, y) => f * y.p.effects.filter(e => e.do === 'tokenDoubler' && (!e.creatures || creature)).reduce((t, e) => t * e.factor, 1), 1));
  }
  // "those tokens plus an additional Food token" (once per event; the extra tokens don't add more). kind: the kind of
  // tokens made ('treasure', 'clue', 'food', 'creature', 'artifact', ...), n: how many
  extraTokens(kinds, n) {
    if (this.makingExtras || !n) return;
    this.makingExtras = true;
    try {
      for (const y of [...this.battlefield]) for (const e of y.p.effects.filter(e => e.do === 'tokenExtra')) {
        const applies = e.when_ === 'any' || e.when_.split(/,? or |, /).some(k => kinds.includes(k.replace(/ $/, '')))
          || (e.when_ === 'artifact ' && kinds.includes('artifact'));
        if (!applies) continue;
        if (e.oneOfEach) {
          for (const k of ['clue', 'food', 'treasure']) if (!kinds.includes(k)) {
            if (k === 'treasure') this.addTreasures(1); else if (k === 'clue') this.addClues(1); else this.effectToken('food');
          }
          continue;
        }
        const count = e.perToken ? n : 1;
        if (e.treasure) this.addTreasures(count);
        else for (let i = 0; i < count && this.tokenRoom(); i++) this.enter({ p: e.token, id: this.nextId++, token: true }, { how: 'token', via: y.p.name });
      }
    } finally { this.makingExtras = false; }
  }
  // (capped like other tokens: each treasure is a unit of mana in the pool)
  // tapped: "create a tapped Treasure token", counted apart (tappedTreasures) until our next untap step
  addTreasures(n, tapped = false) { this.batchTokens(() => this.makeTreasures(n, tapped)); }
  makeTreasures(n, tapped) {
    this.budget('treasures'); n = Math.min(MAX_TOKENS_PER_TURN * 3, (n || 0) * this.tokenFactor()); if (n) this.extraTokens(['treasure', 'artifact'], n);
    if (this.replacedCounted(TREASURE, n)) return;
    if (tapped) this.tappedTreasures = (this.tappedTreasures ?? 0) + n;
    else { this.treasures += n; for (let i = 0; i < n; i++) this.pool.push({ col: 'WUBRG', kind: 'treasure', src: null }); }
    if (n) { this.markRamp(); this.countedTokens(TREASURE, n); }
  }
  addClues(n) { this.batchTokens(() => { if (this.replacedCounted(CLUE, n)) return; this.clues += n; if (n > 0) this.countedTokens(CLUE, n); }); }
  // "whenever you create a token" (youCreateToken, for each) and "... one or more tokens" (youCreateTokens, once for the tokens
  // made at the same time): a token permanent raises them as it enters (enter), the Treasures and Clues we only count here
  countedTokens(p, n) {
    if (this.battlefield.some(y => y.p.effects.some(e => e.when === 'youCreateToken')))
      for (let i = 0; i < Math.min(n, MAX_TRIGGERS_PER_TURN); i++) this.event('youCreateToken', p, { x: { token: true, p }, what: `created a ${p.subtypes[0]}` });
    this.tokensCreated(p);
  }
  tokensCreated(p) { this.batchTokens(() => this.tokenBatch.push(p)); }
  // what `make` creates is created at the same time: one event for all of it, when it is done
  batchTokens(make) {
    if (this.tokenBatch) return make();
    this.tokenBatch = [];
    try { make(); } finally {
      const made = this.tokenBatch;
      this.tokenBatch = null;
      if (made.length) this.event('youCreateTokens', made[0], { x: { token: true, p: made[0] }, any: made, what: 'created tokens' });
    }
  }
  // "if one or more creature tokens would be created under your control, that many 4/4 ... tokens are created instead"
  tokenReplaced(p) {
    const r = this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'tokenReplace')).find(e => !e.creatures || p.types.includes('Creature'));
    return r?.token ?? p;
  }
  // (the Treasures and Clues we only count are replaced too: made as the other token)
  replacedCounted(p, n) {
    const r = this.tokenReplaced(p);
    if (r === p || n <= 0) return false;
    for (let i = 0; i < n && this.tokenRoom(); i++) this.enter({ p: r, id: this.nextId++, token: true }, { how: 'token' });
    return true;
  }
  // we target an opponent, something of theirs or a card in their graveyard: "whenever you commit a crime"
  crime() { this.event('youCommitCrime', CRIME, { what: 'committed a crime' }); }
  // abilities our permanents give others ("creature tokens you control have training"): those of permanent x for a moment
  grantedTo(x, when) {
    return this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'grantAbility' && matchesEvent(e.on, x.p, { x, src: y, chosenType: this.pilot.chosenType }) && (!e.condition || conditionMet(this, e.condition, { src: y }))).flatMap(e => e.gives.filter(a => a.when === when)));
  }
  discardChosen(n) { return this.discardCards(this.pilot.worstCards(this, n)); }
  // (also the cards another player picks from our hand: "you choose a nonland card from it, that player discards it")
  discardCards(cards) {
    for (const c of cards) { this.hand.splice(this.hand.indexOf(c), 1); this.gy.push(c); }
    if (cards.length) this.log(`discard ${this.names(cards)}`);
    for (const c of cards) this.event('youDiscard', c.p, { card: c, what: `discarded ${c.p.name}` });
    for (const c of cards) this.madness(c);
    return cards;
  }

  // madness: a discarded card may be cast for its madness cost (from exile, at instant speed)
  madness(c) {
    const cost = c.p.alt.madness;
    if (!cost || !this.gy.includes(c) || this.pilot.castValue(this, c) <= 0 || !pay(this, this.pool, cost, { dry: true })) return;
    this.gy.splice(this.gy.indexOf(c), 1);
    this.log(`madness: cast ${c.p.name}`);
    this.cast({ card: c, from: 'madness', cost });
  }
  // a Class at a level: the abilities of that level and below, the next level-up, no "becomes level N" triggers
  levelProfile(base, level) {
    const b = base.levelBase ?? base;
    return { ...b, levelBase: b, _abilities: undefined, effects: b.effects.filter(e => e.do === 'levelUp' ? e.level === level + 1 : e.when !== 'levelUp' && (e.level ?? 1) <= level) };
  }

  // the value lost by sacrificing n permanents of a kind (treasures first, then the cheapest), not counting the source
  sacrificeCost(what, n, src) {
    const treasures = /treasure/.test(what) ? Math.min(n, this.treasures) : 0;
    const cands = this.battlefield.filter(x => x !== src && fitsSacrifice(what, x) && !x.p.commander)
      .map(x => this.pilot.permanentValue(this, x.p)).sort((a, b) => a - b);
    return treasures + cands.slice(0, n - treasures).reduce((s, v) => s + Math.min(10, v), 0);
  }

  sacrificeChosen(what = 'creature', except = null, { nontoken = false } = {}) {     // (except: "another", not the source itself)
    if (/treasure/.test(what) && this.treasures && !nontoken) {
      this.treasures--;
      const i = this.pool.findIndex(u => u.kind === 'treasure');      // that treasure's mana can't be spent any more
      if (i >= 0) this.pool.splice(i, 1);
      this.treasureSacrificed();
      return true;
    }
    const cands = this.battlefield.filter(x => fitsSacrifice(what, x) && !x.p.commander && x !== except && !(nontoken && x.token))
      .sort((a, b) => this.pilot.permanentValue(this, a.p) - this.pilot.permanentValue(this, b.p));
    // in response to removal (src/engine/stack.js): the creature that would be lost anyway goes first
    const first = this.sacrificeFirst && cands.includes(this.sacrificeFirst) ? this.sacrificeFirst : null;
    if (first) cands.unshift(cands.splice(cands.indexOf(first), 1)[0]);
    if (!cands.length) return false;
    this.log(`sacrifice ${cands[0].p.name}`);
    this.leave(cands[0], 'graveyard', 'sacrifice');
    return cands[0];
  }
  effectToken(kind) {
    const t = parseToken(`create a ${kind} token`);
    if (t && this.tokenRoom()) this.enter({ p: t.profile, id: this.nextId++, token: true }, { how: 'token' });
  }
  // cascade (a nonland card with lower mana value, cast free) and discover N (mana value N or less: cast free or to hand).
  // The cards above it go to the bottom, and so does a hit that can't be cast (an additional cost that can't be paid, no
  // legal target; discover: into the hand).
  cascade(limit, { below = false, via = '', toHandAllowed = false } = {}) {
    const seen = [];
    let hit = null;
    while (this.lib.length) {
      const c = this.lib.shift();
      if (!c.p.land && (below ? c.p.mv < limit : c.p.mv <= limit)) { hit = c; break; }
      seen.push(c);
    }
    this.lib.push(...this.rnd.shuffle(seen));
    if (!hit) return;
    const c = freeOption(this, hit, 'cascade');
    if (toHandAllowed && (!c || this.pilot.castValue(this, hit) <= 0)) { this.hand.push(hit); this.log(`${via}: ${hit.p.name} to hand`); return; }
    if (!c || (this.pilot.castValue(this, hit) <= 0 && !isPermanentType(hit.p))) { this.lib.push(hit); this.log(`${via}: ${hit.p.name} not cast`); return; }
    this.log(`${via}: cast ${hit.p.name} for free`);
    this.cast(c);
  }
  // "if a permanent entering causes a triggered ability to trigger, it triggers an additional time"
  etbDoublers(p, x) { return this.battlefield.reduce((n, y) => n + y.p.effects.filter(e => e.do === 'etbDoubler' && matchesEvent(e.on, p, { x })).length, 0); }
  tokenRoom() {
    if (this.tokenTurn !== this.turn) { this.tokenTurn = this.turn; this.tokensThisTurn = 0; }
    return this.tokensThisTurn++ < MAX_TOKENS_PER_TURN;
  }
  addCounters(x, kind, n) {
    if (!x || !this.battlefield.includes(x) || n <= 0) return;
    this.budget('counters');
    const mods = this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'counterModifier' && (!e.kind || e.kind === kind) && matchesEvent(e.on, x.p, { x, src: y })));
    for (const e of mods.filter(e => e.plus)) n += e.plus;          // the player orders them: "plus one" before doubling
    for (const e of mods.filter(e => e.factor)) n *= e.factor;
    n = Math.min(n, 1000);       // many doublers (token copies of one) would otherwise multiply without end
    // loyalty counters on a planeswalker are its loyalty (rule 306.5b, kept in x.loyalty)
    if (kind === 'loyalty' && x.loyalty !== undefined) x.loyalty += n;
    else x.counters = { ...x.counters, [kind]: (x.counters?.[kind] ?? 0) + n };
    this.event('countersPut', x.p, { x, counterKind: kind, amount: n, what: `${n} ${kind} counter${n > 1 ? 's' : ''} on ${x.p.name}` });
  }
  // n time counters off a suspended card (rule 702.62): its "whenever a time counter is removed from ~ while it's exiled"
  // triggers for each, and with the last one gone it is cast without paying its mana cost (a rebound card: n is 1, no
  // counters, only the upkeep removes it). One that can't be cast stays in exile, no longer suspended.
  tickSuspended(s, n) {
    if (!this.suspended.includes(s) || n <= 0) return;
    const k = Math.min(n, s.n);
    s.n -= k;
    const own = s.card.p.effects.filter(e => e.when === 'timeRemovedExiled');
    for (let i = 0; i < k && own.length; i++) this.fire(own, { src: null, via: s.card.p.name });
    if (s.n > 0) return;
    this.suspended.splice(this.suspended.indexOf(s), 1);
    const c = freeOption(this, s.card, 'suspend');
    if (!c) { this.exile.push(s.card); this.log(`${s.card.p.name} can't be cast: it stays in exile`); return; }
    this.log(`last time counter: cast ${s.card.p.name} for free`);
    this.cast(c);
  }
  treasureSacrificed() { this.event('youSacrifice', TREASURE, { x: { token: true, p: TREASURE }, what: 'sacrificed a Treasure' }); }

  // our own actions as triggers (src/profile/events.js): every permanent with a matching "whenever ..." reacts.
  // x: the battlefield item it is about (enters, dies, sacrifice); observers: who may react besides the battlefield
  // (a creature that just died, for "~ or another creature dies")
  event(when, p, { x = null, card = null, nth = null, what = '', observers = [], from = null, counterKind = null, times = 1, creatureNth = null, amount = null, spell = null, any = null } = {}) {      // (any: several things at the same time, one that fits is enough)
    if ((this.eventDepth ?? 0) >= MAX_EVENT_DEPTH) return;
    (this.turnEvents ??= []).push({ when, p, x: x ?? card });      // ("if you discarded a card this turn": conditionMet)
    this.eventDepth = (this.eventDepth ?? 0) + 1;
    try {
      for (const y of [...this.battlefield, ...observers]) {
        if (!this.battlefield.includes(y) && !observers.includes(y)) continue;     // left in the meantime
        const effects = y.p.effects.filter(e => e.when === when && (any ?? [p]).some(p => matchesEvent(e.on, p, { x: any ? { token: true, p } : x ?? card, src: y, nth, from, counterKind, creatureNth, spell, amount, chosenType: this.pilot.chosenType, kindNth: on => this.castsThisTurn().filter(q => matchesEvent(on, q)).length }))
          && (!observers.includes(y) || e.on?.includeSelf));
        if (!effects.length) continue;
        const key = `event:${when}`;
        y.usedCount ??= {};
        if ((y.usedCount[key] ?? 0) >= MAX_TRIGGERS_PER_TURN) continue;
        if (effects.some(e => e.oncePerTurn) && y.usedThisTurn?.has(key)) continue;
        y.usedCount[key] = (y.usedCount[key] ?? 0) + 1;
        y.usedThisTurn?.add(key);
        this.log(`${y.p.name} triggers (${what})`);
        for (let i = 0; i < times; i++) this.fire(effects, { src: y, via: y.p.name, subject: x ?? card ?? null, amount });     // amount: "that much" (life gained, counters, damage)
      }
      for (let i = 0; i < times; i++) graveyardTriggers(this, when, what, (e, c) => matchesEvent(e.on, p, { x: x ?? card, src: c, nth, from, counterKind, creatureNth, spell, amount, chosenType: this.pilot.chosenType }), { subject: x ?? card ?? null, amount });
      if (when === 'youDiscard' && this.table && card) this.table.notify(this, 'opponentDiscard', card);      // (the other players' "whenever an opponent discards")
    } finally { this.eventDepth--; }
  }
  // a triggered ability: at a table it waits for the next time a player would receive priority and goes on the stack
  // then (src/engine/stack.js, rule 603.3); in a goldfish game it resolves at once
  fire(effects, ctx) {
    if (!effects.length) return;
    if (this.table) this.table.stack.trigger(this, effects, ctx, ctx.via ?? 'a');
    else (this.waiting ??= []).push({ effects, ctx });
  }
  // a point where a player would receive priority: waiting triggers go on the stack and are played out. In a goldfish
  // game nobody responds, so the stack is played out here: the waiting triggers go on in the order the player chooses
  // (src/engine/stack.js triggerRank: what makes something resolves first), the top one resolves, the triggers that
  // causes go on top, and so on
  flush() {
    if (this.table) { this.table.stack.flush(); return; }
    this.stateBased();
    if (this.resolving || !this.waiting?.length) return;
    this.resolving = true;
    const stack = [];
    const place = () => { for (const t of this.waiting.splice(0).sort((a, b) => triggerRank(b) - triggerRank(a))) stack.push(t); };
    try {
      place();
      for (let guard = 0; stack.length && guard < 2000; guard++) {
        const t = stack.pop();
        runEffects(this, t.effects, t.ctx);
        this.stateBased();
        place();
      }
      stack.length = 0;
    } finally { this.resolving = false; }
  }
  // an activated ability (not a mana ability, rule 605) or a loyalty ability: at a table it goes on the stack, where the
  // players may respond; its costs are paid already
  resolveAbility(effects, ctx, label) {
    if (this.table) this.table.stack.push({ kind: 'ability', g: this, effects, label, resolve: () => runEffects(this, effects, ctx) });
    else runEffects(this, effects, ctx);
  }

  canSacrifice(what = 'creature', n = 1) {
    if (/treasure/.test(what)) return this.treasures >= n;
    return this.battlefield.filter(x => fitsSacrifice(what, x) && !x.p.commander).length >= n;
  }
  // the first ramp, and the first of each kind: creatures (mana dorks) and everything else (rocks, land ramp, treasures)
  markRamp(kind = 'other') {
    if (this.rec.rampTurn === null) this.rec.rampTurn = this.turn;
    const k = kind === 'creature' ? 'rampCreatureTurn' : 'rampOtherTurn';
    if (this.rec[k] === undefined || this.rec[k] === null) this.rec[k] = this.turn;
  }
  markKey(how, via = null) { if (this.rec.firstKey === null) Object.assign(this.rec, { firstKey: this.turn, firstKeyHow: how, firstKeyVia: via }); }
  opponentsTappedLands() { return Math.floor(this.opponents * this.turn * this.opponentTappedShare); }

  entersTapped(land, card) {
    const others = this.lands();
    switch (land.entry) {
      case 'tapped': return true;
      case 'check': return !others.some(x => (x.land.landTypes ?? []).some(t => land.needTypes.includes(t)));
      // reveal a card of a type from hand: a land type (Plains, ...) or a creature type (Faerie, ...)
      case 'snarl': return !this.hand.some(c => c !== card && [...(c.p.land?.landTypes ?? []), ...(c.p.subtypes ?? [])].some(t => land.needTypes.includes(t)));
      case 'unless': return !conditionMet(this, land.unless);
      case 'if': return conditionMet(this, land.tappedIf);
      case 'battle': return others.filter(x => /^(?:Snow-Covered )?(?:Plains|Island|Swamp|Mountain|Forest|Wastes)$/.test(x.p.name)).length < 2;
      case 'slow': return others.length < 2;
      case 'fast': return others.length > 2;
      default: return false;      // untapped, shock (pay life)
    }
  }

  // a card or token enters the battlefield
  // face: the face it enters with when that is not the card's front (a double-faced card returned transformed); the card stays the same object
  enter(card, { tapped = false, how = 'cast', via = null, temporary = false, haste = false, asLand = null, x: xPaid = 0, face = null, kicked = false, fromHand = false, colorsSpent = 0, counters = null, bearer = null } = {}) {
    this.budget('permanents');
    let p = face ?? card.p;
    // "enter as a copy of a creature": not when the card is played as a land (the land side of a double-faced card)
    // (rule 707.5: it becomes the copy as it enters, so the copied enters-with abilities and enters triggers apply)
    // (a land played as itself may enter as a copy: "you may have ~ enter tapped as a copy of any land")
    let copyEffect = asLand && asLand !== card.p.land ? null : p.effects.find(e => e.do === 'enterAsCopy');
    // "if you attacked this turn, you may have ~ enter as a copy": not met, it enters as itself
    if (copyEffect?.condition && !conditionMet(this, copyEffect.condition, { x: xPaid })) copyEffect = null;
    let eotCopy = null;
    let copyStart = null;
    if (copyEffect) {
      // "with mana value less than or equal to the amount of mana spent to cast ~": its mana value plus X
      const ce = copyEffect.spentMax ? { ...copyEffect, filter: { ...copyEffect.filter, maxMv: (card.p.mv ?? 0) + xPaid } } : copyEffect;
      const original = this.pilot.bestCopy(this, this.copyCandidates(ce), ce);
      if (original) {
        this.log(`${p.name} enters as a copy of ${original.p.name}`);
        const own = p;
        p = copyProfile(original, copyEffect.mods, { source: p, ability: copyEffect });
        copyStart = copyCounters(p, copyEffect.mods, xPaid);
        if (copyEffect.tapped) tapped = true;
        if (asLand) asLand = p.land ?? null;              // a land copy taps for what the copied land makes
        if (copyEffect.eot) eotCopy = own;                // "until end of turn": it turns back into itself
        // "when you do, exile that card": the copied card leaves its graveyard
        if (copyEffect.exileCopied) for (const o of this.table?.games ?? [this, ...this.opps]) {
          const i = o.gy?.indexOf(original) ?? -1;
          if (i >= 0) { o.gy.splice(i, 1); (o.exile ??= []).push(original); this.log(`exile ${original.p.name} from a graveyard`); break; }
        }
      } else {
        this.log(`${p.name} has nothing to copy`);                    // it enters as itself (often a 0/0 that dies right away)
        if (String(p.toughness) === '0') { this.toGraveyard(card); return null; }
      }
    }
    // a Class enters at level 1: only that level's abilities (and the next level-up) are there
    const startLevel = p.effects.some(e => e.do === 'levelUp') ? 1 : undefined;
    if (startLevel) p = this.levelProfile(p, 1);
    if (p.effects.some(e => e.do === 'enterDiscard') && !asLand) {
      const land = this.pilot.worstCards(this, this.hand.length).find(c => c.p.land);
      if (!land) { this.log(`${p.name}: no land to discard, it goes to the graveyard`); this.toGraveyard(card); return null; }
      this.hand.splice(this.hand.indexOf(land), 1); this.gy.push(land);
      this.log(`discard ${land.p.name} for ${p.name}`);
      this.event('youDiscard', land.p, { card: land, what: `discarded ${land.p.name}` });
    }
    // counters it enters with ("enters with X +1/+1 counters": X as paid; on any other way in, X is 0)
    const startCounters = { ...(counters ?? {}) };
    for (const [k, n] of Object.entries(copyStart ?? {})) startCounters[k] = (startCounters[k] ?? 0) + n;
    for (const e of p.effects.filter(e => e.do === 'entersWithCounters')) {
      if ((e.condition?.kicked && !kicked) || (e.condition?.notKicked && kicked)) continue;      // "if ~ was kicked, it enters with ..."
      // "enters with a counter if <condition>" / "for each <count>": checked as it enters (not yet on the battlefield)
      const cx = { fromHand, colorsSpent, x: xPaid };
      if (e.condition && !conditionMet(this, { ...e.condition, kicked: undefined, notKicked: undefined }, cx)) continue;
      const n = e.n === 'X' || e.n === 'kicked' ? xPaid : (typeof e.n === 'number' ? e.n : e.n && typeof e.n === 'object' ? countOf(this, e.n, cx) * (e.mult ?? 1) : 1);
      if (n > 0) startCounters[e.kind] = (startCounters[e.kind] ?? 0) + n;
    }
    // state-based action: a creature with toughness 0 (and no counters to enter with) dies right away
    // (bearer: an Equipment that is attached to this token as it is made, living weapon: its boost counts before the check)
    const borne = bearer && this.battlefield.includes(bearer) ? this.boost(bearer, 'toughness', { p, counters: startCounters }) : 0;
    if ((diesOnArrival(p) && !(borne > 0)) || (isCreature(p) && String(p.toughness) === '0' && !p.effects.some(e => e.do === 'enterAsCopy') && p.effects.some(e => e.do === 'entersWithCounters') && !(startCounters['+1/+1'] > 0))) {
      this.log(`${p.name} enters as a 0/0 and dies`);
      this.toGraveyard(card);
      return null;
    }
    const land = asLand ?? p.land ?? null;
    // how 'control': a permanent that changed control (rule 613.1b) doesn't enter the battlefield - no enter triggers,
    // no landfall, no "enters with" counters (it still can't attack or tap this turn, rule 302.6)
    const moved = how === 'control';
    if (card.token) this.tokensMade = (this.tokensMade ?? 0) + 1;
    const x = { card, p, id: card.id, token: !!card.token, tapped, sick: isCreature(p) && !haste && !p.keywords.includes('haste') && !this.staticHaste(p), land, temporary, usedThisTurn: new Set(), arrived: this.turn, ...(startLevel ? { level: startLevel } : {}), ...(kicked ? { kicked: true } : {}),
      ...(Object.keys(startCounters).length ? { counters: startCounters } : {}) };
    if (p.entersTapped) x.tapped = true;
    x.enteredTapped = !!x.tapped;          // "when ~ enters untapped"
    if (p.alt?.echo && !temporary) x.echoDue = true;          // echo: paid at our next upkeep, or it is sacrificed (payEchoes)
    // "as ~ enters, choose khans or dragons": the mode worth more now (runAll plays only its effects)
    if (p.entryChoice) {
      const modes = [...new Set(p.effects.filter(e => e.entryMode !== undefined).map(e => e.entryMode))];
      x.chosenMode = modes.map(m => [m, this.pilot.permanentValue(this, { ...p, entryChoice: undefined, effects: p.effects.filter(e => e.entryMode === undefined || e.entryMode === m) })]).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
      this.log(`${p.name}: mode ${x.chosenMode + 1} chosen`);
    }
    // "as ~ enters, exile an instant or sorcery card from your graveyard": before anything looks at its power and toughness
    const asEnters = p.effects.find(e => e.do === 'exileLinked' && e.when === 'asEnters');
    this.battlefield.push(x);
    if (asEnters && !moved) runEffects(this, [asEnters], { src: x, via: p.name });
    if (borne > 0) { bearer.equippedTo = x; this.log(`equip ${bearer.p.name} to ${p.name}`); }
    Object.defineProperty(x, 'ctl', { value: this, enumerable: false, configurable: true });     // its controller (for its keywords: Game.keywordsOf)
    // a copy until end of turn: an overlay over its own values, which ends with the turn (layer 1)
    if (eotCopy) { x.baseP = eotCopy; x.overlays = [{ copy: p, eot: true, stamp: (this.table ?? this).layerStamp = ((this.table ?? this).layerStamp ?? 0) + 1 }]; }
    // legend rule: with two legendary permanents of the same name, the one that was already there goes
    if (p.legendary) {
      const old = this.battlefield.find(y => y !== x && y.p.legendary && y.p.name === p.name);
      if (old) { this.log(`legend rule: ${p.name} already on the battlefield, the older one goes`); this.leave(old, 'graveyard'); }
    }
    if (how === 'reanimate') this.log(`→ ${x.token ? 'token copy of ' : ''}${p.name} onto the battlefield (${via})${temporary ? ', leaves at end of turn' : ''}`);
    else if (how === 'fetch') this.log(`→ ${p.name} onto the battlefield${x.tapped ? ' tapped' : ''}`);
    else if (how === 'token') this.log(`token ${p.copyOf ? `copy of ${p.copyOf}` : p.name}${x.tapped ? ' (tapped)' : ''}${via ? ` (${via})` : ''}`);
    if (land) {
      if (land.bounce) { const back = this.lands().find(l => l !== x); if (back) this.leave(back, 'hand'); }
      if (!x.tapped && this.inMain && landCanTap(this, x)) this.pool.push(...unitsOf(landProduces(this, x), (land.perCount ? countOf(this, land.perCount, { src: x }) : land.amount ?? 1) * manaFactor(this), 'land', x, unitLimits(this, x)));   // fetch lands make no mana
      if (!moved) for (const y of this.battlefield) this.fire(y.p.effects.filter(e => e.when === 'landfall'), { src: y, via: y.p.name });
      if (!moved) graveyardTriggers(this, 'landfall', 'a land entered');
    } else if (p.mana && this.inMain && !(x.sick && p.mana.sick) && !x.tapped) {
      if (p.mana.cost && costMv(p.mana.cost) > 0) feedFilter(this, this.pool, x);
      else this.pool.push(...unitsOf(p.mana.produces, manaAmount(this, x) * manaFactor(this), p.mana.oneShot ? 'oneShot' : 'rock', x, unitLimits(this, x)));
    }
    if ((p.mana || p.roles.includes('ramp')) && !land && how === 'cast') this.markRamp(isCreature(p) ? 'creature' : 'other');
    if (isCreature(p) && !temporary) this.rec.entries.push({ turn: this.turn, name: p.name, how, via });
    // "each (other) angel you control enters with an additional +1/+1 counter (for each angel you already control)"
    if (!moved) for (const y of this.battlefield) for (const e of y.p.effects.filter(e => e.do === 'othersEnterWithCounters' && !(y === x && e.on.another)))
      if (matchesEvent(e.on, p, { x, src: y, chosenType: this.pilot.chosenType })) this.addCounters(x, e.kind, countOf(this, e.n, { src: y, subject: x }));
    if (how !== 'cast' && !land && !temporary && this.pilot.isKey(p)) this.markKey(how, via);
    if (p.sagaFinal || p.effects.some(e => e.when?.startsWith('saga'))) x.lore = 0;
    if (p.types.includes('Planeswalker')) x.loyalty = parseInt(p.loyalty, 10) || 0;
    // a battle (a Siege): defense counters, and an opponent that protects it - the one with the weakest blockers, so it
    // can be defeated (at a table; in goldfish there is nobody to protect or attack it)
    if (p.types.includes('Battle')) {
      x.defense = parseInt(p.defense, 10) || 0;
      if (this.table) {
        const power = o => o.blockers().reduce((s, b) => s + b.power + b.toughness, 0);
        x.protector = this.table.others(this).filter(o => this.table.alive(o)).sort((a, b) => power(a) - power(b))[0] ?? null;
        if (x.protector) this.log(`${p.name}: protected by ${x.protector.name} (defense ${x.defense})`);
      }
    }
    // land auras (Wild Growth): the extra mana is attached to a land when the aura enters
    runEffects(this, p.effects.filter(e => e.when === 'landTapped'), { src: x, via: p.name });
    // an aura that turns a permanent into something else or holds it down (p.auraLayer, p.auraHarm): onto the other
    // players' biggest threat it can enchant (at a table), as a layer on that permanent
    if ((p.auraLayer || p.auraHarm) && this.table && !moved) {
      const threat = y => (isCreature(y.p) ? y.ctl.powerOf(y) * 2 : 0) + (y.p.commander ? 10 : 0) + Math.min(20, y.ctl.pilot.permanentValue(y.ctl, y.p) / 3);
      const target = this.table.others(this).filter(o => this.table.alive(o)).flatMap(o => o.battlefield)
        .filter(y => (p.enchant ? matchesEvent({ ...p.enchant, theirs: undefined }, y.p, { x: y }) : isCreature(y.p)) && targetable(y)).sort((a, b) => threat(b) - threat(a))[0];
      if (target) {
        x.enchanting = target;
        this.log(`${p.name} enchants ${target.p.name} (${target.ctl.name})`);
        const h = p.auraHarm ?? {};
        target.ctl.addLayer(target, { ...(p.auraLayer ?? {}), ...(h.lose ? { lose: true } : {}), keywords: [...(p.auraLayer?.keywords ?? []), ...(h.keywords ?? [])], source: x });
        if (h.tap && !target.tapped) { target.tapped = true; this.log(`${p.name} taps ${target.p.name}`); }
      }
    }
    // an aura that boosts a creature (or copies the creature it enchants): on the creature the pilot picks; without one
    // it has nothing to enchant
    if (moved) { /* (an Aura that changed control stays where it was: not modeled, it enchants nothing of ours) */ } else if (p.auraBoost || (p.types.includes('Enchantment') && p.subtypes.includes('Aura') && p.effects.some(e => e.do === 'createTokenCopy' && e.of === 'attached'))) {
      const best = this.creatures().filter(c => !this.protectedFrom(c, x) && (!p.enchantWhich || matchesEvent(p.enchantWhich, c.p, { x: c }))).map(c => ({ c, v: this.pilot.equipValue(this, x, c) })).sort((a, b) => b.v - a.v)[0];
      if (best) { this.attach(x, best.c); if (/^(cast|commander)/.test(how)) this.event('youTargets', best.c.p, { x: best.c, spell: p, what: `${p.name} enchants ${best.c.p.name}` }); } else { this.leave(x, 'graveyard'); return x; }
    } else if (isAura(p) && p.enchant && !p.enchant.theirs && !p.auraLayer && !p.auraHarm && !x.attachedTo) {
      // any other aura (rule 303.4): on a permanent of ours it can enchant, the one the pilot picks ("enchanted creature
      // has ...", "whenever enchanted creature ...", "enchanted land has ..."); without one it has nothing to enchant
      const best = this.battlefield.filter(c => c !== x && matchesEvent(p.enchant, c.p, { x: c }) && !this.protectedFrom(c, x))
        .map(c => ({ c, v: this.pilot.attachValue(this, x, c) })).sort((a, b) => b.v - a.v)[0];
      if (best) { this.attach(x, best.c); if (/^(cast|commander)/.test(how)) this.event('youTargets', best.c.p, { x: best.c, spell: p, what: `${p.name} enchants ${best.c.p.name}` }); } else { this.leave(x, 'graveyard'); return x; }
    }
    const etbTimes = 1 + this.etbDoublers(p, x);
    if (!moved) for (let i = 0; i < etbTimes; i++) this.fire([...p.effects.filter(e => e.when === 'etb'), ...this.grantedTo(x, 'etb')], { src: x, via: p.name, x: xPaid });      // (X: as paid, rule 107.3m)
    if (this.table && p.interact && !moved) triggerOnStack(this.table, this, p, 'etb', p.name, { x: xPaid, src: x });    // removal as it enters: a trigger on the stack (src/engine/stack.js)
    // a static haste source arriving: the creatures already here can act now too
    if (p.effects.some(e => e.when === 'static' && e.do === 'grantHaste')) runEffects(this, p.effects.filter(e => e.when === 'static' && e.do === 'grantHaste'), { src: x, via: p.name });
    if (this.battlefield.includes(x) && !moved && this.table) this.table.notify(this, 'opponentPermanentEnters', x);
    if (this.battlefield.includes(x) && !moved) this.event('permanentEnters', p, { x, what: `${p.name} entered`, times: etbTimes });
    if (x.token && !moved) { this.event('youCreateToken', p, { x, what: `created ${p.name}` }); this.tokensCreated(p); }
    if (x.lore === 0 && !moved) this.advanceSaga(x);
    return x;
  }

  leave(x, to = 'graveyard', reason = null) {
    const i = this.battlefield.indexOf(x);
    if (i < 0) return;
    if (x.enchanting?.overlays) { const t = x.enchanting; t.overlays = t.overlays.filter(o => o.source !== x); (t.ctl ?? this).applyLayers(t); }
    // a replacement of dying ("if a creature an opponent controls would die, exile it instead"): it is exiled, it never
    // died (no death triggers); a replacement with more to do ("instead exile that card and create a token") does that for its controller
    const owner = x.card?.owner?.seat ?? this;
    // a finality counter (rule 122.1h): it would go to a graveyard from the battlefield, it is exiled instead
    if (to === 'graveyard' && x.counters?.finality > 0) { to = 'exile'; this.log(`${x.p.name} is exiled instead (finality counter)`); }
    // unearth (rule 702.84a): it would leave the battlefield in any way, it is exiled instead
    if (x.temporary === 'exile') to = 'exile';
    if (to === 'graveyard' && owner.graveyardReplacement()) { to = 'exile'; this.log(`${x.p.name} is exiled instead (${owner.graveyardReplacement().p.name})`); }
    if (to === 'graveyard' && isCreature(x.p)) {
      const r = this.dieReplacement(x);
      if (r) {
        to = 'exile';
        this.log(`${x.p.name} is exiled instead (${r.y.p.name})`);
        if (r.e.then) r.y.ctl?.fire(r.e.then, { src: r.y, via: r.y.p.name });
      }
    }
    this.battlefield.splice(i, 1);
    this.releaseHeld(x);
    this.leftThisTurn = (this.leftThisTurn ?? 0) + 1;
    if (to === 'graveyard' && isCreature(x.p)) this.diedThisTurn = (this.diedThisTurn ?? 0) + 1;
    // equipment on it falls off, an aura goes with it (rule 704.5m); "whenever equipped creature dies", "when enchanted
    // creature dies or is put into exile" trigger once its card is in its new zone (`subject`: the permanent that left)
    const attachedLeft = [];
    for (const y of this.battlefield.filter(y => y.equippedTo === x)) {
      y.equippedTo = null;
      if (to === 'graveyard' && isCreature(x.p)) attachedLeft.push([y, 'attachedDies']);
      if (to === 'graveyard' || to === 'exile') attachedLeft.push([y, 'attachedLeaves']);
      if (isAura(y.p) && this.battlefield.includes(y)) this.leave(y, 'graveyard');
    }
    this.leaveZone(x, to, reason);
    for (const [y, w] of attachedLeft) this.fire(y.p.effects.filter(e => e.when === w), { src: y, via: y.p.name, subject: x });
  }

  // the rest of leaving the battlefield: what was attached to it, the events, and its card's new zone
  leaveZone(x, to, reason) {
    if (x.equippedTo) { const was = x.equippedTo; x.equippedTo = null; this.loseAttachedHaste(x, was); this.fire(x.p.effects.filter(e => e.when === 'unattached'), { src: x, via: x.p.name, subject: was }); }
    if (x.aura && this.battlefield.includes(x.aura)) this.leave(x.aura, 'graveyard');
    if (x.attachedTo && this.battlefield.includes(x.attachedTo)) this.leave(x.attachedTo, 'graveyard');
    for (const y of this.lands()) if (y.bonus) y.bonus = y.bonus.filter(b => b.from !== x);
    if (reason === 'sacrifice') this.event('youSacrifice', x.p, { x, what: `sacrificed ${x.p.name}`, observers: [x] });
    // (creatureDies: any permanent of ours put into the graveyard from the battlefield; parsed filters say which types)
    if (to === 'graveyard' && !x.card?.owner) this.event('creatureDies', x.p, { x, what: `${x.p.name} ${isCreature(x.p) ? 'died' : 'went to the graveyard'}`, observers: [x] });
    if (to === 'graveyard' && isCreature(x.p) && this.table) this.table.notify(this, 'opponentCreatureDies', x);      // (the other players' "a creature an opponent controls dies")
    if (!x.card?.owner) this.event('permanentLeaves', x.p, { x, what: `${x.p.name} left the battlefield`, observers: [x] });
    // (a token has its own "when this token dies": rule 603.10a)
    if (x.token) { if (to === 'graveyard' && !x.card?.owner) this.fire([...x.p.effects.filter(e => e.when === 'dies'), ...this.grantedTo(x, 'dies')], { src: x, via: x.p.name }); return; }
    // a card we don't own goes to its owner's zone (a commander: its owner's command zone, rule 903.9a)
    if (x.card.owner) { if (x.card.p.commander && to !== 'hand' && to !== 'libraryTop') this.toOwner(x.card, 'commandZone'); else this.toOwner(x.card, to === 'exile' ? 'exile' : to === 'libraryTop' ? 'lib' : to === 'hand' ? 'hand' : 'gy', to === 'libraryTop'); return; }
    if (x.card.p.commander) { this.commandZone.push(x.card); return; }
    if (to === 'hand') this.hand.push(x.card); else if (to === 'exile') this.exile.push(x.card); else if (to === 'libraryTop') this.lib.unshift(x.card); else this.gy.push(x.card);
    // ("when this permanent is put into a graveyard from the battlefield, exile it and you gain 2 life", given as it was cast)
    if (to === 'graveyard' && x.thenExile && this.gy.includes(x.card)) { this.gy.splice(this.gy.indexOf(x.card), 1); this.exile.push(x.card); this.life += x.thenExile.life; this.log(`${x.p.name} is exiled from the graveyard`); }
    if (to === 'graveyard') this.fire([...x.p.effects.filter(e => e.when === 'dies'), ...this.grantedTo(x, 'dies')], { src: x, via: x.p.name });
  }

  // a control change ends (rule 613.1b): the permanent goes back to the player it was taken from, as it is (tapped,
  // with its counters); it doesn't leave the battlefield, so nothing triggers. Our equipment on it falls off, our auras
  // on it stay ours and go (a simplification: the aura would stay on the creature).
  giveBack(x) {
    const i = this.battlefield.indexOf(x);
    if (i < 0) return;
    const o = x.giveBack;
    delete x.giveBack; delete x.giveBackTurn; delete x.heldBy; delete x.heldTapped;
    if (x.enchanting?.overlays) { const t = x.enchanting; t.overlays = t.overlays.filter(v => v.source !== x); (t.ctl ?? this).applyLayers(t); }
    this.battlefield.splice(i, 1);
    for (const y of this.battlefield.filter(y => y.equippedTo === x)) {
      y.equippedTo = null;
      if (isAura(y.p)) this.leave(y, 'graveyard');
    }
    if (x.equippedTo) x.equippedTo = null;
    this.log(`${x.p.name} goes back to ${o.name}`);
    this.releaseHeld(x);
    if (o.seat) {                   // a real player (table): the same permanent, under its control again
      if (this.table?.alive(o.seat) === false) { this.toOwner(x.card, 'exile'); return; }
      delete x.card.owner;
      x.sick = true;
      o.seat.battlefield.push(x);
      Object.defineProperty(x, 'ctl', { value: o.seat, enumerable: false, configurable: true });
    } else o.battlefield.push(x.card);
  }

  // we give a permanent of ours to another player for good (rule 613.1b, "target opponent gains control of ~"): it
  // doesn't leave the battlefield, so nothing triggers. At a table it joins that player's permanents (still ours: its
  // card goes to our zones when it leaves); a goldfish opponent just keeps it (givenAway). Our equipment on it falls
  // off, our auras on it go.
  giveAway(x, o) {
    const i = this.battlefield.indexOf(x);
    if (i < 0) return;
    if (x.giveBack) { this.giveBack(x); return; }      // one we took goes back to its owner instead (a simplification)
    if (x.enchanting?.overlays) { const t = x.enchanting; t.overlays = t.overlays.filter(v => v.source !== x); (t.ctl ?? this).applyLayers(t); }
    this.battlefield.splice(i, 1);
    this.releaseHeld(x);
    for (const y of this.battlefield.filter(y => y.equippedTo === x)) { y.equippedTo = null; if (isAura(y.p)) this.leave(y, 'graveyard'); }
    if (x.equippedTo) x.equippedTo = null;
    this.log(`${x.p.name} goes to ${o.name}`);
    if (x.token) return;
    if (x.card.p.commander) { this.commandZone.push(x.card); return; }      // (a simplification: its owner moves it home)
    if (o.seat && this.table) {
      x.card.owner = this.table.views.get(this);
      x.sick = true;
      o.seat.battlefield.push(x);
      Object.defineProperty(x, 'ctl', { value: o.seat, enumerable: false, configurable: true });
    } else if (x.card.owner) x.card.owner.battlefield.push(x.card);      // an opponent's card we controlled joins its owner's cards (which goldfish opponent controls it changes nothing)
    else this.givenAway.push(x);
  }

  // control of permanents goes back to their owners (rule 613.1b, "each player gains control of all creatures they
  // own"): who 'each' - every permanent a player controls but doesn't own goes home; 'you' - only ours come back.
  // Nothing leaves the battlefield, so nothing triggers.
  ownersControl(who, filter) {
    const fits = x => !x.token && matchesFilter(filter, x.p);
    const games = this.table ? this.table.games : [this];
    const v = this.table?.views.get(this);
    for (const h of games) for (const x of h.battlefield.filter(x => fits(x) && x.card.owner && (who === 'each' || x.card.owner === v))) { x.giveBack = x.card.owner; h.giveBack(x); }
    if (!this.table) for (const x of this.givenAway.filter(fits)) {
      this.givenAway.splice(this.givenAway.indexOf(x), 1);
      x.sick = true; this.battlefield.push(x); this.log(`${x.p.name} comes back to us`);
    }
  }

  // "for as long as you control ~" / "... ~ remains on the battlefield": what the source took goes back once it leaves
  // or goes back itself (x.heldBy, effects.js gainControl)
  releaseHeld(src) {
    for (const y of this.battlefield.filter(y => y.heldBy === src)) { delete y.heldBy; this.giveBack(y); }
  }

  advanceSaga(x) {
    x.lore++;
    const roman = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi'][x.lore];
    const chapter = x.p.effects.filter(e => e.when?.startsWith('saga:') && e.when.slice(5).split(',').includes(roman));
    // the final chapter is read from the text (p.sagaFinal), also when its effect is out of scope; the Saga is
    // sacrificed once that chapter has resolved (rule 714.4), so a final chapter that exiles and returns it keeps it
    const last = x.p.sagaFinal ?? Math.max(0, ...x.p.effects.filter(e => e.when?.startsWith('saga:')).flatMap(e => e.when.slice(5).split(',')).map(r => ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi'].indexOf(r)));
    this.fire(x.lore >= last ? [...chapter, { do: 'sagaEnds', final: last }] : chapter, { src: x, via: x.p.name });
  }

  // ---------- setup ----------
  mulligan() {
    for (let m = 0; ; m++) {
      this.lib.push(...this.hand); this.hand = [];
      this.rnd.shuffle(this.lib);
      this.hand = this.lib.splice(0, 7);
      const { freeFirst = true, maxMulligans = 3 } = this.pilot.mulligan ?? {};
      const toBottom = freeFirst ? Math.max(0, m - 1) : m;       // multiplayer: the first mulligan is free
      if (this.pilot.keepHand(this.hand, 7 - toBottom) || m >= maxMulligans) {
        for (const c of this.pilot.chooseBottom(this.hand, toBottom)) { this.hand.splice(this.hand.indexOf(c), 1); this.lib.push(c); }
        this.rec.mull = m;
        for (const c of this.hand) this.rec.firstInHand[c.p.name] ??= 1;
        this.log(`mulligans: ${m}, keep ${this.names(this.hand)}`);
        return;
      }
    }
  }

  play() {
    this.setup();
    for (let t = 1; t <= this.turns; t++) this.takeTurn(t);
    return this.rec;
  }
  // the opening hand (and what starts on the battlefield)
  setup() {
    this.mulligan();
    for (const c of this.hand.filter(c => c.p.startsOnBattlefield)) {
      this.hand.splice(this.hand.indexOf(c), 1);
      this.log(`${c.p.name} starts on the battlefield (opening hand)`);
      this.enter(c, { how: 'opening hand' });
    }
  }

  // echo: "at the beginning of your upkeep, if this came under your control since the beginning of your last upkeep,
  // sacrifice it unless you pay its echo cost". The pilot pays when keeping it is worth more than what the payment takes
  // away this turn (Pilot.payEcho); the cost is mana (spent from the untapped sources now, before the land drop), a
  // discarded card or sacrificed lands. Not paid: it is sacrificed (its dies triggers fire).
  payEchoes() {
    for (const x of this.battlefield.filter(x => x.echoDue)) {
      delete x.echoDue;
      if (!this.battlefield.includes(x)) continue;
      const echo = x.p.alt.echo;
      if (this.pilot.payEcho(this, x, echo)) {
        if (echo.discard) this.discardChosen(echo.discard);
        else if (echo.sacrifice) for (let i = 0; i < echo.n; i++) this.sacrificeChosen(echo.sacrifice);
        else pay(this, buildPool(this), echo);
        this.log(`echo: pay for ${x.p.name}`);
      } else {
        this.log(`echo: ${x.p.name} is not paid, sacrifice it`);
        this.leave(x, 'graveyard', 'sacrifice');
      }
    }
    this.flush();
  }

  // cumulative upkeep (702.24): an age counter, then the cost once per age counter, or the permanent is sacrificed (the
  // pilot decides as for echo: what keeping it is worth against what the mana would have cast)
  payCumulative() {
    for (const x of this.battlefield.filter(x => x.p.alt?.cumulativeUpkeep)) {
      x.counters = { ...x.counters, age: (x.counters?.age ?? 0) + 1 };
      const k = x.counters.age, c = x.p.alt.cumulativeUpkeep;
      const cost = c.life ? null : { ...c, generic: (c.generic ?? 0) * k, ...Object.fromEntries(['W', 'U', 'B', 'R', 'G', 'C'].map(col => [col, (c[col] ?? 0) * k])), hybrid: Array.from({ length: k }, () => c.hybrid ?? []).flat() };
      const paid = c.life ? this.pilot.payCumulativeLife(this, x, c.life * k) : this.pilot.payEcho(this, x, cost);
      if (paid) {
        if (c.life) this.life -= c.life * k; else pay(this, buildPool(this), cost);
        this.log(`cumulative upkeep: pay ${c.life ? `${c.life * k} life` : `{${costMv(cost)}}`} for ${x.p.name}`);
      } else {
        this.log(`cumulative upkeep: ${x.p.name} is not paid, sacrifice it`);
        this.leave(x, 'graveyard', 'sacrifice');
      }
    }
    this.flush();
  }

  // ---------- a full game (table): this player's creatures that can block, and how dangerous this player is ----------
  blockers() {
    if (this.life <= 0) return [];
    return this.creatures().filter(x => !x.tapped && !x.shield?.phased && !this.keywordsOf(x).includes("can't block")).map(x => {
      const kw = x.p.keywords;
      return { x, owner: this, power: Math.max(0, this.powerOf(x)), toughness: this.toughnessOf(x), reach: kw.includes('reach') || kw.includes('flying') };
    });
  }
  threat() { return this.life <= 0 ? 0 : this.creatures().reduce((s, x) => s + Math.max(0, this.powerOf(x)), 0) + (this.battlefield.some(x => x.p.commander) ? 5 : 0); }

  // ---------- one turn ----------
  takeTurn(t) {
    this.turn = t; this.landsPlayed = 0; this.extraDrops = 0; this.dropsAllowed = 1; this.castFromGraveyard = null; this.inMain = false; this.combatDone = false;
    this.spellsThisTurn = 0; this.castThisTurn = []; this.turnEvents = []; this.drawsThisTurn = 0; this.creatureSpellsThisTurn = 0; this.diedThisTurn = 0; this.leftThisTurn = 0; this.oppLostLifeTurn = null;
    // what conditions about "this turn" compare against (src/engine/effects.js conditionMet)
    this.lifeGainedThisTurn = 0; this.tokensAtTurnStart = this.tokensMade ?? 0; this.gyAtTurnStart = new Set(this.gy);
    if (!this.table) this.wasMonarch = this.monarch;     // (at a table, set for every player at each turn's start)
    if (this.opposition && !this.table) growBoards(this);      // (at a table, the other players' own creatures block)
    if (this.tappedTreasures) { this.treasures += this.tappedTreasures; this.tappedTreasures = 0; }
    for (const x of this.battlefield) {
      // "doesn't untap during its controller's next untap step" (x.frozen, this untap step only); a stun counter: one
      // is removed instead of untapping it (rule 122.1d)
      const frozen = x.frozen; delete x.frozen;
      if (x.tapped && frozen) this.log(`${x.p.name} doesn't untap`);
      else if (x.tapped && x.counters?.stun > 0) { const { stun, ...rest } = x.counters; x.counters = stun > 1 ? { ...rest, stun: stun - 1 } : rest; this.log(`${x.p.name}: a stun counter instead of untapping`); }
      else if (x.tapped && x.p.keywords.includes("doesn't untap")) this.log(`${x.p.name} doesn't untap`);     // (an Aura on it: p.auraHarm)
      else if (!(x.p.mana?.noUntap && x.tapped)) x.tapped = false;
      x.sick = false; x.usedThisTurn = new Set(); x.usedCount = {};
      if (x.shield?.until === 'owner') delete x.shield;        // phased in again (src/engine/stack.js)
    }
    // "for as long as ~ remains tapped": the source untapped, what it took goes back
    for (const y of this.battlefield.filter(y => y.heldTapped && y.heldBy && !y.heldBy.tapped)) { delete y.heldBy; this.giveBack(y); }
    this.pool = []; this.openMana = [];
    if (this.table) this.table.notify(this, 'opponentUntap');      // (the other players' "untap ... during each other player's untap step")
    this.dayNightTurn();
    if (!this.table) this.expireLayers();      // (at a table: at the end of each turn, Table)
    (this.table ?? this).prevTurnSpells = (this.table ?? this).lastSpells ?? 0;      // "if no spells were cast last turn"
    (this.table ?? this).lastSpells = 0;
    if (this.table) for (const o of this.table.games) for (const x of o.battlefield) if (x.goaded === this) delete x.goaded;
    // suspend: remove a time counter; with the last one gone the card is cast for free
    for (const s of [...this.suspended]) this.tickSuspended(s, 1);
    for (const d of (this.delayed ?? []).filter(d => d.e.delay === 'upkeep')) { this.delayed.splice(this.delayed.indexOf(d), 1); runEffect(this, d.e, { ...d.ctx, delayedRun: true }); }
    this.payEchoes();
    this.payCumulative();
    if (this.initiative) this.venture('Undercity');      // (rule 725.2)
    this.trigger('upkeep');
    if (this.battlefield.some(x => x.p.effects.some(e => e.when === 'activated' && e.condition?.upkeep)) || this.gy.some(c => c.p.effects.some(e => e.stays && e.condition?.upkeep))) this.upkeepActions();
    if (this.table) this.table.notify(this, 'opponentUpkeep');
    // draw step (miracle: the first card drawn this turn may be cast for its miracle cost)
    this.inDrawStep = true;
    this.draw(1);
    this.inDrawStep = false;
    this.flush();
    const drawn = this.hand[this.hand.length - 1];
    if (drawn?.p.alt.miracle) this.tryMiracle(drawn);
    this.trigger('drawStep');
    if (this.table) this.table.notify(this, 'opponentDrawStep');

    // main phase
    this.inMain = true;
    this.playLand();
    this.pool = buildPool(this);
    this.reserve = this.table ? answerToHold(this) : null;      // an instant answer in hand: its mana stays open
    for (const x of [...this.battlefield]) if (x.lore !== undefined && x.lore > 0) this.advanceSaga(x);   // a copy: a saga that ends leaves the list
    this.trigger('mainPhase');
    this.rec.manaAt[t] = this.pool.length;
    this.log(`mana ${this.pool.length} (${this.pool.map(u => u.col).join(' ')})`);
    // a counting source whose count combat should grow stays untapped until after combat (holdForCombat)
    // (so does a permanent that plays its exiled card once the attack is made: src/engine/freecast.js)
    const forFree = heldForFreeCast(this), held = [...new Set([...this.holdForCombat(), ...forFree])];
    const heldUnits = this.pool.filter(u => forFree.includes(u.src) && !this.countedSource(u.src));
    if (held.length) {
      this.holding = new Set(held);
      const keep = this.pool.filter(u => !this.holding.has(u.src));
      this.pool.length = 0; this.pool.push(...keep);
      this.log(`kept for after combat: ${held.map(x => x.p.name).join(', ')}`);
    }
    try { this.actionLoop(false); } finally { this.holding = null; }
    this.emptyFloating();
    this.trigger('combat');
    this.combatDone = false;
    this.extraCombat = false; this.combatCount = 0; this.untapBeforeExtra = false;
    this.combat();
    this.flush();
    // "after this phase, there is an additional combat phase": at most one more per turn (the triggers that give it fire
    // again in that combat); an "untap all creatures" from before the first combat untaps for this one
    if (this.extraCombat) {
      this.log('additional combat phase'); this.extraCombat = 'done';
      if (this.untapBeforeExtra) for (const x of this.creatures()) x.tapped = false;
      this.combat();
      this.flush();
    }
    this.combatDone = true;
    this.emptyFloating();
    // (unless an untap in combat built the pool again with them in it)
    this.pool.push(...heldUnits.filter(u => this.battlefield.includes(u.src) && !u.src.tapped && !this.pool.some(o => o.src === u.src)));
    this.refreshCounted();          // (a count that grew in combat: Game.refreshCounted)
    this.actionLoop(false);
    this.trigger('postcombatMain');
    this.emptyFloating();
    this.actionLoop(true);          // end step: leftover mana for tap abilities, clues, ...
    this.inMain = false;
    this.rec.leftAt[t] = this.pool.length;

    // end of turn
    const poolBefore = this.pool.length;
    this.trigger('endStep');
    if (this.table) this.table.notify(this, 'opponentEndStep');
    // end-step untaps ("untap all lands you control"): that mana can still pay instants and activated abilities
    if (this.pool.length > poolBefore) {
      this.log(`end step: ${this.pool.length - poolBefore} mana untapped`);
      this.instantSpeed = true;
      try { this.actionLoop(true); } finally { this.instantSpeed = false; }
    }
    for (const d of (this.delayed ?? []).filter(d => d.e.delay === 'endStep')) { this.delayed.splice(this.delayed.indexOf(d), 1); runEffect(this, d.e, { ...d.ctx, delayedRun: true }); }   // "at the beginning of the next end step"
    if (this.monarch) { this.log('monarch: draw'); this.draw(1); }
    for (const x of this.battlefield.filter(x => x.temporary)) this.leave(x, x.temporary === 'exile' ? 'exile' : 'graveyard');
    for (const x of this.battlefield.filter(x => x.giveBack && !(x.giveBackTurn > t))) this.giveBack(x);      // "gain control of ... until end of turn" (or "of your next turn") ends
    for (const i of this.impulse.filter(i => i.until <= t)) this.exile.push(i.card);   // not played in time: stays in exile
    for (const b of this.borrowed.filter(b => b.until <= t)) this.toOwner(b.card, 'exile');
    this.borrowed = this.borrowed.filter(b => b.until > t);
    this.impulse = this.impulse.filter(i => i.until > t);
    const maxHand = this.battlefield.some(x => x.p.effects.some(e => e.do === 'noMaxHandSize')) ? Infinity : 7;
    // a discard can trigger a draw ("whenever you discard ..."): cleanup then happens again
    for (let i = 0; i < 25 && this.hand.length > maxHand; i++) this.discardChosen(this.hand.length - maxHand);
    // cards over the maximum (a "no maximum hand size" permanent may leave before the rule checks look)
    this.handAtCleanup = maxHand === Infinity ? 0 : this.hand.length;
    if (this.table) this.openMana = this.pool;      // untapped: for instants in the other players' turns (src/engine/stack.js)
    this.cityBlessing();

    if (this.extraTurns > 0 && !this.table) {      // (at a table, the table gives the extra turn)
      this.extraTurns--; this.log('extra turn: the opponents skip their turns'); }
    else {
      if (!this.table) for (const o of this.opps) o.takeTurn(this);      // (at a table the real players take their own turns)
      // (in their turns: "during your turn" no longer holds)
      if (this.opposition && !this.table) { this.theirTurn = true; opponentsInteract(this); this.theirTurn = false; }     // their removal and wipes (src/engine/opposition.js)
    }
    this.log(`end: hand ${this.names(this.hand)} | battlefield ${this.battlefield.map(x => x.p.name + (x.token ? ' (token)' : '')).join(', ')}${this.treasures ? ` | ${this.treasures} treasure` : ''} | graveyard ${this.gy.length}`);
    this.rec.landsAt[t] = this.lands().length;
    // the board and the cards: creatures on the battlefield, tokens made so far, cards drawn beyond the draw step
    this.rec.creaturesAt[t] = this.creatures().length;
    this.rec.tokensMadeAt[t] = this.tokensMade ?? 0;
    this.rec.extraDrawsAt[t] = Math.max(0, (this.drawnTotal ?? 0) - t);
    for (const c of this.hand) if (!c.p.land) {
      this.rec.inHandTurns[c.p.name] = (this.rec.inHandTurns[c.p.name] ?? 0) + 1;
      if (costMv(c.p.cost) <= (this.rec.manaAt[t] ?? 0)) this.rec.heldAffordable[c.p.name] = (this.rec.heldAffordable[c.p.name] ?? 0) + 1;
    }
    this.rec.damageAt[t] = this.oppLife.reduce((s, l) => s + (40 - Math.max(0, l)), 0);
    this.rec.handLandsAt[t] = this.hand.filter(c => c.p.land).length;
    this.rec.colorsAt[t] = [...colorsAvailable(this)];
    this.goals.forEach((goal, i) => {
      if (this.rec.goals[i] === null && evaluate(this, goal.when)) { this.rec.goals[i] = t; this.log(`goal reached: ${goal.name}${goal.byTurn && t > goal.byTurn ? ` (late: target was turn ${goal.byTurn})` : ""}`); }
      if (t === goal.byTurn && this.rec.goals[i] === null) this.rec.goalMissing[i] = missing(this, goal.when);
    });
    this.flush();
    if (this.invariants) this.checkInvariants();
  }

  // something an opponent did: our permanents' triggers on it ("whenever an opponent casts ...", "... land an opponent controls enters")
  // (at a table opp is that player's seat view: its seat is ctx.defender, the player "that player sacrifices a creature"
  // in an opponent's upkeep trigger aims at)
  opponentEvent(when, opp, card = null, amount = null) {
    if (when === 'opponentFirstSpell') {
      const now = opp.seat ? opp.seat.turn : this.turn;
      const seen = (opp.firstSpellSeen ??= new Map());
      if (seen.get(this) === now) return;
      seen.set(this, now);
    }
    for (const x of [...this.battlefield]) {
      // (a filter on the opponent's spell: "whenever an opponent casts a creature spell"; "their second spell each turn")
      let effects = x.p.effects.filter(e => e.when === when && (!card || !e.on || matchesEvent(e.on, card.p, { x: card, nth: oppNth(when, opp, e.on) })));
      if (!effects.length || !this.battlefield.includes(x)) continue;
      const ctx = { src: x, via: x.p.name, opp, oppCard: card, subject: card, amount, defender: opp.seat ?? null };
      // "unless that player pays {1}": paid, the taxed part doesn't happen
      const taxed = effects.find(e => e.tax !== undefined);
      // "they may tap that permanent. if they don't, ...": tapped when that costs them nothing (no mana or attack this turn)
      if (taxed?.tax === 'tapIt') {
        if (card?.p && this.tapsForIt(card)) { if (this.table) card.tapped = true; this.log(`${opp.name ?? 'an opponent'} taps ${card.p.name} (${x.p.name})`); continue; }
        effects = effects.map(({ tax, ...e }) => e);
      } else
      if (taxed && conditionMet(this, taxed.condition, ctx) && this.opponentPays(opp, taxed.tax, ctx)) effects = effects.filter(e => e.tax === undefined);
      if (effects.length) this.fire(effects, ctx);
    }
  }

  tapsForIt(x) { return !x.p.mana && !x.p.effects.some(e => e.when === 'activated' && e.tap) && !(isCreature(x.p) && x.p.keywords.includes('haste')); }

  // The one rule for what an opponent pays when our trigger on its action gives it the choice ("unless that player pays
  // {N}", "that player may pay {N}. if the player doesn't, ..."): it pays from mana it has open and never taps more for
  // it. In its own turn that is its pool, and it keeps enough for the cheapest spell in its hand it could still cast (it
  // doesn't give up its next play); in another player's turn it is what it left untapped. In its upkeep and draw step
  // nothing is open yet (the pool fills in the main phase): it doesn't pay. A simulated opponent (goldfish) has no pool:
  // its open mana is its lands minus what it spent this turn (Opponent.open), and it pays the same way.
  opponentPays(opp, tax, ctx) {
    const n = typeof tax === 'number' ? tax : countOf(this, tax, ctx);
    if (!(n > 0)) return true;
    const seat = opp.seat;
    if (!seat) {
      if ((opp.open ?? 0) < n) return false;
      opp.open -= n; this.log(`${opp.name} pays {${n}} (${ctx.via})`);
      return true;
    }
    const own = this.table.active === seat;
    const mana = own ? seat.pool : (seat.openMana ??= []);
    const next = own ? seat.hand.filter(c => !c.p.land && costMv(c.p.cost) <= mana.length).map(c => costMv(c.p.cost)) : [];
    const cost = { generic: n, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] };
    if (mana.length - (next.length ? Math.min(...next) : 0) < n || !pay(seat, mana, cost, { dry: true })) return false;
    pay(seat, mana, cost);
    seat.log(`pays {${n}} (${ctx.via})`);
    return true;
  }

  // a borrowed card cast for free right away (the caller asked freeOption before it took the card)
  castBorrowedNow(card) {
    const c = this.borrowed.some(b => b.card === card) && freeOption(this, card, 'borrowed');
    if (c) this.cast(c);
  }

  // an opponent's card we may cast or play (until: the last turn of ours it can be used; Infinity = as long as it stays exiled)
  borrow(card, terms) {
    // saved: cards that may only be cast through another effect of the card that saved them (it names the card)
    this.borrowed.push({ card, owner: card.owner, free: !!terms.free, anyMana: !!terms.anyMana, play: !!terms.play, until: terms.until ?? this.turn, saved: terms.saved ?? null, src: terms.src ?? null });
    this.log(`may ${terms.free ? 'cast for free' : 'cast'}: ${card.p.name} (${card.owner.name}'s card)`);
  }

  // rules the engine must never break (test/engine-fuzz.js runs random decks with these checks on)
  checkInvariants() {
    const fail = msg => { throw new Error(`turn ${this.turn}: ${msg}`); };
    const cards = this.lib.length + this.hand.length + this.gy.length + this.exile.length + this.commandZone.length
      + this.battlefield.filter(x => !x.token && !x.card.owner).length + this.impulse.length + this.suspended.length + this.givenAway.length;
    if (!this.table) this.opps.forEach((o, i) => {
      const theirs = o.size() + this.borrowed.filter(b => b.owner === o).length + this.battlefield.filter(x => x.card.owner === o).length;
      if (theirs !== this.oppSizes[i]) fail(`${o.name} has ${theirs} cards, expected ${this.oppSizes[i]}`);
    });
    if ([...this.gy, ...this.hand, ...this.lib, ...this.exile].some(c => c.owner)) fail("an opponent's card is in one of our zones");
    const away = this.table ? this.table.awayCards(this) : 0;     // ours, but with another player (they stole or cast it)
    if (cards + away !== this.size) fail(`${cards + away} cards in all zones, expected ${this.size}`);
    const ids = [...this.lib, ...this.hand, ...this.gy, ...this.exile, ...this.commandZone, ...this.impulse.map(i => i.card), ...this.suspended.map(s => s.card), ...this.battlefield.filter(x => !x.token).map(x => x.card)].map(c => c.id);
    if (new Set(ids).size !== ids.length) fail('a card is in two zones at once');
    // state-based actions (rule 704.5): no planeswalker without loyalty, no creature with 0 toughness or lethal damage
    if (this.table) for (const o of this.table.games) if (this.table.out?.has(o)) {
      if (o.battlefield.length) fail(`${o.name} left the game but still has ${o.battlefield.length} permanents`);
      if (this.table.games.some(q => q.battlefield.some(x => x.card?.owner?.seat === o))) fail(`a permanent of ${o.name} (out of the game) is still on the battlefield`);
    }
    for (const x of this.battlefield) if (this.sbaDoomed(x)) fail(`${x.p.name} (${this.sbaDoomed(x)}: ${this.powerOf(x)}/${this.toughnessOf(x)}, ${x.marked ?? 0} damage, loyalty ${x.loyalty}) is still on the battlefield`);
    if (this.treasures < 0 || this.clues < 0) fail(`negative tokens: ${this.treasures} treasures, ${this.clues} clues`);
    if (this.handAtCleanup > 7) fail(`${this.handAtCleanup} cards in hand after cleanup`);
    if (this.battlefield.some(x => x.temporary)) fail('a temporary creature stayed');
    if (this.landsPlayed > this.dropsAllowed) fail(`${this.landsPlayed} lands played with ${this.dropsAllowed} land drops`);
    for (const x of this.battlefield) if (x.land && !x.land.produces) fail(`land without mana data: ${x.p.name}`);
  }

  trigger(when) {
    for (const x of [...this.battlefield]) {
      if (!this.battlefield.includes(x)) continue;
      const effects = x.p.effects.filter(e => e.when === when);
      if (effects.length) this.fire(effects, { src: x, via: x.p.name });
    }
    graveyardTriggers(this, when, when);
    this.flush();
  }

  tryMiracle(card) {
    const pool = buildPool(this);
    const cost = card.p.alt.miracle;
    if (this.pilot.castValue(this, card) < 20 || !pay(this, pool, cost, { dry: true })) return;
    this.pool = pool;
    this.inMain = true;
    this.cast({ card, from: 'hand', cost, how: 'miracle' });
    this.inMain = false;
  }

  // static permissions (F7): "you may play lands / cast spells from the top of your library", "... from your graveyard"
  // (a permission under a condition, "as long as ..., you may cast creature spells from the top": only while it holds)
  // (of a mode chosen as it entered: only while that mode is the chosen one)
  permissions(kind) { return this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === kind && (e.entryMode === undefined || e.entryMode === (y.chosenMode ?? 0)) && (!e.condition || conditionMet(this, e.condition, { src: y }))).map(e => ({ e, y }))); }
  topPlayable(card, land) {
    return this.permissions('playFromTop').find(({ e }) => (land ? e.lands : e.spells.some(on => matchesEvent(on, card.p))));
  }
  graveyardPlayable(card, land) {
    this.gyUsed ??= {};
    if (this.gyUsed.turn !== this.turn) this.gyUsed = { turn: this.turn };
    // (with terms for the spell, or for this turn only: src/engine/graveyard.js graveyardWays)
    return [...this.permissions('playFromGraveyard'), ...(land ? livePermits(this).map(t => ({ e: t.e, y: { id: t.id } })) : [])].find(({ e, y }) => {
      if (land) return e.lands && !(e.perType && this.gyUsed[`${y.id}:land`]) && !(e.oncePerTurn && this.gyUsed[y.id]) && (!e.landsOn || matchesEvent(e.landsOn, card.p)) && canPayExtra(this, card, e.extra);
      if (hasTerms(e) || (e.oncePerTurn && this.gyUsed[y.id])) return false;
      const on = e.spells.find(on => matchesEvent(on, card.p));
      if (!on) return false;
      if (e.perType) return card.p.types.some(t => on.types.includes(t.toLowerCase()) && !this.gyUsed[`${y.id}:${t}`]);
      return true;
    });
  }
  useGraveyardPermission(card, land) {
    const perm = this.graveyardPlayable(card, land);
    if (!perm) return;
    const { e, y } = perm;
    if (e.oncePerTurn) this.gyUsed[y.id] = true;
    if (land && e.extra) payExtra(this, card, e.extra);
    if (e.perType) {
      if (land) this.gyUsed[`${y.id}:land`] = true;
      else { const t = card.p.types.find(t => e.spells[0].types.includes(t.toLowerCase()) && !this.gyUsed[`${y.id}:${t}`]); this.gyUsed[`${y.id}:${t}`] = true; }
    }
    return e;
  }

  // the lands we may play this turn (dropsAllowed: the most it has been, for checkInvariants)
  landDrops() {
    const drops = 1 + this.extraDrops + this.battlefield.reduce((s, x) => s + x.p.effects.filter(e => e.do === 'extraLand' && e.when === 'static').reduce((t, e) => t + (e.n ?? 1), 0), 0);
    this.dropsAllowed = Math.max(this.dropsAllowed ?? 0, drops);
    return drops;
  }
  playLand() {
    const drops = this.landDrops();
    if (this.landsPlayed >= drops) return false;
    const options = [];
    for (const card of this.hand) {
      if (card.p.land) options.push({ card, land: card.p.land, from: 'hand' });
      else if (card.p.backLand) options.push({ card, land: card.p.backLand, from: 'hand' });
    }
    for (const i of this.impulse) if (i.card.p.land) options.push({ card: i.card, land: i.card.p.land, from: 'exile' });
    for (const b of this.borrowed) if (b.play && !b.saved && b.card.p.land) options.push({ card: b.card, land: b.card.p.land, from: 'borrowed' });
    if (this.lib[0]?.p.land && this.topPlayable(this.lib[0], true)) options.push({ card: this.lib[0], land: this.lib[0].p.land, from: 'libraryTop' });
    for (const c of this.gy) if (c.p.land && this.graveyardPlayable(c, true)) options.push({ card: c, land: c.p.land, from: 'graveyard' });
    if (!options.length) return false;
    const choice = this.pilot.chooseLand(this, options);
    if (!choice) return false;
    const { card, land } = choice;
    const from = options.find(o => o.card === card).from;
    let permit = null;
    if (from === 'exile') this.impulse = this.impulse.filter(i => i.card !== card);
    else if (from === 'borrowed') { this.borrowed = this.borrowed.filter(b => b.card !== card); this.markNotOwned(); }
    else if (from === 'libraryTop') this.lib.shift();
    else if (from === 'graveyard') { permit = this.useGraveyardPermission(card, true); this.gy.splice(this.gy.indexOf(card), 1); }
    else this.hand.splice(this.hand.indexOf(card), 1);
    this.landsPlayed++;
    this.rec.landPlayed[card.p.name] ??= this.turn;
    this.log(`land ${card.p.name}${card.p.land ? '' : ' (back face)'}${this.entersTapped(land, card) ? ' (tapped)' : ''}`);
    const entered = this.enter(card, { tapped: this.entersTapped(land, card), how: 'land', asLand: land });
    this.event('youPlayLand', card.p, { card, from, what: `played ${card.p.name} from ${from}` });
    if (entered && permit?.thenExile) entered.thenExile = permit.thenExile;
    if (this.table) this.table.notify(this, 'opponentLandEnters', card);
    return true;
  }

  // ---------- plays ----------
  // untapped permanents to tap for a "tap an untapped … you control" cost: those that make no mana first
  // (attached: the permanent it enchants has the ability, "enchanted land has "{T}: ...""; that one, or a land of ours
  // ("lands you control have ..."), is tapped for the ability instead of for its mana, so the mana must still be there)
  tapOtherChoice(x, t) {
    const free = y => !y.tapped && !(isCreature(y.p) && y.sick) && (!(y.land ? landCanTap(this, y) : y.p.mana) || this.pool.some(u => u.src === y));
    if (t.attached) return x.equippedTo && free(x.equippedTo) ? [x.equippedTo] : [];
    if (t.filter?.type === 'land') return this.battlefield.filter(y => y !== x && y.land && free(y));
    return this.battlefield.filter(y => y !== x && !y.tapped && matchesFilter(t.filter, y.p))
      .sort((a, b) => (a.land || a.p.mana ? 1 : 0) - (b.land || b.p.mana ? 1 : 0));
  }

  // "exile N cards from your graveyard" as a cost: the least useful ones
  exileFromGraveyard({ n, filter }, except = null) {
    for (const c of this.pilot.delveOrder(this, this.gy.filter(c => c !== except && matchesFilter(filter, c.p))).slice(0, n)) { this.gy.splice(this.gy.indexOf(c), 1); this.exile.push(c); }
  }

  // "you win the game": recorded (the game is played on, so the other measures stay comparable)
  win(via) {
    if (this.rec.wonTurn !== null) return;
    this.rec.wonTurn = this.turn; this.rec.wonVia = via ?? null;
    this.log(`you win the game (${via ?? 'unknown'})`);
  }

  // the monarch (rule 724): one player at a time. At a table the table holds it (table.monarch: that player's game); in a
  // goldfish game this.monarchHolder is 'you', the index of the opponent who is the monarch, or nothing
  get monarch() { return this.table ? this.table.monarch === this : this.monarchHolder === 'you'; }
  // who is the monarch: 'you', an opponent's index (in this.opps / this.oppLife), or null: there is no monarch
  monarchWho() {
    if (!this.table) return this.monarchHolder ?? null;
    const m = this.table.monarch;
    return !m ? null : m === this ? 'you' : this.table.others(this).indexOf(m);
  }
  // a player becomes the monarch ('you' or an opponent's index). The monarch becoming it again is no change (no trigger);
  // "you can't become the monarch this turn" (noMonarchTurn) stops it for us
  becomeMonarch(who = 'you') {
    if (who === 'you' && this.noMonarchTurn === this.turn) return;
    if (who === null || who === undefined || this.monarchWho() === who) return;
    if (this.table) { const o = who === 'you' ? this : this.table.others(this)[who]; if (o && this.table.alive(o)) this.table.setMonarch(o); return; }
    if (who !== 'you' && !(this.oppLife[who] > 0)) return;
    this.monarchHolder = who;
    this.log(who === 'you' ? 'you become the monarch' : `opponent ${who + 1} becomes the monarch`);
    this.monarchChanged(who);
  }
  // this player's triggers on a new monarch ('you' or an opponent's index): "whenever you / an opponent / a player
  // becomes the monarch" (on.who), and permanents exiled "until an opponent becomes the monarch" come back
  monarchChanged(who) {
    if (who !== 'you') for (const x of [...(this.untilMonarch ?? [])]) this.returnUntilMonarch?.(x);
    for (const y of [...this.battlefield]) for (const e of y.p.effects.filter(e => e.when === 'becomesMonarch')) {
      const w = e.on?.who ?? 'any';
      const opp = who === 'you' ? null : this.opps[who];
      if (w === 'any' || (w === 'you') === (who === 'you')) this.fire([e], { src: y, via: y.p.name, ...(opp ? { opp, oppIndex: who, defender: opp.seat ?? null } : {}) });
    }
  }
  // combat damage from a creature to the monarch makes its controller the monarch (rule 724.2): to (the player dealt
  // damage) is 'you' or an opponent's index, from 'you' or an opponent's index
  combatDamageToMonarch(to, from) {
    if (this.monarchWho() === to && to !== from) this.becomeMonarch(from);
    if (this.initiativeWho() === to && to !== from) this.takeInitiative(from);
  }

  // the initiative (rule 725): one player holds it, like the monarch (table.initiative at a table, else
  // this.initiativeHolder). Taking it - even when you have it - ventures into Undercity, so does having it at the
  // beginning of your upkeep; combat damage to its holder gives it to the attacking player (combatDamageToMonarch)
  get initiative() { return this.table ? this.table.initiative === this : this.initiativeHolder === 'you'; }
  initiativeWho() {
    if (!this.table) return this.initiativeHolder ?? null;
    const m = this.table.initiative;
    return !m ? null : m === this ? 'you' : this.table.others(this).indexOf(m);
  }
  takeInitiative(who = 'you') {
    if (this.table) { const o = who === 'you' ? this : this.table.others(this)[who]; if (o && this.table.alive(o)) this.table.setInitiative(o); return; }
    if (who !== 'you') { if (this.oppLife[who] > 0) { this.initiativeHolder = who; this.log(`opponent ${who + 1} takes the initiative`); } return; }
    this.initiativeHolder = 'you';
    this.log('you take the initiative');
    this.venture('Undercity');
  }
  // venture into the dungeon (rule 701.49): enter the first room of a dungeon (Undercity only through the initiative;
  // otherwise the pilot's pick, Lost Mine of Phandelver: four rooms to complete, none that hurts us), or move on to the
  // next room the pilot values most; the room's ability resolves; the last room completes the dungeon (dungeonsDone,
  // "whenever you complete a dungeon")
  venture(only = null) {
    let d = this.dungeon;
    if (!d) d = this.dungeon = { name: only ?? 'Lost Mine of Phandelver', room: 0 };
    else {
      const next = DUNGEONS[d.name][d.room][2];
      const worth = i => roomEffects(d.name, i).reduce((s, e) => s + (this.pilot?.effectValue?.(this, e, {}) ?? 0), 0);
      d.room = next.reduce((best, i) => (worth(i) > worth(best) ? i : best), next[0]);
    }
    const [room, , next] = DUNGEONS[d.name][d.room];
    this.log(`venture: ${room} (${d.name})`);
    runEffects(this, roomEffects(d.name, d.room), { via: room });
    if (!next.length) {
      (this.dungeonsDone ??= []).push(d.name);
      this.dungeon = null;
      this.log(`you complete ${d.name}`);
      this.trigger('completeDungeon');
    }
  }

  // ascend: ten or more permanents with an ascend card out gives the city's blessing for the rest of the game
  cityBlessing() {
    if (!this.blessing && this.battlefield.length >= 10 && this.battlefield.some(x => x.p.keywords.includes('ascend'))) { this.blessing = true; this.log("you get the city's blessing"); }
    return !!this.blessing;
  }

  // a transforming double-faced card turns into its back face (no new enter-the-battlefield; one way only)
  transform(x) {
    // both ways: a back face transforms back to its front (rule 712); overlays stay (layers)
    const cur = x.baseP ?? x.p;
    const to = cur.back ? { ...cur.back, commander: cur.commander, front: cur.name, frontP: cur } : cur.frontP;
    if (!to) return;
    this.log(`${cur.name} transforms into ${to.name}`);
    if (x.overlays) { x.baseP = to; this.applyLayers(x); } else x.p = to;
    const back = to;
    x.land = back.land ? { ...back.land } : null;
    if (x.land) x.sick = false;
    this.pool = this.pool.filter(u => u.src !== x);
  }

  // face-down permanents (rule 708): a 2/2 creature with no name, abilities, types or cost; x.card is the real card (its
  // zone changes, turning it face up). how: 'cast' (morph, megamorph, disguise cast face down for {3}), 'manifest', 'cloak'
  enterFaceDown(card, { how, via = null }) {
    const x = this.enter({ ...card, p: FACE_DOWN }, { how: how === 'cast' ? 'faceDown' : how, via });
    if (!x) return null;
    x.card = card; x.faceDown = true; x.faceDownHow = how;
    return x;
  }
  // what turning a face-down permanent face up costs (rule 702.37e, 702.168d, 701.40b): its morph, megamorph or disguise
  // cost; a manifested or cloaked creature card also for its mana cost. null: it can't be turned face up.
  turnUpCost(x) {
    const p = x.card?.p;
    if (!x.faceDown || !p) return null;
    const alt = p.alt?.morph ?? p.alt?.megamorph ?? p.alt?.disguise;
    if (alt && typeof alt === 'object') return alt;
    return x.faceDownHow !== 'cast' && isCreature(p) && !p.cost?.X ? p.cost : null;
  }
  // turning it face up (a special action, rule 116.2b: it doesn't use the stack); megamorph adds a +1/+1 counter;
  // "when ~ is turned face up" and "whenever a permanent you control is turned face up" trigger (rule 708.8)
  turnFaceUp(x) {
    const card = x.card;
    if (!x.faceDown || !card) return;
    x.faceDown = false;
    if (x.overlays) { x.baseP = card.p; this.applyLayers(x); } else x.p = card.p;
    x.land = card.p.land ? { ...card.p.land } : null;
    this.log(`turn ${card.p.name} face up`);
    this.use(card.p.name);
    if (card.p.alt?.megamorph && typeof card.p.alt.megamorph === 'object') this.addCounters(x, '+1/+1', 1);
    this.event('turnedFaceUp', x.p, { x, what: `${card.p.name} turned face up` });
  }

  // equip: attach x to creature c; haste lets it act now, a toughness boost can kill it (state-based action)
  attach(x, c) {
    const was = x.equippedTo;
    x.equippedTo = c;
    if (was && was !== c) { this.loseAttachedHaste(x, was); this.fire(x.p.effects.filter(e => e.when === 'unattached'), { src: x, via: x.p.name, subject: was }); }
    this.log(isAura(x.p) ? `enchant ${c.p.name} with ${x.p.name}` : `equip ${x.p.name} to ${c.p.name}`);
    const b = x.p.equipBoost;
    if ((b?.haste || attachedParts(this, x, c).some(part => part.haste)) && c.sick) {
      c.sick = false;
      c.hasteBy = x;
      if (c.p.mana && !c.tapped && !c.p.mana.cost) this.pool.push(...unitsOf(c.p.mana.produces, c.p.mana.amount ?? 1, 'rock', c));
    }
    if (isCreature(c.p) && this.toughnessOf(c) <= 0) { this.log(`${c.p.name} has 0 toughness`); this.leave(c, 'graveyard'); }
  }

  // haste an attachment gave holds only while it stays attached: a creature that arrived this turn and hasn't used it
  // yet (still untapped) is summoning-sick again when the attachment moves or leaves; its mana not spent yet goes too
  loseAttachedHaste(x, c) {
    if (!c || c.hasteBy !== x) return;
    delete c.hasteBy;
    if (c.arrived !== this.turn || c.tapped || !this.battlefield.includes(c) || this.keywordsOf(c).includes('haste') || this.staticHaste(c.p)) return;
    c.sick = true;
    for (let i = this.pool.length - 1; i >= 0; i--) if (this.pool[i].src === c) this.pool.splice(i, 1);
  }

  // an equipment's or aura's boost: a number, or per count ("+1/+1 for each enchantment you control")
  boost(y, k, c = y.equippedTo) {
    const b = y.p.equipBoost;
    if (!b) return 0;
    const one = part => part.per ? (part[k] ?? 0) * countOf(this, part.per, { src: y }) : (part[k] ?? 0);
    return one(b) + attachedParts(this, y, c).reduce((t, part) => t + one(part), 0);
  }
  // the parts of an equipment's or aura's boost that hold on creature c ("as long as equipped creature is legendary, it has
  // hexproof": `is`, a subject c must match; "... as long as you control a black or green permanent": `condition`)
  attachedParts(y, c = y.equippedTo) { return attachedParts(this, y, c); }

  toughnessOf(c) {
    return this.basePT(c, 'toughness') + (c.counters?.['+1/+1'] ?? 0) - (c.counters?.['-1/-1'] ?? 0) + this.pumped(c, 'toughness')
      + this.battlefield.filter(y => y.equippedTo === c).reduce((s, y) => s + this.boost(y, 'toughness'), 0);
  }

  // damage or life loss to opponents: "each", the one with the least life left, or (who: a number) that opponent;
  // all at 0: the game is won
  // the opponent a damage or life loss to one opponent hits: the one with the least life left (an index, -1: none left)
  drainTarget(except = []) {
    return this.oppLife.map((l, i) => i).filter(i => this.oppLife[i] > 0 && !except.includes(i)).sort((a, b) => this.oppLife[a] - this.oppLife[b])[0] ?? -1;
  }
  // damage dealt to an opponent this turn, per opponent ("if an opponent was dealt 7 or more damage this turn")
  noteDamage(i, n) {
    if (this.dealt?.key !== this.turnKey) this.dealt = { key: this.turnKey, by: this.oppLife.map(() => 0) };
    this.dealt.by[i] += n;
  }
  drain(n, who, via, damage = null) {
    if (!(n > 0)) return;
    const alive = this.oppLife.map((l, i) => i).filter(i => this.oppLife[i] > 0);
    const hit = typeof who === 'number' ? alive.filter(i => i === who) : who === 'each' ? alive : [this.drainTarget()].filter(i => i >= 0);
    // damage (not life loss): the damage modifiers apply, per player
    const amount = i => damage ? this.modDamage(n, { ...damage, target: this.table?.others(this)[i] ?? null, toPlayer: true }) : n;
    if (damage) n = amount(hit[0]);
    for (const i of hit) { this.oppLife[i] -= amount(i); if (damage) this.noteDamage(i, amount(i)); }
    if (hit.length) this.oppLostLifeTurn = this.turn;
    if (hit.length) this.log(`${n} to ${who === 'each' ? 'each opponent' : 'an opponent'} (${via ?? ''}): ${this.oppLife.map(l => Math.max(0, l)).join('/')}`);
    if (this.oppLife.every(l => l <= 0)) this.win(`damage (${via ?? ''})`);
  }

  // combat (goldfish: no blockers): creatures that don't need their tap attack the opponent with the least life left
  // crew N: tap creatures that can't attack this turn anyway (summoning-sick, defender, no power) so a vehicle can attack;
  // ready attackers crew it only when the vehicle hits harder than they would
  crewVehicles() {
    const crewed = [];
    const powerOf = x => Math.max(0, (Number(x.p.power) || 0) + (x.counters?.['+1/+1'] ?? 0) - (x.counters?.['-1/-1'] ?? 0));
    const tapsForMore = x => x.p.mana || x.p.tapMana || x.p.effects.some(e => e.when === 'activated' && e.tap);
    for (const v of this.battlefield.filter(x => x.p.crew && !x.tapped && !isCreature(x.p) && !x.temporary && (x.arrived < this.turn || x.p.keywords.includes('haste')))) {
      const idle = this.creatures().filter(x => !x.tapped && (x.sick || x.p.keywords.includes('defender') || !powerOf(x)) && !(tapsForMore(x) && !x.sick))
        .sort((a, b) => powerOf(b) - powerOf(a));
      const ready = this.creatures().filter(x => !x.tapped && !x.sick && !x.p.keywords.includes('defender') && powerOf(x) > 0 && !tapsForMore(x) && !x.temporary)
        .sort((a, b) => powerOf(a) - powerOf(b));
      const crew = [];
      let power = 0, lost = 0;
      for (const x of [...idle, ...ready]) {
        if (power >= v.p.crew) break;
        crew.push(x); power += powerOf(x);
        if (ready.includes(x)) lost += powerOf(x);
      }
      if (power < v.p.crew || (lost && lost >= powerOf(v))) continue;
      for (const x of crew) x.tapped = true;
      this.log(`crew ${v.p.name} with ${crew.map(x => x.p.name).join(', ')}`);
      crewed.push(v);
    }
    return crewed;
  }

  // the creatures that attack this turn (untapped, not summoning-sick, not needed for mana or a tap ability it can use)
  attackers() {
    return this.creatures().filter(x => !x.tapped && !x.sick && !x.p.keywords.includes('defender') && !x.temporary && !x.shield?.phased
      && !this.keywordsOf(x).includes("can't attack")
      && !(x.land && x.arrived === this.turn && !x.p.keywords.includes('haste'))
      && (x.p.keywords.includes('vigilance') || x.overlays?.length || (!x.p.mana && !x.p.tapMana && !x.p.effects.some(e => e.when === 'activated' && e.tap && !this.tapOtherShort(x, e)))));
  }
  // a tap ability that also taps other creatures we don't have enough of ("tap ten untapped Elves you control") can't be
  // activated this turn: it doesn't keep its creature home
  tapOtherShort(x, e) { return !!e.tapOther && this.tapOtherChoice(x, e.tapOther).length < e.tapOther.n; }
  // this turn's pumps on a creature ("+2/+2 until end of turn"; at a table they end with the turn they are in: Table)
  pumped(x, k) { return x.pump && (this.table || x.pump.turn === this.turn) ? (x.pump[k] ?? 0) : 0; }
  // the color most common among the other players' creatures (for "protection from the color of your choice")
  commonOpposingColor() {
    const n = { W: 0, U: 0, B: 0, R: 0, G: 0 };
    for (const o of this.table?.others(this) ?? []) for (const x of o.creatures()) for (const c of Object.keys(n)) if (x.p.cost?.[c] > 0) n[c]++;
    return Object.entries(n).sort((a, b) => b[1] - a[1])[0][0];
  }
  // state-based actions (rule 704.5), whenever a player would receive priority: a creature with 0 or less toughness goes
  // to the graveyard, one with lethal damage is destroyed (indestructible and regeneration apply), a planeswalker
  // without loyalty goes to the graveyard; again until nothing changes (one leaving can lower another's toughness).
  // (a creature whose "*" toughness the profile can't count is left alone: its size is unknown, not 0)
  stateBased() {
    for (let guard = 0; guard < 20; guard++) {
      // an aura whose creature is gone goes to the graveyard (rule 704.5m)
      for (const y of this.battlefield.filter(y => y.enchanting && !(y.enchanting.ctl ?? this).battlefield.includes(y.enchanting))) { this.log(`${y.p.name} has nothing to enchant`); this.leave(y, 'graveyard'); }
      for (const y of this.battlefield.filter(y => y.equippedTo && this.protectedFrom(y.equippedTo, y))) {
        if (y.p.auraBoost || y.p.types.includes('Enchantment')) { this.log(`${y.p.name} falls off ${y.equippedTo.p.name} (protection)`); this.leave(y, 'graveyard'); }
        else { this.log(`${y.p.name} is unattached from ${y.equippedTo.p.name} (protection)`); y.equippedTo = null; }
      }
      // a battle whose protector left the game: a new protector, or (none left) it goes to the graveyard (rule 704.5w)
      for (const x of this.battlefield.filter(x => x.protector && !this.table?.alive(x.protector))) {
        x.protector = this.table.others(this).find(o => this.table.alive(o)) ?? null;
        if (!x.protector) { this.log(`${x.p.name} has no protector left`); this.leave(x, 'graveyard'); }
      }
      // a state trigger (rule 603.8): "when ~ has no ice counters on it" once the last one is removed (it triggers once
      // until it has such counters again)
      for (const x of this.battlefield.filter(x => x.counters && x.p.effects.some(e => e.when === 'noCounters'))) {
        for (const kind of new Set(x.p.effects.filter(e => e.when === 'noCounters').map(e => e.on?.counterKind))) {
          if (!(kind in x.counters) || x.counters[kind] > 0 || x.noCountersFired?.has(kind)) { if (x.counters[kind] > 0) x.noCountersFired?.delete(kind); continue; }
          (x.noCountersFired ??= new Set()).add(kind);
          this.log(`${x.p.name} has no ${kind} counters`);
          this.fire(x.p.effects.filter(e => e.when === 'noCounters' && e.on?.counterKind === kind), { src: x, via: x.p.name });
        }
      }
      const doomed = this.battlefield.filter(x => this.sbaDoomed(x));
      if (!doomed.length) return;
      for (const x of doomed) {
        if (!this.battlefield.includes(x)) continue;
        const why = this.sbaDoomed(x);
        if (why === 'damage' && ((x.regen ?? 0) > 0 || this.umbraOf(x))) { this.regenerate(x); continue; }
        if (why === 'defense') { this.defeatBattle(x); continue; }
        this.log(why === 'loyalty' ? `${x.p.name} has no loyalty left` : why === 'toughness' ? `${x.p.name} has 0 toughness` : `${x.p.name} dies (lethal damage)`);
        this.leave(x, 'graveyard');
      }
    }
  }
  sbaDoomed(x) {
    if (x.loyalty !== undefined && x.loyalty <= 0 && x.p.types.includes('Planeswalker')) return 'loyalty';
    if (x.defense !== undefined && x.defense <= 0 && x.p.types.includes('Battle')) return 'defense';
    if (!isCreature(x.p) || (isNaN(Number(x.p.toughness)) && !x.p.ptCount?.toughness) || x.p.outOfScope?.some(o => /^(?:~ )?gets [+-]\w+\/[+-]\w+(?! until)/.test(o.text))) return null;
    const t = this.toughnessOf(x);
    if (t <= 0) return 'toughness';
    if ((x.marked ?? 0) > 0 && x.marked >= t && !indestructible(x)) return 'damage';
    return null;
  }
  // does creature c have protection from source's color (a permanent or card: its colors from its mana cost), or from
  // everything, or from artifacts and the source is one
  protectedFrom(c, source) {
    const colors = source.p.keywords?.includes('devoid') ? [] : ['W', 'U', 'B', 'R', 'G'].filter(k => source.p.cost?.[k] > 0);
    return this.keywordsOf(c).some(k => k === 'protection:everything' || (k === 'protection:artifacts' && source.p.types.includes('Artifact'))
      || (k === 'protection:multicolored' && colors.length > 1) || (/^protection:[WUBRG]+$/.test(k) && colors.some(col => k.includes(col))));
  }
  // a battle with no defense left is defeated: a Siege is exiled and its back face cast without paying its mana cost
  // (rule 310.11; here it enters the battlefield as its back face)
  defeatBattle(x) {
    if (!this.battlefield.includes(x)) return;
    this.log(`${x.p.name} is defeated`);
    const back = x.p.back;
    this.leave(x, 'exile');
    if (!back || x.token || !back.types.some(t => ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Land'].includes(t))) return;
    const k = this.exile.indexOf(x.card);
    if (k < 0) return;
    this.exile.splice(k, 1);
    this.enter({ ...x.card, p: { ...back, name: back.name } }, { how: 'cast', via: `${x.p.name}, defeated` });
  }
  // damage this player's source deals, after the damage modifiers on the battlefield (rule 614.1a; the ones that add go
  // first, then the ones that multiply - the order that deals the most, chosen by the dealing player, 616.1)
  // target: the player whose permanent or self is dealt the damage (a Game; null: an opponent, as in goldfish)
  modDamage(n, { colors = [], target = null, combat = false, toPlayer = false } = {}) {
    if (!(n > 0)) return n;
    let plus = 0, factor = 1;
    for (const o of this.table?.games ?? [this]) for (const y of o.battlefield) for (const e of y.p.effects) {
      if (e.do !== 'damageMod') continue;
      if (e.by === 'yours' && o !== this) continue;
      if (e.only === 'combat' && !combat || e.only === 'noncombat' && combat) continue;
      if (e.colors && !e.colors.some(c => colors.includes(c))) continue;
      if (e.to === 'opponents' && (target === o || (!target && o !== this))) continue;
      if (e.playersOnly && !toPlayer) continue;
      if (e.plus) plus += e.plus; else factor *= e.factor;
    }
    return (n + plus) * factor;
  }
  // the effect that exiles a card instead of putting it into this player's graveyard, if any
  graveyardReplacement() {
    if (this.exileGraveyardTurn?.key === this.turnKey) return { p: { name: this.exileGraveyardTurn.via } };      // ("... from anywhere this turn, exile it instead")
    for (const o of this.table?.games ?? [this]) for (const y of o.battlefield) for (const e of y.p.effects)
      if (e.do === 'graveyardReplace' && (e.who === 'any' || o !== this)) return y;
    return null;
  }
  exiledInstead(card) {
    // (a spell cast with flashback, jump-start or a permission that says so: src/engine/graveyard.js)
    if (card.exileInstead) { delete card.exileInstead; this.exile.push(card); this.log(`${card.p.name} is exiled instead of going to the graveyard`); return true; }
    const y = this.graveyardReplacement();
    if (!y) return false;
    this.exile.push(card);
    this.log(`${card.p?.name ?? 'a card'} is exiled instead of going to the graveyard (${y.p.name})`);
    return true;
  }
  // the replacement effect that applies when creature x would die, if any (the permanents of every player)
  dieReplacement(x) {
    for (const o of this.table?.games ?? [this]) for (const y of o.battlefield) for (const e of y.p.effects) {
      if (e.do !== 'dieReplace' || (e.nontoken && x.token) || (e.another && y === x)) continue;
      const ok = e.who === 'self' ? y === x : e.who === 'opponents' ? o !== this : e.who === 'yours' ? o === this : true;
      if (ok) return { y, e };
    }
    return null;
  }
  // continuous effects on a permanent (rule 613): each overlay is applied in timestamp order within its layer - types
  // (4), keywords (6), base power and toughness (7b, which overrides printed and counted ones); counters, pumps, anthems and
  // equipment (7c) still add on top (powerOf / toughnessOf)
  // what an "enter as a copy" or "becomes a copy" effect may copy: permanents on the battlefield (any player's, yours or
  // an opponent's, as the wording says) or cards in graveyards ("a creature card in a graveyard")
  copyCandidates(e) {
    const games = this.table?.games ?? [this];
    if (e.from === 'graveyard') {
      const zones = e.whose === 'you' ? [this.gy] : [this.gy, ...this.opps.map(o => o.gy ?? [])];
      return zones.flat().filter(c => c.p && matchesFilter(e.filter, c.p));
    }
    const perms = e.whose === 'you' ? this.battlefield : e.whose === 'opponent' ? games.filter(o => o !== this).flatMap(o => o.battlefield) : games.flatMap(o => o.battlefield);
    return perms.filter(y => matchesFilter(e.filter, y.p));
  }
  addLayer(x, e) {
    (x.overlays ??= []).push({ ...e, stamp: (this.table ?? this).layerStamp = ((this.table ?? this).layerStamp ?? 0) + 1 });
    this.applyLayers(x);
    this.log(`${x.baseP.name} becomes ${isCreature(x.p) ? `a ${this.powerOf(x)}/${this.toughnessOf(x)} ` : ''}${[...x.p.types, ...x.p.subtypes].join(' ')}${e.eot ? ' until end of turn' : ''}`);
  }
  applyLayers(x) {
    x.baseP ??= x.p;
    // layer 1: the latest copy effect gives the values the other layers start from
    const copy = [...(x.overlays ?? [])].filter(o => o.copy).sort((a, b) => b.stamp - a.stamp)[0]?.copy;
    const base = copy ?? x.baseP;
    const p = { ...base, types: [...base.types], subtypes: [...base.subtypes], keywords: [...base.keywords] };
    for (const o of [...(x.overlays ?? [])].sort((a, b) => a.stamp - b.stamp)) {
      if (o.replaceTypes) { p.types = [...o.types]; p.subtypes = []; }
      if (o.lose) { p.keywords = []; p.effects = []; p.mana = null; p.tapMana = null; delete p.ptCount; delete p.ptBoost; delete p.equipBoost; delete p.minBlockerPower; delete p.blockTax; delete p.interact; }
      if (o.creature && !p.types.includes('Creature')) p.types.push('Creature');
      for (const t of o.types ?? []) if (!p.types.includes(t)) p.types.push(t);
      for (const s of o.subtypes ?? []) if (!p.subtypes.includes(s)) p.subtypes.push(s);
      for (const k of o.keywords ?? []) if (!p.keywords.includes(k)) p.keywords.push(k);
      if (o.gives) p.effects = [...p.effects, ...o.gives];     // an ability it has as that creature ("whenever ~ attacks, ...")
      if (o.power !== undefined) { p.power = String(o.power); p.toughness = String(o.toughness); delete p.ptCount; }
    }
    x.p = p;
  }
  // the end of the turn: "until end of turn" overlays end
  expireLayers() {
    for (const x of this.battlefield) if (x.overlays?.some(o => o.eot)) { x.overlays = x.overlays.filter(o => !o.eot); this.applyLayers(x); }
  }
  // day and night (rule 726): the game's state lives on the table (or this game in goldfish)
  dayNightTurn() {
    const holder = this.table ?? this;
    if (!holder.dayNight) {
      if (!(this.table?.games ?? [this]).some(o => o.battlefield.some(x => (x.baseP ?? x.p).dayNight === 'daybound'))) return;
      holder.dayNight = 'day';
    } else {
      const last = holder.lastSpells ?? 0;
      if (holder.dayNight === 'day' && last === 0) holder.dayNight = 'night';
      else if (holder.dayNight === 'night' && last >= 2) holder.dayNight = 'day';
    }
    for (const o of this.table?.games ?? [this]) for (const x of o.battlefield) {
      const p = x.baseP ?? x.p;
      if ((holder.dayNight === 'night' && p.dayNight === 'daybound' && p.back) || (holder.dayNight === 'day' && p.frontP?.dayNight === 'daybound')) o.transform(x);
    }
  }
  // mana that was made and not spent (a ritual's, not an untapped source's) empties between steps and phases (rule 500.4)
  emptyFloating() { for (let k = this.pool.length - 1; k >= 0; k--) if (this.pool[k].kind === 'ritual') this.pool.splice(k, 1); }
  // a regeneration shield is used instead of the creature being destroyed: it is tapped, its damage removed (rule 701.15)
  // umbra armor (rule 702.89, totem armor): an Aura of ours with it on the creature is destroyed instead, the damage removed
  regenerate(x) {
    const umbra = (x.regen ?? 0) > 0 ? null : this.umbraOf(x);
    if (umbra) { delete x.marked; this.log(`${umbra.p.name} is destroyed instead of ${x.p.name} (umbra armor)`); this.leave(umbra, 'graveyard'); return; }
    x.regen--; x.tapped = true; delete x.marked;
    this.log(`${x.p.name} regenerates`);
  }
  umbraOf(x) { return this.battlefield.find(y => y.equippedTo === x && y.p.keywords.some(k => k === 'umbra armor' || k === 'totem armor')); }
  countedBoost(x, b, k) {
    (this.counting ??= new Set()).add(x);
    try { return b[k] * countOf(this, b.per, { src: x }); } finally { this.counting.delete(x); }
  }
  // printed power or toughness, or a count ("equal to the number of artifacts you control")
  basePT(x, k) {
    const c = x.p.ptCount;
    // (a count that looks at power - "creatures with power 4 or greater" - can come back to this one: counted once)
    if (c?.[k] && !this.counting?.has(x)) {
      (this.counting ??= new Set()).add(x);
      try { return countOf(this, c[k], { src: x }) + (k === 'toughness' ? c.plus ?? 0 : 0); } finally { this.counting.delete(x); }
    }
    if (c?.[k]) return 0;
    const b = x.p.ptBoost;
    return (Number(x.p[k]) || 0) + (b && !this.counting?.has(x) ? this.countedBoost(x, b, k) : 0);
  }
  // printed power, counters and this turn's pumps (not anthems: combat adds those)
  powerOf(x) {
    return this.basePT(x, 'power') + (x.counters?.['+1/+1'] ?? 0) - (x.counters?.['-1/-1'] ?? 0) + this.pumped(x, 'power');
  }

  // an attacker's numbers in this combat: power with anthems, exalted, battle cry, melee, equipment, counters and pumps
  // a creature's keywords: its own, and those its equipment, auras and anthems give it
  // (an equipment that "loses flying" takes it away, whatever gave it)
  keywordsOf(x, anthemList = this.anthemsOn(x)) {
    const attached = this.battlefield.filter(y => y.equippedTo === x);
    const given = [...attached.flatMap(y => [...(y.p.equipBoost?.keywords ?? []), ...attachedParts(this, y, x).flatMap(part => part.keywords ?? [])]), ...anthemList.flatMap(e => e.keywords ?? []),
      ...(this.pumped(x, 'keywords') || [])];
    const lost = attached.flatMap(y => y.p.equipBoost?.loses ?? []);
    const all = given.length ? [...new Set([...x.p.keywords, ...given])] : x.p.keywords;
    return lost.length ? all.filter(k => !lost.includes(k)) : all;
  }
  // (an anthem with `on.self` is a creature's own boost; one with a condition - "as long as ..." - counts while it holds)
  // (one with a count - "+1/+1 for each charge counter on ~" - comes back with its power and toughness counted now)
  // (one with `on.attacking` - "attacking creatures you control get +1/+0" - only on a creature attacking now: `attacking`,
  // or by default one that attacked this turn)
  // (one with `on.theirs` - "creatures your opponents control can't block" - is a rule from another player's permanent:
  // at a table it reaches this player's creatures, its condition and count read in its own controller's game)
  anthemsOn(x, attacking = this.attackedTurn === this.turn && !!this.attackingSet?.has(x)) {
    const from = (g, theirs) => g.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'anthem' && !e.on?.theirs === !theirs && (!e.on?.attacking || attacking)
      && (e.on?.self ? y === x : !(e.on?.another && y === x) && matchesEvent({ ...e.on, another: undefined, theirs: undefined }, x.p, { x, chosenType: g.pilot?.chosenType, chosenColor: g.pilot?.chosenColor }))
      && (!e.condition || conditionMet(g, e.condition, { src: y })))
      .map(e => { if (!e.per) return e; const n = countOf(g, e.per, { src: y }); return { ...e, power: e.power * n, toughness: (e.toughness ?? e.power) * n }; }));
    const others = this.table?.games.filter(o => o !== this && o.battlefield.some(y => y.p.effects.some(e => e.do === 'anthem' && e.on?.theirs))) ?? [];
    return others.length ? [...from(this, false), ...others.flatMap(o => from(o, true))] : from(this, false);
  }
  combatStats(x, attackers, blocking = false) {
    const anthemList = this.anthemsOn(x, !blocking && attackers.includes(x));
    const anthems = anthemList.reduce((t, e) => t + e.power, 0), anthemToughness = anthemList.reduce((t, e) => t + (e.toughness ?? e.power), 0);
    // exalted: +1/+1 for each instance when a creature attacks alone
    const exalted = attackers.length === 1 ? this.battlefield.filter(y => y.p.keywords.includes('exalted')).length : 0;
    // battle cry: each other attacker with it gives +1/+0; melee: +1/+1 for the one opponent attacked
    const battleCry = attackers.filter(y => y !== x && y.p.keywords.includes('battle cry')).length;
    const melee = !blocking && x.p.keywords.includes('melee') ? 1 : 0;
    const kw = this.keywordsOf(x, anthemList);
    const power = Math.max(0, this.basePT(x, 'power') + anthems + exalted + battleCry + melee + this.battlefield.filter(y => y.equippedTo === x).reduce((s, y) => s + this.boost(y, 'power'), 0) + (x.counters?.['+1/+1'] ?? 0) - (x.counters?.['-1/-1'] ?? 0) + this.pumped(x, 'power'));
    return { x, power, damage: power * (kw.includes('double strike') ? 2 : 1), toughness: this.toughnessOf(x) + exalted + melee + anthemToughness,
      flying: kw.includes('flying'), trample: kw.includes('trample'), deathtouch: kw.includes('deathtouch'),
      firstStrike: kw.includes('first strike') || kw.includes('double strike'), commander: !!x.p.commander, evasive: isEvasive(kw) };
  }
  // damage an attacker deals to the player: all of it unblocked, the excess with trample
  dealtToPlayer(a, blocks) {
    const k = blocks.find(k => k.a === a);
    if (!k) return a.damage;
    return a.trample ? Math.max(0, a.damage - (a.deathtouch ? 1 : k.b.toughness)) : 0;
  }
  // with the fixed-rates opposition (not at a table: src/engine/combat.js): the opponent where the most damage gets through. Attackers that would die for nothing stay home, and
  // so do valuable creatures that would only trade with a plain blocker, unless the attack is lethal.
  planAttack(attackers, alive) {
    let best = null;
    const badBlock = ({ a, b }) => {
      const r = blockResult(a, b);
      return r.attackerDies && (!r.blockerDies || (!a.x.token && this.pilot.creatureValue(a.x.p) > b.power + b.toughness));
    };
    for (const i of alive) {
      let att = attackers;
      for (let round = 0; round <= attackers.length && att.length; round++) {
        const stats = att.map(x => this.combatStats(x, att));
        const blocks = assignBlocks(stats, this.oppBoard[i], this.oppLife[i]);
        const through = stats.reduce((t, a) => t + this.dealtToPlayer(a, blocks), 0);
        const bad = through >= this.oppLife[i] ? [] : blocks.filter(badBlock).map(k => k.a.x);
        if (bad.length) { att = att.filter(x => !bad.includes(x)); continue; }
        const score = through;
        if (!best || score > best.score || (score === best.score && this.oppLife[i] < this.oppLife[best.target])) best = { target: i, attackers: att, stats, blocks, through, score };
        break;
      }
    }
    return best;
  }

  // at a table: the crack-back is the biggest attack one other player could make next round (their creatures' power);
  // each creature kept home blocks one of their biggest attackers. Creatures stay home (the best blockers first) while
  // the life left after the crack-back would be under SAFE_LIFE; vigilance attackers block anyway.
  keepDefenders(attackers) {
    const SAFE_LIFE = 15;
    const theirs = this.table.others(this).filter(o => o.life > 0)
      .map(o => o.creatures().filter(x => !x.p.keywords.includes('defender') && !o.keywordsOf(x).includes("can't attack")).map(x => Math.max(0, o.powerOf(x))).sort((a, b) => b - a));
    if (!theirs.length) return attackers;
    const crack = home => Math.max(...theirs.map(p => p.slice(home).reduce((s, v) => s + v, 0)));
    const blockers = x => !x.p.keywords.includes('vigilance');
    const home = this.creatures().filter(x => !x.tapped && !attackers.includes(x)).length + attackers.filter(x => !blockers(x)).length;
    let out = [...attackers];
    const keep = [...attackers].filter(blockers).sort((a, b) => this.toughnessOf(b) - this.toughnessOf(a));
    let kept = 0;
    while (keep.length && this.life - crack(home + kept) < SAFE_LIFE) { out = out.filter(x => x !== keep.shift()); kept++; }
    if (kept) this.log(`keeps ${kept} creature${kept > 1 ? 's' : ''} home to block`);
    return out;
  }

  combat() {
    this.combatCount = (this.combatCount ?? 0) + 1;
    const crewed = this.crewVehicles();
    let attackers = [...crewed, ...this.attackers()];
    if (this.table) return this.tableCombat(attackers);
    const alive = this.oppLife.map((l, i) => i).filter(i => this.oppLife[i] > 0);
    if (!attackers.length || !alive.length) return;
    let target = alive.sort((a, b) => this.oppLife[a] - this.oppLife[b])[0];
    if (alive.includes(this.monarchWho())) target = this.monarchWho();     // (an opponent who is the monarch: take it back)
    let stats = attackers.map(x => this.combatStats(x, attackers)), blocks = [];
    if (this.opposition) {
      const plan = this.planAttack(attackers, alive);
      if (!plan || !plan.attackers.length) return;
      ({ target, attackers, stats, blocks } = plan);
    }
    this.attackersNow = attackers.length;
    this.attackingSet = new Set(attackers);
    this.attackedTurn = this.turn;
    let total = 0;
    const tappedNow = [];
    for (const a of stats) {
      const x = a.x;
      const dealt = this.modDamage(this.dealtToPlayer(a, blocks), { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => x.p.cost?.[c] > 0), combat: true, toPlayer: true });
      a.dealt = dealt;
      if (!x.p.keywords.includes('vigilance')) { x.tapped = true; tappedNow.push(x); for (let k = this.pool.length - 1; k >= 0; k--) if (this.pool[k].src === x) this.pool.splice(k, 1); }
      // infect: poison counters instead of damage; toxic N: N poison counters on top of the damage (10 poison: out)
      const toxic = x.p.keywords.includes('toxic') ? 1 : 0;     // (toxic N: counted as 1, the amount is not in the profile)
      if (x.p.keywords.includes('infect')) { if (dealt > 0) this.poison[target] += dealt; }
      else total += dealt;
      if (toxic && dealt > 0) this.poison[target] += toxic;
      if (x.p.commander) this.cmdDamage[target] += dealt;
    }
    this.joining = [];
    this.attackTriggers(attackers, tappedNow);
    // tokens put onto the battlefield attacking (rule 506.3) by an attack trigger: when one waits, the waiting triggers
    // resolve now (otherwise after combat, as before), and the tokens deal their damage unblocked
    if (this.waiting?.some(t => t.effects.some(e => e.attacking))) this.flush();
    for (const { x } of this.joining.splice(0)) {
      if (!this.battlefield.includes(x)) continue;
      x.sick = false;
      attackers.push(x); this.attackingSet.add(x); this.attackersNow++;
      const a = this.combatStats(x, attackers);
      a.dealt = this.modDamage(this.dealtToPlayer(a, []), { colors: [], combat: true, toPlayer: true });
      if (this.keywordsOf(x).includes('infect')) { if (a.dealt > 0) this.poison[target] += a.dealt; } else total += a.dealt;
      stats.push(a);
      this.log(`${x.p.name} enters attacking`);
    }
    this.joining = null;
    // dethrone (the opponent attacked has the most life, or is tied for it)
    if (this.oppLife[target] >= Math.max(this.life, ...this.oppLife)) for (const a of stats) if (this.keywordsOf(a.x).includes('dethrone')) this.addCounters(a.x, '+1/+1', 1);
    // "whenever ~ deals combat damage to a player" (the attackers whose damage reaches the player)
    for (const a of stats) if (this.battlefield.includes(a.x) && a.dealt > 0) {
      this.fire([...a.x.p.effects.filter(e => e.when === 'combatDamage'), ...this.grantedTo(a.x, 'combatDamage')], { src: a.x, via: a.x.p.name, amount: a.dealt, oppIndex: target });
      this.fireAttached(a.x, 'attachedCombatDamage', { amount: a.dealt, oppIndex: target });
    }
    // blocks: dead blockers leave the opponent's board, dead attackers go to the graveyard
    for (const { a, b } of blocks) {
      const r = blockResult(a, b);
      this.log(`${a.x.p.name} is blocked by a ${b.power}/${b.toughness}${r.blockerDies ? ' (blocker dies)' : ''}${r.attackerDies ? ` (${a.x.p.name} dies)` : ''}`);
      if (r.blockerDies) this.oppBoard[target].splice(this.oppBoard[target].indexOf(b), 1);
      if (r.attackerDies && this.battlefield.includes(a.x)) this.leave(a.x, 'graveyard');
    }
    // lifelink: an attacker deals its damage, to the player or to its blocker
    for (const a of stats) if (this.keywordsOf(a.x).includes('lifelink') && a.damage > 0) this.gainLife(a.damage, `${a.x.p.name}, lifelink`);
    // "whenever equipped creature deals combat damage" (to the player or to its blocker)
    for (const a of stats) if (this.battlefield.includes(a.x) && a.damage > 0) this.fireAttached(a.x, 'attachedAnyCombatDamage', { amount: a.damage, oppIndex: target });
    if (!total && !this.poison.some(v => v >= 10)) { if (blocks.length) this.log(`attack with ${attackers.map(x => x.p.name).join(', ')}: all blocked`); return; }
    for (const y of [...this.battlefield]) for (const e of y.p.effects.filter(e => e.when === 'youCombatDamage'))
      if (stats.some(a => a.dealt > 0 && matchesEvent(e.on, a.x.p, { x: a.x, src: y, chosenType: this.pilot.chosenType }))) this.fire([e], { src: y, via: y.p.name, oppIndex: target, amount: stats.filter(a => a.dealt > 0 && matchesEvent(e.on, a.x.p, { x: a.x, src: y, chosenType: this.pilot.chosenType })).reduce((s, a) => s + a.dealt, 0) });
    this.eachCombatDamage(stats.filter(a => a.dealt > 0).map(a => ({ x: a.x, amount: a.dealt, ctx: { oppIndex: target } })));
    if (this.poison[target] >= 10) this.oppLife[target] = Math.min(0, this.oppLife[target]);
    this.oppLife[target] -= total;
    this.noteDamage(target, total);
    if (total > 0) this.oppLostLifeTurn = this.turn;
    if (stats.some(a => a.dealt > 0)) this.combatDamageToMonarch(target, 'you');
    if (this.cmdDamage[target] >= 21) this.oppLife[target] = Math.min(0, this.oppLife[target]);
    this.log(`attack with ${attackers.map(x => x.p.name).join(', ')}: ${total} damage to opponent ${target + 1} (${this.oppLife.map(l => Math.max(0, l)).join('/')})`);
    if (this.oppLife.every(l => l <= 0)) this.win('combat damage');
  }

  // "whenever a creature you control deals combat damage to a player": for each of them (hits: { x, amount, ctx }), the
  // effects of one ability together
  eachCombatDamage(hits) {
    // ("whenever a creature you control deals combat damage to a player this turn": effects.js turnTrigger)
    this.turnTriggers = (this.turnTriggers ?? []).filter(t => t.key === this.turnKey);
    for (const t of this.turnTriggers) for (const { x, amount, ctx } of hits) if (t.when === 'youCombatDamageEach' && matchesEvent(t.on, x.p, { x })) this.fire(t.effects, { ...t.ctx, subject: x, amount, ...ctx });
    for (const y of [...this.battlefield]) {
      const groups = Map.groupBy(y.p.effects.filter(e => e.when === 'youCombatDamageEach'), e => JSON.stringify(e.on ?? null));
      for (const effects of groups.values()) for (const { x, amount, ctx } of hits) {
        if (this.battlefield.includes(y) && matchesEvent(effects[0].on, x.p, { x, src: y, chosenType: this.pilot.chosenType })) this.fire(effects, { src: y, via: y.p.name, subject: x, amount, ...ctx });
      }
    }
  }

  // the triggers when attackers are declared: "whenever ~ becomes tapped", "whenever a creature you control attacks"
  // (each attacker) and "one or more ... attack" (once), "whenever ~ attacks"
  // (the effects of one trigger run together, so "choose one / two" picks among its modes; defenderOf: at a table, the
  // player each attacker attacks, ctx.defender for "target creature defending player controls")
  attackTriggers(attackers, tappedNow, defenderOf = null) {
    this.currentAttackers = attackers;
    graveyardTriggers(this, 'youAttack', 'attack', (e, c) => attackers.filter(x => matchesEvent({ ...e.on, once: undefined }, x.p, { x, src: c, chosenType: this.pilot.chosenType })).length >= (e.on?.atLeast ?? 1));
    for (const x of tappedNow) this.fire(x.p.effects.filter(e => e.when === 'selfTapped'), { src: x, via: x.p.name });
    for (const y of [...this.battlefield]) for (const e of y.p.effects.filter(e => e.when === 'youTapped')) {
      if (e.on?.once) { if (this.battlefield.includes(y) && tappedNow.some(x => matchesEvent({ ...e.on, once: undefined }, x.p, { x, src: y, chosenType: this.pilot.chosenType }))) this.fire([e], { src: y, via: y.p.name }); continue; }
      for (const x of tappedNow) if (x !== y && this.battlefield.includes(y) && matchesEvent(e.on, x.p, { x, src: y, chosenType: this.pilot.chosenType })) this.fire([e], { src: y, via: y.p.name, subject: x });
    }
    for (const y of [...this.battlefield]) {
      const groups = new Map();
      for (const e of y.p.effects.filter(e => e.when === 'youAttack')) { const k = JSON.stringify(e.on ?? null); groups.set(k, [...(groups.get(k) ?? []), e]); }
      for (const effects of groups.values()) {
        const on = effects[0].on;
        if (on?.once) {
          // "whenever you attack a player", "whenever one or more ... attack a player": once for each player attacked
          if (on.perPlayer) {
            const fits = attackers.filter(x => matchesEvent({ ...on, once: undefined, perPlayer: undefined }, x.p, { x, src: y, chosenType: this.pilot.chosenType }));
            for (const [d, xs] of Map.groupBy(fits, x => defenderOf?.get(x) ?? null)) if (xs.length >= (on.atLeast ?? 1) && this.battlefield.includes(y)) this.fire(effects, { src: y, via: y.p.name, amount: xs.length, defender: d });
            continue;
          }
          // (the amount: how many of them attack, "create that many ...")
          const amount = attackers.filter(x => matchesEvent({ ...on, once: undefined }, x.p, { x, src: y, chosenType: this.pilot.chosenType })).length;
          if (amount >= (on.atLeast ?? 1) && this.battlefield.includes(y)) this.fire(effects, { src: y, via: y.p.name, amount });
          continue;
        }
        // (each attacker: the player it attacks is ctx.defender, "the player that creature is attacking")
        for (const x of attackers.filter(x => x !== y && matchesEvent(on, x.p, { x, src: y, chosenType: this.pilot.chosenType }))) {
          if (this.battlefield.includes(y)) this.fire(effects, { src: y, via: y.p.name, defender: defenderOf?.get(x) ?? null });
        }
      }
    }
    for (const x of attackers) if (this.battlefield.includes(x)) this.fire([...x.p.effects.filter(e => e.when === 'attack'), ...this.grantedTo(x, 'attack')], { src: x, via: x.p.name, defender: defenderOf?.get(x) ?? null });
    // an equipment's "whenever equipped creature attacks" (the creature it is attached to attacks)
    for (const y of [...this.battlefield]) if (attackers.includes(y.equippedTo) && this.battlefield.includes(y.equippedTo))
      this.fire(y.p.effects.filter(e => e.when === 'equippedAttack'), { src: y, via: y.p.name, subject: y.equippedTo, defender: defenderOf?.get(y.equippedTo) ?? null });
  }

  // the triggers of the Equipment and Auras on creature x for an event of x ("whenever equipped creature deals combat
  // damage to a player": that player is the defender)
  fireAttached(x, when, ctx = {}) {
    for (const y of this.battlefield.filter(y => y.equippedTo === x)) this.fire(y.p.effects.filter(e => e.when === when), { src: y, via: y.p.name, subject: x, ...ctx });
  }

  // ---------- combat at a table (rules 506-511; the choices: src/engine/combat.js) ----------
  // declare attackers (each at the player it attacks), the defending players' instant removal, declare blockers (any
  // number on one attacker), then the damage steps: first strike first, deaths and triggers after each step
  tableCombat(candidates) {
    const goaded = this.creatures().filter(x => ((x.goaded && this.table.alive(x.goaded)) || this.keywordsOf(x).includes('must attack')) && !x.tapped && !x.sick && !this.keywordsOf(x).some(k => k === 'defender' || k === "can't attack") && !x.shield?.phased);
    const plan = planTableAttack(this, [...new Set([...this.keepDefenders(candidates.filter(x => !goaded.includes(x))), ...goaded])]);
    if (!plan.length) return;
    const all = plan.flatMap(p => p.group.map(a => a.x));
    // attack taxes ("unless their controller pays {2} for each creature"): paid as the attackers are declared
    const tax = plan.reduce((s, p) => s + (p.d.tax ?? 0) * p.group.length, 0);
    if (tax) { pay(this, this.pool, { generic: tax, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] }); this.log(`pays ${tax} to attack`); }
    this.attackersNow = all.length;
    this.attackingSet = new Set(all);
    this.attackedTurn = this.turn;
    // the creatures in combat now, for "target attacking / blocking creature" (src/engine/interact.js matches): the
    // attackers from here, the blockers once declared, until the combat damage is done
    this.table.combat = { attacking: new Set(all), blocking: new Set() };
    for (const p of plan) {
      const atPlayer = p.group.filter(a => !a.at);
      if (atPlayer.length) this.log(`attacks ${p.d.o.name} with ${atPlayer.map(a => a.x.p.name).join(', ')}`);
      for (const w of new Set(p.group.filter(a => a.at).map(a => a.at)))
        this.log(`attacks ${w.x.p.name} (${w.battle ? `battle, protected by ${p.d.o.name}` : `${p.d.o.name}'s planeswalker`}) with ${p.group.filter(a => a.at === w).map(a => a.x.p.name).join(', ')}`);
    }
    const tappedNow = all.filter(x => !this.keywordsOf(x).includes('vigilance'));
    for (const x of tappedNow) x.tapped = true;
    for (let k = this.pool.length - 1; k >= 0; k--) if (tappedNow.includes(this.pool[k].src)) this.pool.splice(k, 1);
    this.joining = [];     // tokens created "tapped and attacking" by the attack triggers (effects.js createToken)
    this.attackTriggers(all, tappedNow, new Map(plan.flatMap(p => p.group.map(a => [a.x, p.d.o]))));
    // myriad: a token copy of the attacker, tapped and attacking each other opponent; exiled at the end of combat
    const myriad = [];
    for (const x of all.filter(x => this.keywordsOf(x).includes('myriad') && this.battlefield.includes(x))) {
      const from = plan.find(p => p.group.some(a => a.x === x)).d;
      for (const d of planDefenders(this).filter(d => d.o !== from.o)) {
        if (!this.tokenRoom()) break;
        const cp = copyProfile(x); const tok = { p: { ...cp, keywords: cp.keywords.filter(k => k !== 'myriad') }, id: this.nextId++, token: true };
        const tx = this.enter(tok, { how: 'token', tapped: true, via: `${x.p.name}, myriad` });
        if (!tx || !this.battlefield.includes(tx)) continue;
        tx.sick = false;
        myriad.push(tx);
        const to = plan.find(p => p.d.o === d.o);
        const s = combatant(this, tx, all);
        if (to) to.group.push(s); else plan.push({ d, group: [s] });
        this.log(`${tx.p.name} (myriad) attacks ${d.o.name}`);
        this.table.combat.attacking.add(tx);
      }
    }
    for (const p of plan) p.d.o.attackedBy = p.group.length;
    // dethrone: a +1/+1 counter when it attacks the player with the most life or tied for it (rule 702.105)
    const most = Math.max(this.life, ...this.table.others(this).filter(o => this.table.alive(o)).map(o => o.life));
    for (const p of plan) for (const a of p.group) if (!a.at && p.d.o.life >= most && this.keywordsOf(a.x).includes('dethrone') && this.battlefield.includes(a.x)) {
      this.addCounters(a.x, '+1/+1', 1);
      this.log(`${a.x.p.name}: dethrone, a +1/+1 counter`);
      Object.assign(a, combatant(this, a.x, all), { at: a.at });
    }
    // the defending players' "whenever a creature attacks you" (each attacker; with a power condition) and "whenever an
    // opponent attacks you" (once) triggers
    for (const p of plan) {
      const o = p.d.o, xs = p.group.map(a => a.x);
      if (!this.table.alive(o)) continue;
      for (const y of [...o.battlefield]) for (const e of y.p.effects.filter(e => e.when === 'attacksYou')) {
        if (e.on?.once) { o.fire([e], { src: y, via: y.p.name, player: this }); continue; }
        // ("a creature with / without flying attacks you": on.flying)
        for (const x of xs) if (this.powerOf(x) >= (e.on?.minPower ?? 0) && (e.on?.flying === undefined || this.keywordsOf(x).includes('flying') === e.on.flying)) o.fire([e], { src: y, via: y.p.name, player: this, subject: x });
      }
    }
    this.flush();
    // tokens put onto the battlefield attacking (rule 506.3): they attack the player their source attacks (or the first
    // one attacked) without being declared, so no "whenever ... attacks" triggers for them
    for (const { x, src, defender } of this.joining.splice(0)) {
      if (!this.battlefield.includes(x)) continue;
      const p = plan.find(p => p.group.some(a => a.x === src)) ?? plan.find(p => p.d.o === defender) ?? plan[0];
      if (!p || !this.table.alive(p.d.o)) continue;
      x.sick = false;
      all.push(x); this.attackingSet.add(x); this.table.combat.attacking.add(x); this.attackersNow++;
      p.group.push(combatant(this, x, all));
      this.log(`${x.p.name} enters attacking ${p.d.o.name}`);
    }
    this.joining = null;
    // each defending player may remove an attacker, then blocks (its own choice: combat.js blockPlan)
    const groups = [];
    for (const p of plan) {
      const { o, i } = p.d;
      let xs = p.group.map(a => a.x).filter(x => this.battlefield.includes(x));
      if (xs.length && this.table.alive(o) && instantRemoval(o, xs, 'removes an attacker with')) { this.flush(); xs = xs.filter(x => this.battlefield.includes(x)); }
      if (!xs.length || !this.table.alive(o)) continue;
      const atOf = new Map(p.group.map(a => [a.x, a.at]));
      const att = xs.map(x => Object.assign(combatant(this, x, all), { at: atOf.get(x) }));
      for (const a of att) if (a.at) a.at.loyalty = a.at.battle ? a.at.x.defense : a.at.x.loyalty;
      const blockTax = blockTaxOf(this, all);
      const blocks = blockPlan({ life: this.oppLife[i], poison: this.poison[i], cmd: this.cmdDamage[i], blockTax, mana: o.openMana?.length ?? 0 }, att, o.blockers().map(b => combatant(o, b.x)));
      if (this.invariants) this.checkBlocks(o, att, blocks);      // (as declared: costs to block are paid after, rule 509.1d)
      const nBlockers = [...blocks.values()].reduce((s, bs) => s + bs.length, 0);
      if (blockTax && nBlockers) { pay(o, o.openMana, { generic: blockTax * nBlockers, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] }); o.log(`pays ${blockTax * nBlockers} to block`); }
      for (const a of att) {
        const bs = blocks.get(a);
        if (bs.length) this.log(`${a.x.p.name} is blocked by ${bs.map(b => `${b.x.p.name} (${b.power}/${b.toughness})`).join(' and ')}`);
        groups.push({ i, o, st: Object.assign(fightState(a, bs), { defender: o }), life: this.oppLife[i], expected: (p.plan?.get(p.group.find(s => s.x === a.x)) ?? []).map(b => b.x) });
      }
    }
    for (const { st } of groups) for (const b of st.bs) this.table.combat.blocking.add(b.x);
    // block triggers: "whenever ~ blocks" (the blocker's player; that creature: the attacker) and "whenever ~ becomes
    // blocked" (the attacker's: once; "becomes blocked by a creature", on.perBlocker: once for each blocker, that one the
    // subject)
    for (const { o, st } of groups) {
      for (const b of st.bs) o.fire(b.x.p.effects.filter(e => e.when === 'blocks'), { src: b.x, via: b.x.p.name, subject: st.a.x });
      if (!st.bs.length) continue;
      const blocked = st.a.x.p.effects.filter(e => e.when === 'becomesBlocked');
      this.fire(blocked.filter(e => !e.on?.perBlocker), { src: st.a.x, via: st.a.x.p.name, player: o, defender: o });
      for (const b of st.bs) this.fire(blocked.filter(e => e.on?.perBlocker), { src: st.a.x, via: st.a.x.p.name, player: o, defender: o, subject: b.x });
      this.fireAttached(st.a.x, 'attachedBlocked', { player: o, defender: o });
    }
    this.flush();
    // the declare blockers step: combat tricks (src/engine/stack.js), then the numbers as they are now
    const refresh = () => {
      for (const { o, st } of groups) {
        if (!this.battlefield.includes(st.a.x)) st.goneA = true;
        else st.a = Object.assign(combatant(this, st.a.x, all), { at: st.a.at });
        st.bs = st.bs.map((b, k) => { if (!o.battlefield.includes(b.x)) { st.gone[k] = true; return b; } return combatant(o, b.x); });
        // damage marked since blocks (a block trigger's damage that didn't kill) counts toward the combat damage
        if (!st.goneA) st.dmgA = Math.max(st.dmgA, st.a.x.marked ?? 0);
        st.dmgB = st.dmgB.map((d, k) => st.gone[k] ? d : Math.max(d, st.bs[k].x.marked ?? 0));
      }
    };
    // (first the numbers after the block triggers: a creature they removed or damage they dealt)
    if (groups.length) { refresh(); combatTricks(this.table, this, groups, refresh); this.flush(); refresh(); }
    const dealt = new Map();
    for (const step of damageSteps(groups.map(g => g.st))) {
      const hits = [], deaths = [], hitWho = new Map();      // (hitWho: the player each attacker dealt damage, ctx.defender)
      const creatureHits = [];                               // [player, creature, its player, the creature it dealt damage to]
      const taken = new Map(), toPlayerBy = new Map();      // (damage each creature was dealt / each attacker dealt its player in this step: "that much")
      for (const { i, o, st } of groups) {
        if (!this.battlefield.includes(st.a.x)) st.goneA = true;         // removed from combat
        st.bs.forEach((b, k) => { if (!o.battlefield.includes(b.x)) st.gone[k] = true; });
        if (st.a.at && !(st.a.at.battle ? this : o).battlefield.includes(st.a.at.x)) st.noTarget = true;   // the planeswalker or battle it attacks is gone
        const shield = !st.a.at && o.preventShields?.find(s => s.source === st.a.x);
        if (shield) st.a.noPlayer = true;
        const ev = damageStep(st, step);
        if (shield && (!st.blocked || st.a.trample) && strikesNow(st.a, step)) {
          st.a.noPlayer = false;
          o.preventShields.splice(o.preventShields.indexOf(shield), 1);
          const prevented = fight({ ...st.a, noPlayer: false }, st.bs.filter((b, k) => !st.gone[k] && !st.deadB[k]), st.blocked).toPlayer;   // (what it would have dealt)
          o.log(`damage from ${st.a.x.p.name} is prevented`);
          if (shield.gain && prevented) o.gainLife(prevented, 'damage prevented');
        }
        if (ev.toPlayer > 0 && st.a.at) {
          const w = st.a.at.x;
          if (st.a.at.battle) {
            w.defense -= ev.toPlayer;
            this.log(`${st.a.x.p.name} deals ${ev.toPlayer} damage to ${w.p.name} (defense ${Math.max(0, w.defense)})`);
          } else {
            w.loyalty -= ev.toPlayer;
            this.log(`${st.a.x.p.name} deals ${ev.toPlayer} damage to ${w.p.name} (loyalty ${Math.max(0, w.loyalty)})`);
            if (w.loyalty <= 0) deaths.push([o, w]);
          }
        } else if (ev.toPlayer > 0) { this.combatHit(st.a, i, ev.toPlayer); hits.push(st.a); hitWho.set(st.a, o); toPlayerBy.set(st.a, ev.toPlayer); dealt.set(i, (dealt.get(i) ?? 0) + ev.toPlayer); }
        if (ev.gainA) this.gainLife(ev.gainA, `${st.a.x.p.name}, lifelink`);
        ev.gainB.forEach((n, k) => { if (n) o.gainLife(n, `${st.bs[k].x.p.name}, lifelink`); });
        // the damage stays marked until the end of the turn (state-based actions see it: a creature whose toughness
        // drops later this turn, when a lord dies, dies of it)
        if (!st.goneA && this.battlefield.includes(st.a.x) && st.dmgA > 0) st.a.x.marked = st.dmgA;
        st.bs.forEach((b, k) => { if (!st.gone[k] && o.battlefield.includes(b.x) && st.dmgB[k] > 0) b.x.marked = st.dmgB[k]; });
        if (st.a.x.prevent) st.a.x.prevent = st.prevA;          // what is left of a damage shield
        // shield counters that prevented damage in this step (src/engine/combat.js) are removed
        const unshield = (x, n) => { if (n > 0 && x.counters?.shield) { x.counters = { ...x.counters, shield: Math.max(0, x.counters.shield - n) }; this.log(`${x.p.name}: a shield counter is removed instead of damage`); } };
        unshield(st.a.x, (st.shieldA ?? 0) - (st.shieldADone ?? 0)); st.shieldADone = st.shieldA ?? 0;
        st.bs.forEach((b, k) => { unshield(b.x, (st.shieldB?.[k] ?? 0) - (st.shieldBDone?.[k] ?? 0)); (st.shieldBDone ??= [])[k] = st.shieldB?.[k] ?? 0; });
        st.bs.forEach((b, k) => { if (b.x.prevent) b.x.prevent = st.prevB[k]; });
        for (const k of ev.hitB) { creatureHits.push([this, st.a.x, o, st.bs[k].x]); taken.set(st.bs[k].x, (taken.get(st.bs[k].x) ?? 0) + ev.toB[k]); }
        for (const k of ev.hitA) creatureHits.push([o, st.bs[k].x, this, st.a.x]);
        if (ev.hitA.length) taken.set(st.a.x, (taken.get(st.a.x) ?? 0) + ev.toA);
        if (ev.deadA) deaths.push([this, st.a.x]);
        for (const k of ev.deadB) deaths.push([o, st.bs[k].x]);
        if (ev.regenA && this.battlefield.includes(st.a.x)) this.regenerate(st.a.x);
        for (const k of ev.regenB) if (o.battlefield.includes(st.bs[k].x)) o.regenerate(st.bs[k].x);
      }
      // state-based actions: the creatures with lethal damage die at the same time (rule 704.5g)
      for (const [owner, x] of deaths) if (owner.battlefield.includes(x)) { this.log(x.loyalty !== undefined && x.loyalty <= 0 ? `${x.p.name} has no loyalty left` : `${x.p.name} dies in combat`); owner.leave(x, 'graveyard'); }
      for (const a of hits) if (this.battlefield.includes(a.x)) {
        this.fire([...a.x.p.effects.filter(e => e.when === 'combatDamage'), ...this.grantedTo(a.x, 'combatDamage')], { src: a.x, via: a.x.p.name, amount: toPlayerBy.get(a) ?? a.power, defender: hitWho.get(a) });
        this.fireAttached(a.x, 'attachedCombatDamage', { amount: toPlayerBy.get(a) ?? a.power, defender: hitWho.get(a) });
      }
      // "whenever equipped creature deals combat damage" (to a player or a creature): once per creature in this step
      const dealers = new Map(hits.map(a => [a.x, [this, toPlayerBy.get(a) ?? a.power]]));
      for (const [from, x, to, y] of creatureHits) if (!dealers.has(x)) dealers.set(x, [from, taken.get(y) ?? 1]);
      for (const [x, [from, amount]] of dealers) if (from.battlefield.includes(x)) from.fireAttached(x, 'attachedAnyCombatDamage', { amount });
      for (const y of [...this.battlefield]) for (const e of y.p.effects.filter(e => e.when === 'youCombatDamage'))
        if (hits.some(a => matchesEvent(e.on, a.x.p, { x: a.x, src: y, chosenType: this.pilot.chosenType }))) this.fire([e], { src: y, via: y.p.name, amount: hits.filter(a => matchesEvent(e.on, a.x.p, { x: a.x, src: y, chosenType: this.pilot.chosenType })).reduce((s, a) => s + (toPlayerBy.get(a) ?? a.power), 0) });
      this.eachCombatDamage(hits.map(a => ({ x: a.x, amount: toPlayerBy.get(a) ?? a.power, ctx: { defender: hitWho.get(a) } })));
      // "whenever ~ deals combat damage to a creature" (ctx.subject: that creature) for each creature it dealt damage to,
      // and "whenever ~ is dealt damage" once per creature dealt damage in this step - dead or alive by now (the damage
      // was dealt; a trigger of a creature that died with it still resolves)
      const dealtTo = new Set();
      for (const [from, x, to, y] of creatureHits) {
        from.fire(x.p.effects.filter(e => e.when === 'damagesCreature'), { src: x, via: x.p.name, subject: y });
        if (!dealtTo.has(y)) to.fire(y.p.effects.filter(e => e.when === 'dealtDamage'), { src: y, via: y.p.name, amount: taken.get(y) ?? 1 });
        dealtTo.add(y);
      }
      this.flush();
    }
    this.table.combat = null;
    for (const tok of myriad) if (this.battlefield.includes(tok)) this.leave(tok, 'exile');
    for (const p of plan) p.d.o.attackedBy = 0;
    this.table.onCombat?.(this, groups);          // (for analysis scripts: every fight as it ended)
    const others = this.table.others(this);
    for (const [i, n] of dealt) this.log(`combat: ${n} damage to ${others[i].name} (${this.oppLife.map(l => Math.max(0, l)).join('/')})`);
    if (!dealt.size) this.log(`attack with ${all.map(x => x.p.name).join(', ')}: all blocked`);
    if (this.oppLife.every(l => l <= 0)) this.win('combat damage');
  }
  // with the rule checks on: the blocks are legal (rule 509.1) - each blocker its player's own untapped creature, on one
  // attacker, that can block it (evasion, protection, "can't block"), menace with two or more, "one blocker" with one;
  // and nobody attacks itself
  checkBlocks(o, att, blocks) {
    if (o === this) throw new Error(`${this.name} attacks itself`);
    const used = new Set();
    for (const a of att) {
      const bs = blocks.get(a) ?? [];
      if (a.menace && bs.length === 1) throw new Error(`${a.x.p.name} (menace) blocked by one creature`);
      if (a.oneBlocker && bs.length > 1) throw new Error(`${a.x.p.name} blocked by ${bs.length} creatures`);
      for (const b of bs) {
        if (used.has(b.x)) throw new Error(`${b.x.p.name} blocks two attackers`);
        used.add(b.x);
        if (!o.battlefield.includes(b.x) || b.x.tapped || o.keywordsOf(b.x).includes("can't block")) throw new Error(`${b.x.p.name} can't block`);
        if (!canBlock(b, a)) throw new Error(`${b.x.p.name} can't block ${a.x.p.name}`);
      }
    }
  }
  // combat damage to a player: life, or poison counters (infect; toxic adds one), and commander damage (rule 903.10a)
  combatHit(a, i, n) {
    this.noteDamage(i, n);
    if (a.infect) this.poison[i] += n; else this.oppLife[i] -= n;
    if (a.toxic) this.poison[i] += 1;
    if (a.commander) this.cmdDamage[i] += n;
    const them = this.table.others(this)[i];
    (them.damageFrom ??= new Map()).set(this, (them.damageFrom.get(this) ?? 0) + n);
    if (this.poison[i] >= 10 || this.cmdDamage[i] >= 21) this.oppLife[i] = Math.min(0, this.oppLife[i]);
    this.combatDamageToMonarch(i, 'you');
  }

  gainLife(n, via) {
    if (!(n > 0)) return;
    // life gain replacements on our battlefield: the ones that add first, then the ones that double (the order that gains most)
    const mods = this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'lifeMod'));
    n = (n + mods.reduce((s, e) => s + (e.plus ?? 0), 0)) * mods.reduce((s, e) => s * (e.factor ?? 1), 1);
    this.life += n;
    this.lifeGainedThisTurn = (this.lifeGainedThisTurn ?? 0) + n;
    this.log(`gain ${n} life (${via ?? ''}): ${this.life}`);
    this.event('youGainLife', { types: [], subtypes: [], effects: [] }, { what: `gained ${n} life`, amount: n });
  }

  // a static haste source ("all creatures have haste") on the battlefield
  // (on: only a kind of creature, "goblins you control have haste")
  staticHaste(p) { return this.battlefield.some(y => y.p.effects.some(e => e.when === 'static' && e.do === 'grantHaste' && matchesFilter(e.filter, p) && (!e.condition || conditionMet(this, e.condition, { src: y })) && (!e.on || matchesEvent({ ...e.on, another: undefined }, p, { chosenType: this.pilot?.chosenType, chosenColor: this.pilot?.chosenColor })))); }

  // "activated abilities of creatures you control cost {2} less" (generic mana only, never below one mana)
  // (ab: the ability, for what makes only that ability cheaper; see ownAbilityCost)
  abilityCost(x, cost, ab = null) {
    cost = this.ownAbilityCost(x, cost, ab);
    if (!cost) return cost;
    const less = this.battlefield.reduce((s, y) => s + y.p.effects.filter(e => e.do === 'abilityCostReduction' && !e.self && matchesEvent(e.on, x.p, { x })).reduce((t, e) => t + e.n, 0), 0);
    if (!less) return cost;
    const before = costMv(cost);
    const generic = Math.max(0, (cost.generic ?? 0) - less);
    const pips = before - (cost.generic ?? 0);
    return { ...cost, generic: before > 0 && pips + generic < 1 ? 1 : generic };
  }

  // "this ability costs {1} less to activate for each legendary creature you control", "... if <condition>": the
  // ability's own reduction (generic mana only; it can reach zero). x: the permanent or the card in hand or graveyard
  ownAbilityCost(x, cost, ab) {
    if (!cost || !cost.generic || !ab) return cost;
    let less = 0;
    for (const e of ab.effects) {
      if (e.do !== 'abilityCostReduction' || !e.self) continue;
      if (e.condition) less += conditionMet(this, e.condition, { src: x }) ? e.n : 0;
      else less += (e.n ?? 1) * countOf(this, e.spec, { src: x });
    }
    return less ? { ...cost, generic: Math.max(0, cost.generic - less) } : cost;
  }

  commanderTax(card) { return 2 * (this.commanderCasts.get(card.p.name) ?? 0); }

  // an additional beginning phase (untap, upkeep, draw) after the second main phase; then only instant-speed plays
  extraBeginningPhase() {
    this.log('additional beginning phase');
    for (const x of this.battlefield) if (!(x.p.mana?.noUntap && x.tapped)) x.tapped = false;
    this.trigger('upkeep');
    this.draw(1);
    this.trigger('drawStep');
    this.pool = buildPool(this);
    this.instantSpeed = true;
    try { this.actionLoop(false); } finally { this.instantSpeed = false; }
  }

  candidates(late) {
    const out = [];
    const seen = new Set();
    for (const card of this.hand) {
      if (card.p.land || seen.has(card.p.name)) continue;
      seen.add(card.p.name);
      if (!card.p.alt.suspend?.only) out.push({ card, from: 'hand', cost: this.reducedCost(card.p, card.p.cost) });
      if (card.p.effects.some(e => e.do === 'freeIfCommander') && this.battlefield.some(x => x.p.commander)) out.push({ card, from: 'hand', cost: {}, free: true, x: 0 });
      if (card.p.alt.suspend && !this.instantSpeed) out.push({ card, from: 'hand', cost: card.p.alt.suspend.cost, suspend: true });
      if (card.p.alt.cycling) out.push({ card, from: 'hand', cost: card.p.alt.cycling, cycle: true });
      // cast face down for {3} (morph, disguise): when turning it face up later does something of its own
      if (faceDownCastable(card.p) && turnUpEffects(card.p).length && !this.instantSpeed) out.push({ card, from: 'hand', cost: { generic: 3, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] }, faceDown: true });
    }
    // turn a face-down permanent face up (a special action, any time we could pay: here in the main phase)
    for (const x of this.battlefield) { const cost = this.turnUpCost(x); if (cost) out.push({ turnUp: true, perm: x, cost }); }
    for (const card of this.commandZone) out.push({ card, from: 'command', cost: this.reducedCost(card.p, { ...card.p.cost, generic: (card.p.cost.generic ?? 0) + this.commanderTax(card) }, 'command') });
    for (const card of this.gy) {
      const fb = card.p.alt.flashback;
      if (card.p.alt.unearth && !this.instantSpeed) out.push({ card, from: 'graveyard', cost: card.p.alt.unearth, unearth: true });
      if (fb) {
        const reduce = card.p.alt.minusCommanderMv ? Math.max(0, ...this.commandZone.concat(this.battlefield.filter(x => x.p.commander)).map(c => c.p.mv)) : 0;
        out.push({ card, from: 'graveyard', cost: { ...fb, generic: Math.max(0, (fb.generic ?? 0) - reduce) }, flashback: true });
      }
      if (this.castFromGraveyard && matchesFilter(this.castFromGraveyard, card.p) && !card.p.land) out.push({ card, from: 'graveyard', cost: card.p.cost, viaPermission: true });
      else if (!card.p.land && this.graveyardPlayable(card, false)) out.push({ card, from: 'graveyard', cost: this.reducedCost(card.p, card.p.cost, 'graveyard'), viaStatic: true });
      for (const way of graveyardWays(this, card, { late })) out.push({ card, from: 'graveyard', cost: this.reducedCost(card.p, way.cost ?? card.p.cost, 'graveyard'), way });
    }
    for (const i of this.impulse) if (!i.card.p.land) out.push({ card: i.card, from: 'exile', cost: i.free ? {} : this.reducedCost(i.card.p, i.card.p.cost, 'exile'), ...(i.free ? { free: true, x: 0 } : {}) });
    const top = this.lib[0];
    if (top && !top.p.land) {
      const perm = this.topPlayable(top, false);
      // paying life instead of mana: within the life budget
      if (perm?.e.payLife) { if ((this.lifePaid ?? 0) + top.p.mv <= LIFE_BUDGET) out.push({ card: top, from: 'libraryTop', cost: {}, payLife: top.p.mv }); }
      else if (perm) out.push({ card: top, from: 'libraryTop', cost: this.reducedCost(top.p, top.p.cost, 'libraryTop') });
    }
    for (const b of this.borrowed) {
      if (b.saved || b.card.p.land || (b.card.p.cost.X && !b.free)) continue;
      const free = b.free || b.freeTurn === this.turn;
      let cost = free ? {} : b.anyMana ? { generic: costMv(b.card.p.cost) } : b.card.p.cost;
      // (mana that may only be spent on spells we don't own, made this turn: it pays the generic part first, then any pips)
      const kept = !free && this.notOwnedManaTurn === this.turn ? this.notOwnedMana : 0;
      if (kept > 0) {
        cost = { ...cost };
        let k = kept;
        for (const col of ['generic', 'W', 'U', 'B', 'R', 'G', 'C']) { const d = Math.min(cost[col] ?? 0, k); if (d) { cost[col] -= d; k -= d; } }
      }
      out.push({ card: b.card, from: 'borrowed', cost, free, ...(free ? { x: 0 } : {}) });
    }
    addFreeCasts(this, out);          // ("you may cast ... spells without paying their mana costs")
    for (const x of this.battlefield) for (const ab of abilities(x.p)) if (!ab.fromHand && !ab.fromGraveyard && this.canActivate(x, ab)) out.push({ ability: ab, perm: x, cost: this.abilityCost(x, ab.cost, ab) });
    for (const [zone, cards] of [['hand', this.hand], ['graveyard', this.gy]]) {
      const seenZone = new Set();
      for (const card of cards) {
        if (seenZone.has(card.p.name)) continue;
        seenZone.add(card.p.name);
        for (const ab of abilities(card.p)) {
          if (!(zone === 'hand' ? ab.fromHand : ab.fromGraveyard) || ab.unknownCost || ab.unknownCondition || ab.tap) continue;
          if (ab.discardCost && this.hand.length - (zone === 'hand' ? 1 : 0) < ab.discardCost) continue;
          if (ab.exileGraveyard && this.gy.filter(c => c !== card && matchesFilter(ab.exileGraveyard.filter, c.p)).length < ab.exileGraveyard.n) continue;
          if (ab.sacrificeOther && !this.canSacrifice(ab.sacrificeOther, ab.sacrificeCount)) continue;
          if (ab.condition && zone === 'graveyard' && !conditionMet(this, ab.condition, { src: card })) continue;
          if (ab.stays && !this.canUseFromGraveyard(card, ab)) continue;
          out.push({ ability: ab, zoneCard: card, zone, cost: this.ownAbilityCost(card, ab.cost, ab) });
        }
      }
    }
    if (late && this.clues) out.push({ clue: true, cost: { generic: 2 } });
    // equip (sorcery speed): the best creature to attach each equipment to
    // ("equip legendary creature {3}" and the like: the cheapest equip cost that creature allows, or only those creatures)
    // (an equip our permanents grant to all our Equipment: "Equipment you control have equip {0}")
    const granted = this.battlefield.flatMap(y => y.p.effects.filter(e => e.do === 'equipGrant' && (!e.condition || conditionMet(this, e.condition, { src: y }))));
    if (!late && !this.instantSpeed) for (const x of this.battlefield) if ((x.p.equip || x.p.equipFor || (granted.length && x.p.subtypes?.includes('Equipment'))) && !(x.equippedTo && x.p.effects.some(e => e.when === 'unattached'))) {
      const costFor = c => [...(x.p.equip ? [x.p.equip] : []), ...[...(x.p.equipFor ?? []), ...(x.p.subtypes?.includes('Equipment') ? granted : [])].filter(f => f.legendary ? c.p.legendary : f.commander ? c.p.commander : !f.subtype || c.p.subtypes.includes(f.subtype)).map(f => f.cost)]
        .sort((a, b) => costMv(a) - costMv(b))[0];
      const best = this.creatures().filter(c => c !== x.equippedTo && !this.protectedFrom(c, x) && costFor(c)).map(c => ({ c, v: this.pilot.equipValue(this, x, c) })).sort((a, b) => b.v - a.v)[0];
      // (moving it from one creature to another: only for a clear gain, Pilot.equipValue)
      if (best && best.v > (x.equippedTo ? 0.5 : 0)) out.push({ equip: true, perm: x, target: best.c, cost: this.abilityCost(x, costFor(best.c)), v0: best.v });
    }
    // planeswalkers: one loyalty ability per turn
    for (const x of this.battlefield) {
      if (x.loyalty === undefined || x.usedThisTurn.has('loyalty')) continue;
      const groups = {};
      for (const e of x.p.effects.filter(e => e.when === 'loyalty')) (groups[e.loyalty] ??= []).push(e);
      for (const [delta, effects] of Object.entries(groups)) {
        const d = parseInt(String(delta).replace('−', '-'), 10) || 0;
        if (x.loyalty + d >= 0) out.push({ loyaltyAbility: { delta: d, effects }, perm: x, cost: null });
      }
    }
    // outside a main phase (the additional beginning phase): instants, flash, cycling and abilities only
    const now = this.instantSpeed ? out.filter(c => !c.card || c.cycle || c.card.p.types.includes('Instant') || c.card.p.keywords.includes('flash')) : out;
    // ("can't cast" and "can't activate abilities of ..." restrictions: suspending and cycling aren't casting)
    return now.filter(c => (c.card ? c.cycle || c.suspend || !this.castBanned(c.card.p, c.from) : !(c.perm && c.ability) || !this.castBanned(null, null, c.perm)));
  }

  // the other costs and limits of an ability that brings the card itself back from the graveyard
  canUseFromGraveyard(card, ab) {
    if (ab.oncePerTurn && card.gyAbility === this.turnKey) return false;
    if (ab.tapOther && this.tapOtherChoice(card, ab.tapOther).length < ab.tapOther.n) return false;
    if (ab.returnLands && this.lands().length < ab.returnLands) return false;
    return !ab.lifeCost || ((this.lifePaid ?? 0) + ab.lifeCost <= LIFE_BUDGET && this.life - ab.lifeCost >= 5);
  }

  canActivate(x, ab) {
    if (ab.unknownCost || ab.unknownCondition) return false;      // the profile couldn't read the full cost or restriction
    // "its activated abilities can't be activated" (an Aura on it: p.auraHarm; its mana abilities are not held back here)
    if (x.p.keywords.includes('no activated abilities')) return false;
    if (!ab.tap && (x.usedCount?.[ab.key] ?? 0) >= MAX_UNTAPPED_USES) return false;
    if (ab.tap && (x.tapped || (x.sick && isCreature(x.p)))) return false;
    if (ab.oncePerTurn && x.usedThisTurn.has(ab.key)) return false;
    if (ab.removeCounter && (x.counters?.[ab.removeCounter.kind] ?? 0) < ab.removeCounter.n) return false;
    if (ab.effects.some(e => e.do === 'levelUp') && (this.instantSpeed || !this.inMain)) return false;     // level up as a sorcery
    if (ab.tapOther && this.tapOtherChoice(x, ab.tapOther).length < ab.tapOther.n) return false;
    // (the tapped land can't pay for its own ability)
    if (givenTap(ab) && ab.cost && costMv(ab.cost) > 0) { const host = this.tapOtherChoice(x, ab.tapOther)[0]; if (!pay(this, this.pool.filter(u => u.src !== host), ab.cost, { dry: true })) return false; }
    if (ab.exileGraveyard && this.gy.filter(c => matchesFilter(ab.exileGraveyard.filter, c.p)).length < ab.exileGraveyard.n) return false;
    if (ab.requiresPrepared && !x.prepared) return false;
    if (ab.condition && !conditionMet(this, ab.condition, { src: x })) return false;
    if (ab.discardCost && this.hand.length < ab.discardCost) return false;
    if (ab.sacrificeOther && !this.canSacrifice(ab.sacrificeOther, ab.sacrificeCount)) return false;
    // a land or mana rock that uses {T} for something else must still have its mana in the pool
    const makesMana = x.land ? landCanTap(this, x) : !!x.p.mana;
    if (ab.tap && makesMana && !this.pool.some(u => u.src === x)) return false;
    return true;
  }

  value(c) {
    const pilot = this.pilot;
    if (c.clue) return 8;
    if (c.equip) return c.v0;
    if (c.loyaltyAbility) {
      const { delta, effects } = c.loyaltyAbility;
      return effects.reduce((s, e) => s + (e.do === 'addMana' ? 6 * (e.amount || 0) : pilot.effectValue(this, e, { src: c.perm })), 0) + (delta > 0 ? 2 : delta < 0 ? -3 * -delta : 0);
    }
    if (c.ability && c.zoneCard) {
      const ab = c.ability;
      // (what an ability that brings the card back takes: lands returned to hand, permanents sacrificed or tapped, cards exiled)
      const price = !ab.stays ? 0 : (ab.returnLands ?? 0) * (this.lands().length <= 6 ? 12 : 5) + (ab.sacrificeOther ? this.sacrificeCost(ab.sacrificeOther, ab.sacrificeCount ?? 1, null) : 0)
        + 2 * (ab.tapOther?.n ?? 0) + (ab.exileGraveyard?.n ?? 0) + 0.5 * (ab.lifeCost ?? 0);
      return -price + ab.effects.reduce((s, e) => s + pilot.effectValue(this, e, { src: c.zoneCard }), 0)
        + (c.zone === 'hand' && !ab.exileSelf ? pilot.discardGain(this, c.zoneCard) : 0) + (ab.discardCost ? pilot.discardValue(this, ab.discardCost, c.zoneCard) : 0);
    }
    if (c.ability) {
      const ab = c.ability;
      let v = ab.effects.reduce((s, e) => s + pilot.effectValue(this, e, { src: c.perm }), 0);
      if (ab.discardCost) v += pilot.discardValue(this, ab.discardCost);
      // removing +1/+1 counters costs power, and the creature itself when its toughness drops to 0
      if (ab.removeCounter?.kind === '+1/+1' && isCreature(c.perm.p)) {
        v -= 0.6 * ab.removeCounter.n;
        if (this.toughnessOf(c.perm) - ab.removeCounter.n <= 0) v -= Math.min(10, pilot.creatureValue(c.perm.p));
      }
      // untapping lands for mana only counts for the mana it gains (Deserted Temple: pay {1}, untap a land = nothing)
      const untap = ab.effects.find(e => e.do === 'untapLands');
      if (untap) v -= 5 * Math.min(untap.n ?? 1, ab.cost ? costMv(ab.cost) : 0);
      if (ab.sacrifice) v -= c.perm.p.mana ? pilot.permanentValue(this, c.perm.p) : Math.min(10, pilot.creatureValue(c.perm.p));
      // a fetch land with no mana cost is cracked first: the land it finds makes the mana (when it enters untapped, or when
      // the fetch land can't make mana itself); otherwise its own mana may be spent first and it can't be cracked
      const fetch = c.perm.land && ab.tap && ab.sacrifice && !c.cost && ab.effects.find(e => e.do === 'fetchBasic');
      if (fetch && v > 0 && (!fetch.tapped || !landCanTap(this, c.perm))) v += 40;
      // "sacrifice two artifacts": what goes is part of the cost (the cheapest ones, as sacrificeChosen picks them; a treasure ~1)
      if (ab.sacrificeOther) v -= this.sacrificeCost(ab.sacrificeOther, ab.sacrificeCount ?? 1, c.perm);
      if (ab.returnSelf) v -= 2 * c.perm.p.mv;
      if (ab.exileSelf) v -= c.perm.p.mana ? pilot.permanentValue(this, c.perm.p) : Math.min(10, pilot.creatureValue(c.perm.p));
      if (ab.tapOther) v -= 2 * ab.tapOther.n;
      if (ab.effects.some(e => e.do === 'castFromGraveyard')) {
        // only worth it when there is something to cast from the graveyard right after
        const best = pilot.bestTarget(this, this.gy.filter(g => matchesFilter(ab.effects.find(e => e.do === 'castFromGraveyard').filter, g.p)));
        v = best && pay(this, this.pool, best.p.cost, { dry: true, x: 0 }) && this.poolAfter(c.cost, best.p.cost) ? pilot.creatureValue(best.p) - 5 + pilot.discardValue(this, ab.discardCost ?? 0) : 0;
      }
      return v;
    }
    if (c.unearth) return 3 + pilot.effectsValue(this, c.card.p.effects.filter(e => e.when === 'etb'));
    if (c.suspend) {
      // cast for free N turns later: worth less the longer the wait
      const n = c.card.p.alt.suspend.n;
      return pilot.castValue(this, c.card) * (n <= 1 ? 0.8 : n <= 2 ? 0.6 : n <= 4 ? 0.45 : 0.3);
    }
    if (c.cycle) return 8 + pilot.effectsValue(this, c.card.p.effects.filter(e => e.when === 'cycle')) + pilot.discardGain(this, c.card);
    // face down now, the card and its "when ~ is turned face up" later (a little less than the card now: the wait)
    if (c.faceDown) return 0.8 * pilot.castValue(this, c.card) + 0.7 * pilot.effectsValue(this, turnUpEffects(c.card.p), { src: c.card });
    // turning it face up: the card's body instead of a 2/2, and what turning it up does
    if (c.turnUp) {
      const p = c.perm.card.p;
      return Math.max(0, pilot.permanentValue(this, p) - pilot.creatureValue(FACE_DOWN)) + pilot.effectsValue(this, turnUpEffects(p), { src: c.perm }) + 1;
    }
    const p = c.card.p;
    if (p.effects.some(e => e.do === 'addMana' && e.when === 'resolve')) return 0;   // rituals: see ritualValue
    return pilot.castValue(this, c.card, { from: c.from, x: c.x ?? 0 }) - (c.way ? extraPrice(this, c.card, c.way.extra) : 0);
  }

  // the cost of a spell after reductions ("artifact spells you cast cost {1} less", "costs {1} less for each artifact
  // you control", affinity). Only the generic part goes down.
  // Cost changes of permanents (rule 601.2f) count from every player at a table: ours for our spells, another player's
  // "spells your opponents cast cost {1} more" and "noncreature spells cost {1} more" for ours too. `from`: the zone the
  // spell is cast from ("spells you cast from anywhere other than your hand").
  reducedCost(p, cost, from = 'hand') {
    if (!cost) return cost;
    let less = 0;
    const pips = {};
    for (const g of this.table?.games ?? [this]) for (const y of g.battlefield) for (const e of y.p.effects) {
      if (e.do !== 'costReduction' || !this.costChangeFits(e, p, from, g, y)) continue;
      const times = (e.more ? -1 : 1) * (e.spec ? countOf(g, e.spec, { src: y }) : 1);
      less += (e.n ?? 0) * times;
      for (const [c, k] of Object.entries(e.pips ?? {})) pips[c] = (pips[c] ?? 0) + k * times;
    }
    // ("... you cast this turn cost {2} less", "the next spell you cast this turn costs {1} less": effects.js costReduction)
    for (const { e, src } of this.liveTempCosts()) if (this.costChangeFits(e, p, from, this, src)) less += (e.n ?? 0) * (e.spec ? countOf(this, e.spec, { src }) : 1);
    const count = on => this.battlefield.filter(y => matchesEvent(on, y.p, { x: y })).length;
    // "costs {1} less for each creature on the battlefield" (n per counted thing), "costs {X} less, where X is the total
    // power of creatures you control" (no n: the count itself)
    // ("costs {2} less to cast if you control a wizard": n when the condition holds; "costs {2}{U}{U} less": pips too)
    for (const e of p.effects.filter(e => e.do === 'selfCostReduction')) {
      if (e.condition) {
        if (!conditionMet(this, e.condition)) continue;
        less += e.n ?? 0;
        for (const [c, k] of Object.entries(e.pips ?? {})) pips[c] = (pips[c] ?? 0) + k;
      } else less += (e.n ?? 1) * countOf(this, e.spec, {});
    }
    if (Object.keys(pips).length) {
      cost = { ...cost };
      // (a colored reduction lowers only that color's part; an increase adds the pip)
      for (const [c, k] of Object.entries(pips)) cost[c] = Math.max(0, (cost[c] ?? 0) - k);
    }
    if (typeof p.alt?.affinity === 'string') { const on = parseSubject(p.alt.affinity.replace(/^for /, '')); if (on) less += count(on); }
    if (!less || (less > 0 && !cost.generic)) return cost;
    return { ...cost, generic: Math.max(0, (cost.generic ?? 0) - less) };
  }

  // does cost change e of player g's permanent y apply to our spell p, cast from `from`?
  costChangeFits(e, p, from, g, y) {
    const whose = e.whose ?? 'you';
    if (whose === 'you' ? g !== this : whose === 'opponents' && g === this) return false;
    if (e.from === 'notHand' ? from === 'hand' : e.from && !(e.from === 'graveyardOrExile' ? ['graveyard', 'exile'] : [e.from]).includes(from)) return false;
    if (e.condition && !conditionMet(g, e.condition, { src: y })) return false;
    // ("except during its controller's turn": the caster's own turn)
    if (e.notCasterTurn && (this.table ? this.table.active === this : !this.theirTurn)) return false;
    const fits = q => matchesEvent(e.on, q, { chosenType: g.pilot.chosenType });
    if (!fits(p)) return false;
    // "the first creature spell you cast each turn": the spells of that kind cast this turn before it
    return !e.nth || this.castsThisTurn().filter(fits).length + 1 === e.nth;
  }

  // the turn now, the same for every player at a table (this.turn there is the round)
  get turnKey() { return this.table ? `${this.table.round}:${this.table.order?.indexOf(this.table.active)}` : this.turn; }
  // the spells this player cast in the current turn, whoever's turn it is
  castsThisTurn() { return this.castsKey === this.turnKey ? this.castsNow : []; }
  noteCast(p, from = 'hand') {
    // ("the next spell you cast this turn costs {1} less": used up by the next spell it fits)
    const next = this.liveTempCosts().find(t => t.e.next && this.costChangeFits(t.e, p, from, this, t.src));
    if (next) this.tempCosts.splice(this.tempCosts.indexOf(next), 1);
    if (this.castsKey !== this.turnKey) { this.castsKey = this.turnKey; this.castsNow = []; }
    this.castsNow.push(p);
  }
  // this turn's cost changes made by spells and abilities (effects.js costReduction)
  liveTempCosts() {
    if (this.tempCosts?.length) this.tempCosts = this.tempCosts.filter(t => t.key === this.turnKey);
    return this.tempCosts ?? [];
  }

  // restrictions on casting (rule 101.2), static ones on any player's permanents and lasting ones (effects.js cantCast):
  // is player this barred from casting spell p from `from` now? Without p: from activating an ability of permanent x.
  castBanned(p, from = 'hand', x = null) {
    const host = this.table ?? this;
    const now = [];
    for (const g of this.table?.games ?? [this]) for (const y of g.battlefield) for (const e of y.p.effects) if (e.do === 'cantCast' && e.when === 'static') now.push({ e, g, y });
    if (host.castBans) host.castBans = host.castBans.filter(b => (b.e.until === 'yourNextTurn' ? b.g.turn === b.turn : b.key === this.turnKey) && (!this.table || this.table.alive(b.g)));
    for (const b of host.castBans ?? []) now.push(b);
    return now.some(({ e, g, y, player }) => {
      if (e.who === 'you' ? g !== this : e.who === 'opponents' ? g === this : e.who === 'target' ? player !== this : false) return false;
      if (e.condition && !conditionMet(g, e.condition, { src: y })) return false;
      if (!p) return !!e.abilities && x.p.types.some(t => e.abilities.includes(t.toLowerCase()));
      if (e.from === 'notHand' ? from === 'hand' : e.from && !e.from.includes({ libraryTop: 'library' }[from] ?? from)) return false;
      const fits = q => matchesEvent(e.on, q, { chosenType: g.pilot.chosenType });
      if (!fits(p)) return false;
      if (e.limit) return this.castsThisTurn().filter(fits).length >= e.limit;
      // "only any time they could cast a sorcery": their own main phase with nothing on the stack
      if (e.sorcery) return this.table ? this.table.active !== this || this.instantSpeed || this.table.stack.items.length > 0 : !!this.theirTurn;
      if (e.ownTurn) return this.table ? this.table.active !== this : !!this.theirTurn;
      return true;
    });
  }

  // extra ways to pay for this spell: convoke (untapped creatures), improvise (untapped artifacts), delve (cards in the
  // graveyard, the ones the pilot cares least about first). Sources that already make mana are left out.
  extraPayment(p) {
    if (!p?.alt) return [];
    const inPool = new Set(this.pool.map(u => u.src).filter(Boolean));
    const out = [];
    const colorsOf = q => ['W', 'U', 'B', 'R', 'G'].filter(c => (q.cost?.[c] ?? 0) > 0).join('') || 'C';
    if (p.alt.convoke) for (const y of this.battlefield) if (isCreature(y.p) && !y.tapped && !inPool.has(y)) out.push({ col: colorsOf(y.p), kind: 'convoke', src: y });
    if (p.alt.improvise) for (const y of this.battlefield) if (y.p.types.includes('Artifact') && !isCreature(y.p) && !y.tapped && !inPool.has(y)) out.push({ col: 'C', kind: 'improvise', src: y });
    if (p.alt.delve) for (const card of this.pilot.delveOrder(this, this.gy)) out.push({ col: 'C', kind: 'delve', card });
    return out;
  }

  // can we pay cost a and then cost b from the current pool?
  poolAfter(a, b) {
    const test = this.pool.slice();
    if (!pay(this, test, a ?? {}, { virtual: true })) return false;
    return !!pay(this, test, b, { dry: true });
  }

  // the mana a spell adds to this turn's pool when it resolves: a mana source with no activation cost that enters
  // untapped (a creature only with haste), basic lands put onto the battlefield untapped, treasures it makes
  manaOnArrival(p) {
    const out = [];
    if (p.mana && !p.entersTapped && !p.mana.cost && !p.mana.condition && !p.mana.fromLinked && !p.mana.perCount && !p.mana.perCounter && !(isCreature(p) && p.mana.sick && !p.keywords.includes('haste')))
      out.push(...unitsOf(p.mana.produces, p.mana.amount ?? 1, 'ritual', null));
    for (const e of p.effects) {
      if (!['cast', 'resolve', 'etb'].includes(e.when) || e.condition || e.mode !== undefined || (e.who && e.who !== 'self')) continue;
      if (e.do === 'fetchBasic' && !e.tapped) {
        const lands = fetchable(this, e);
        out.push(...unitsOf([...new Set(lands.flatMap(c => c.p.land.produces ?? []))], Math.min((typeof e.n === 'number' ? e.n : 1) - (typeof e.toHand === 'number' ? e.toHand : 0), lands.length), 'ritual', null));
      }
      if (e.do === 'treasure' && typeof e.n === 'number') out.push(...unitsOf(['W', 'U', 'B', 'R', 'G'], e.n, 'ritual', null));
    }
    return out;
  }

  // how many more spells (from hand and command zone, valued above 0) the pool pays for this turn after the forced ones:
  // a chosen set of the spells that add mana goes first (cheapest first, their mana added), then the forced ones, then the
  // rest cheapest first. -1: the forced ones can't all be paid. adds false: no spell adds mana (the same plan without it).
  spellsPayable(pool, spells, { forced = [], adds = true } = {}) {
    const byCost = (a, b) => costMv(a.cost) - costMv(b.cost);
    const isSrc = s => adds && s.adds.length > 0;
    const extra = spells.filter(s => isSrc(s) && !forced.includes(s)).sort(byCost).slice(0, 4);
    const others = spells.filter(s => !isSrc(s) && !forced.includes(s)).sort(byCost);
    const opts = s => ({ virtual: true, forCommander: s.from === 'command', exclude: s.card, forCard: s.card.p });
    let top = -1;
    for (let mask = 0; mask < 1 << extra.length; mask++) {
      const test = pool.slice();
      let n = 0, ok = true;
      for (const s of [...forced.filter(isSrc), ...extra.filter((_, i) => mask & (1 << i))].sort(byCost)) {
        if (pay(this, test, s.cost, opts(s))) { test.push(...s.adds); if (!forced.includes(s)) n++; } else if (forced.includes(s)) { ok = false; break; }
      }
      for (const s of forced.filter(s => !isSrc(s))) if (ok && !pay(this, test, s.cost, opts(s))) ok = false;
      if (!ok) continue;
      for (const s of others) if (pay(this, test, s.cost, opts(s))) n++;
      top = Math.max(top, n);
    }
    return top;
  }

  // one step of look-ahead for mana: a spell that adds mana this turn (manaOnArrival) goes first when it plus the best
  // spell payable after it is worth more than the best single play plus the best spell payable after that one, or as
  // much while the best play stays payable after it (then casting it first never costs anything)
  chainFirst(best, cands) {
    const plain = c => c.card && !c.cycle && !c.suspend && !c.faceDown && !c.turnUp && !c.unearth;
    const sources = cands.filter(c => c !== best && c.affordable && plain(c) && (c.adds ??= this.manaOnArrival(c.card.p)).length);
    if (!sources.length) return best;
    const next = cands.filter(c => (plain(c) || c.ability) && c.v > 0 && (!c.card?.p.cost?.X || c.x !== undefined));
    const opts = c => ({ x: c.x ?? 0, forCommander: c.from === 'command', exclude: c.card, forCard: c.card && !c.ability ? c.card.p : null });
    let keepsBest = false;
    const after = x => {
      const test = this.pool.slice();
      keepsBest = false;
      if (!pay(this, test, x.cost, { virtual: true, ...opts(x) })) return 0;
      if (plain(x)) test.push(...(x.adds ??= this.manaOnArrival(x.card.p)));
      const fits = next.filter(o => o !== x && (!o.card || o.card !== x.card) && pay(this, test, o.cost, { dry: true, ...opts(o) }));
      keepsBest = fits.includes(best);
      return Math.max(0, ...fits.map(o => o.v));
    };
    let pick = best, most = best.v + after(best);
    for (const c of sources) { const v = c.v + after(c); if (v > most + 1e-9 || (keepsBest && v >= most - 1e-9 && pick === best)) { most = v; pick = c; } }
    if (pick !== best) this.log(`mana first: ${pick.card.p.name} (then ${Math.round(most - pick.v)} more value) before ${best.card?.p.name ?? 'an ability'}`);
    return pick;
  }

  // Mana that appears during the turn (step 3, fix 2).
  // A source that counts ("add {G} for each Elf on the battlefield") makes as much as the count when it is tapped: an
  // untapped one's units follow the count (rule 605: the amount is known as the ability resolves). Units of a source
  // still untapped are all in the pool (spending one taps it); one fed to a filter (`also`) or held for combat is left.
  countedSource(x) { return x.land ? !!x.land.perCount : !!(x.p.mana && !x.p.mana.cost && (x.p.mana.perCount || x.p.mana.perCounter)); }
  refreshCounted() {
    const srcs = this.battlefield.filter(x => !x.tapped && this.countedSource(x) && !this.holding?.has(x) && !this.pool.some(u => u.also === x));
    if (!srcs.length) return;
    const fresh = buildPool(this);
    for (const x of srcs) {
      const now = fresh.filter(u => u.src === x);
      if (now.length === this.pool.filter(u => u.src === x).length) continue;
      const keep = this.pool.filter(u => u.src !== x);
      this.pool.length = 0; this.pool.push(...keep, ...now);
    }
  }
  // the counting sources whose count an attack of ours is expected to grow (an attacker or its Equipment that creates
  // tokens of the counted kind on attack or combat damage): they stay untapped until after combat
  holdForCombat() {
    const COMBAT = ['attack', 'combatDamage', 'equippedAttack', 'attachedCombatDamage'];
    const att = this.attackers();
    const tokens = [...att, ...this.battlefield.filter(y => att.includes(y.equippedTo))]
      .flatMap(x => x.p.effects.filter(e => COMBAT.includes(e.when) && e.do === 'createToken' && e.token && !e.condition).map(e => e.token));
    if (!tokens.length) return [];
    return this.battlefield.filter(x => {
      if (x.tapped || !this.countedSource(x)) return false;
      const per = x.land ? x.land.perCount : x.p.mana.perCount;
      return per?.on && (per.count === 'permanents' || per.count === 'creatures') && tokens.some(t => matchesEvent(per.on, t, {}));
    });
  }
  // the mana an Equipment's combat-damage trigger gives back this turn when creature c, attacking now, connects
  // ("you untap all lands you control", "add ...", "create a Treasure"); 0 when c won't attack this turn
  combatManaOf(x, c) {
    if (!this.inMain || this.combatDone || this.instantSpeed) return 0;
    if (x.equippedTo && this.attackers().includes(x.equippedTo)) return 0;     // (it rides an attacker already)
    if (c.tapped || c.p.keywords.includes('defender') || c.p.mana || c.p.tapMana) return 0;
    if (c.sick && !c.p.keywords.includes('haste') && !x.p.equipBoost?.haste) return 0;
    let m = 0;
    for (const e of x.p.effects.filter(e => e.when === 'attachedCombatDamage' && !e.condition)) {
      if (e.do === 'untapLands') m += Math.min(typeof e.n === 'number' ? e.n : 0, this.lands().length);
      else if (e.do === 'addMana' && typeof e.amount === 'number') m += e.amount;
      else if (e.do === 'treasure' && typeof e.n === 'number') m += e.n;
    }
    return m;
  }

  // the spells in hand and command zone the pilot would cast (valued above 0, no X), with their cost and the mana they add
  spellsToCast() {
    return [
      ...this.hand.filter(c => !c.p.land && !c.p.cost?.X).map(c => ({ card: c, from: 'hand', cost: this.reducedCost(c.p, c.p.cost) })),
      ...this.commandZone.filter(c => !c.p.cost?.X).map(c => ({ card: c, from: 'command', cost: this.reducedCost(c.p, { ...c.p.cost, generic: (c.p.cost.generic ?? 0) + this.commanderTax(c) }, 'command') })),
    ].filter(s => s.cost && this.pilot.castValue(this, s.card) > 0).map(s => ({ ...s, adds: this.manaOnArrival(s.card.p) }));
  }

  // a ritual is worth what it lets us cast this turn that we couldn't cast otherwise
  ritualValue(c, others) {
    const p = c.card.p;
    const e = p.effects.find(e => e.do === 'addMana');
    const amount = e.special === 'opponentsTappedLands' ? this.opponentsTappedLands() : (e.amount ?? 0);
    const test = this.pool.slice();
    if (!pay(this, test, c.cost, { virtual: true })) return 0;
    test.push(...unitsOf(e.produces, amount, 'ritual', null));
    let best = 0;
    for (const o of others) {
      if (o === c || typeof o.v !== 'number' || o.v < 50 || o.affordable) continue;   // other rituals have no value yet
      if (pay(this, test, o.cost, { dry: true, x: o.x ?? 0, forCommander: o.from === 'command' })) best = Math.max(best, o.v - 1);
    }
    return best;
  }

  affordable(c, v) {
    if (c.free || (c.way?.cost && !c.way.cost.X)) c.x = 0;       // (free, or another cost than its mana cost: X is 0, rule 107.3b)
    else if ((c.way?.cost ?? c.card?.p.cost)?.X && !c.cycle && !c.flashback) {
      c.x = this.pilot.chooseX(this, c.card, this.pool, c.way?.cost);
      if (c.x === null) return false;
    }
    const mk = c.card?.p.alt?.multikicker;
    if (mk && !c.cycle && !c.ability && c.card.p.effects.some(e => e.n === 'kicked')) {
      // as many kicks as the mana allows (at most 5)
      let k = 0;
      while (k < 5 && pay(this, this.pool, addCost(c.cost, mk, k + 1), { dry: true, forCommander: c.from === 'command', allowTreasure: false })) k++;
      c.cost = addCost(c.cost, mk, k); c.x = k;
    }
    // kicker: paid when the mana allows it and the card has an effect that only happens kicked
    const kick = c.card?.p.alt?.kicker;
    if (kick && typeof kick === 'object' && !kick.X && !c.cycle && !c.ability && !c.flashback && c.kicked === undefined && c.card.p.effects.some(e => e.condition?.kicked)) {
      c.kicked = !!pay(this, this.pool, addCost(c.cost, kick, 1), { dry: true, x: c.x ?? 0, forCommander: c.from === 'command', allowTreasure: false, exclude: c.card });
      if (c.kicked) c.cost = addCost(c.cost, kick, 1);
    }
    if (c.card && !c.cycle && !c.ability) {
      const p = c.card.p;
      const discard = p.effects.find(e => e.do === 'discard' && e.asCost);
      if (discard && this.hand.filter(h => h !== c.card).length < (discard.n === 'hand' ? 0 : discard.n)) return false;
      const sac = p.effects.find(e => e.do === 'sacrifice' && e.asCost);
      if (sac && !this.canSacrifice(sac.what)) return false;
      // a spell or aura with a target needs a legal one: "target creature card in a graveyard" (effects without a target,
      // such as "each player" or "all creature cards", can be cast anyway)
      const targeted = p.effects.find(e => isReanimation(e) && (e.aura || e.when === 'resolve') && !e.all && !e.symmetric);
      if (targeted) {
        const zones = targeted.from === 'opponent' ? this.opps.map(o => o.gy) : targeted.from === 'any' ? [this.gy, ...this.opps.map(o => o.gy)] : [this.gy];
        if (!zones.flat().some(g => g.p.types.includes('Creature') && matchesFilter(targeted.filter, g.p, { x: c.x ?? 0 }))) return false;
      }
    }
    const extra = c.card && !c.cycle && !c.ability ? this.extraPayment(c.card.p) : [];
    // at a table, with an instant answer in hand (a counterspell, instant removal): its cost stays open, unless this play is
    // clearly worth more (the commander, a big threat)
    if (this.reserve && this.hand.includes(this.reserve) && c.card !== this.reserve && v < RESERVE_BREAK) {
      const rest = [...(extra.length ? [...this.pool, ...extra] : this.pool)];
      if (!pay(this, rest, c.cost, { virtual: true, x: c.x ?? 0, forCommander: c.from === 'command', allowTreasure: v >= 30, exclude: c.card })) return false;
      if (!pay(this, rest, this.reserve.p.cost, { dry: true })) return false;
    }
    return !!pay(this, extra.length ? [...this.pool, ...extra] : this.pool, c.cost, { dry: true, x: c.x ?? 0, forCommander: c.from === 'command', allowTreasure: v >= 30, exclude: c.card, forCard: c.card && !c.ability ? c.card.p : null });
  }

  actionLoop(late) {
    for (let guard = 0; guard < 40; guard++) {
      this.flush();                        // (priority: waiting triggers first)
      if (!this.instantSpeed && this.playLand()) continue;
      if (this.inMain && (this.table ? this.table.active === this : true)) this.refreshCounted();
      const cands = this.candidates(late);
      const rituals = [];
      for (const c of cands) {
        if (c.card && !c.cycle && c.card.p.effects.some(e => e.do === 'addMana' && e.when === 'resolve')) { rituals.push(c); continue; }
        // a spell with X in its cost is valued with the X it would be cast with ("draw X cards": not X = 0)
        if (c.card?.p.cost.X && !c.cycle && !c.flashback && c.x === undefined) c.x = c.way?.cost && !c.way.cost.X ? 0 : this.pilot.chooseX(this, c.card, this.pool, c.way?.cost) ?? 0;
        c.v = this.value(c);
        c.affordable = c.v > 0 && this.affordable(c, c.v);
        if (c.ability?.tap && c.perm && !late && c.v < LATE_VALUE && !c.ability.effects.some(e => e.do === 'castFromGraveyard')) c.affordable = false;
      }
      for (const r of rituals) { r.v = this.ritualValue(r, cands) - (r.way ? extraPrice(this, r.card, r.way.extra) : 0); r.affordable = r.v > 0 && this.affordable(r, r.v); }
      const top = cands.filter(c => c.affordable).sort((a, b) => b.v - a.v)[0];
      // an equip whose combat-damage trigger gives back at least its cost in mana this turn goes first (the mana it
      // spends comes back after combat)
      const back = top && !late && cands.find(c => c.equip && c.affordable && this.combatManaOf(c.perm, c.target) > 0 && this.combatManaOf(c.perm, c.target) >= costMv(c.cost));
      if (back && back !== top) this.log(`mana after combat: equip ${back.perm.p.name} first`);
      const best = back || (top && !late ? this.chainFirst(top, cands) : top);
      if (!best) {
        // spare mana in the main phase: the most expensive permanent that can still go onto the battlefield
        const spare = late ? null : cands.filter(c => c.card && c.from === 'hand' && !c.cycle && !c.suspend && !c.faceDown && this.pilot.deployable(this, c.card) && this.affordable(c, 0))
          .sort((a, b) => b.card.p.mv - a.card.p.mv)[0];
        if (!spare) return;
        this.execute(spare);
        continue;
      }
      this.execute(best);
    }
  }

  // "activate only during your upkeep": those abilities in the upkeep, paid with what the untapped permanents make
  // (mana empties before the draw step; what was tapped stays tapped for the main phase)
  upkeepActions() {
    this.inUpkeep = true;
    this.pool = buildPool(this);
    try {
      for (let guard = 0; guard < 10; guard++) {
        this.flush();
        const best = this.candidates(true).filter(c => c.ability?.condition?.upkeep)
          .map(c => Object.assign(c, { v: this.value(c) })).filter(c => c.v > 0 && this.affordable(c, c.v)).sort((a, b) => b.v - a.v)[0];
        if (!best) break;
        this.execute(best);
      }
      this.flush();
    } finally { this.inUpkeep = false; this.pool = []; }
  }

  execute(c) {
    if (c.clue) { pay(this, this.pool, c.cost); this.clues--; this.draw(1); return; }
    if (c.equip) { pay(this, this.pool, c.cost); this.attach(c.perm, c.target); return; }
    if (c.loyaltyAbility) {
      const x = c.perm;
      x.usedThisTurn.add('loyalty');
      x.loyalty += c.loyaltyAbility.delta;
      this.use(x.p.name);
      this.log(`activate ${x.p.name} (${c.loyaltyAbility.delta > 0 ? '+' : ''}${c.loyaltyAbility.delta}): ${c.loyaltyAbility.effects.map(e => e.do).join(' + ')}`);
      this.resolveAbility(c.loyaltyAbility.effects, { src: x, via: x.p.name }, `${x.p.name} loyalty ability`);
      if (x.loyalty <= 0) this.leave(x, 'graveyard');
      return;
    }
    if (c.ability) return this.activate(c);
    if (c.turnUp) { pay(this, this.pool, c.cost); this.turnFaceUp(c.perm); return; }
    if (c.faceDown) {
      // a face-down creature spell (rule 702.37c): it resolves as a 2/2 with no abilities
      pay(this, this.pool, c.cost, { exclude: c.card });
      this.hand.splice(this.hand.indexOf(c.card), 1);
      this.log(`cast ${c.card.p.name} face down`);
      this.spellsThisTurn = (this.spellsThisTurn ?? 0) + 1;
      this.creatureSpellsThisTurn = (this.creatureSpellsThisTurn ?? 0) + 1;
      this.event('youCast', FACE_DOWN, { card: c.card, nth: this.spellsThisTurn, creatureNth: this.creatureSpellsThisTurn, from: 'hand', what: 'cast a face-down creature' });
      this.enterFaceDown(c.card, { how: 'cast', via: c.card.p.name });
      this.use(c.card.p.name);
      return;
    }
    if (c.unearth) {
      pay(this, this.pool, c.cost);
      this.gy.splice(this.gy.indexOf(c.card), 1);
      this.log(`unearth ${c.card.p.name}`);
      const x = this.enter(c.card, { how: 'unearth', temporary: 'exile' });
      if (x) x.sick = false;
      this.use(c.card.p.name);
      return;
    }
    if (c.suspend) {
      pay(this, this.pool, c.cost, { exclude: c.card });
      this.hand.splice(this.hand.indexOf(c.card), 1);
      this.suspended.push({ card: c.card, n: c.card.p.alt.suspend.n });
      this.log(`suspend ${c.card.p.name} (${c.card.p.alt.suspend.n} time counters)`);
      return;
    }
    if (c.cycle) {
      pay(this, this.pool, c.cost, { exclude: c.card });
      this.hand.splice(this.hand.indexOf(c.card), 1); this.gy.push(c.card);
      this.log(`cycle ${c.card.p.name}`);
      this.event('youDiscard', c.card.p, { card: c.card, what: `cycled ${c.card.p.name}` });
      if (!c.card.p.alt.landcycling) this.draw(1);       // landcycling finds a land instead (its 'cycle' effect)
      this.fire(c.card.p.effects.filter(e => e.when === 'cycle'), { src: c.card, via: c.card.p.name });
      this.use(c.card.p.name);
      return;
    }
    this.cast(c);
  }

  use(name) { if (this.rec.used[name] === undefined) this.rec.used[name] = this.turn; }
  // a card going to the graveyard ends up in its owner's graveyard
  toGraveyard(card) { if (!card.token) { if (card.owner) this.toOwner(card, 'gy'); else this.gy.push(card); } }
  // an opponent's card goes back to its owner's zone (gy, exile, lib); a real player's card (table) is theirs again there
  // a commander back to its owner's command zone (one cast by another player goes back to its owner's)
  toCommandZone(card) { if (card.owner) this.toOwner(card, 'commandZone'); else this.commandZone.push(card); }
  toOwner(card, zone = 'gy', top = false) {
    const o = card.owner;
    if (o?.seat) delete card.owner;
    if (card.exileAfter) { delete card.exileAfter; if (zone === 'gy') zone = 'exile'; }     // ("would be put into a graveyard, exile it instead")
    if (top) o[zone].unshift(card); else o[zone].push(card);
  }
  markNotOwned() {
    this.rec.notOwned[this.turn] = (this.rec.notOwned[this.turn] ?? 0) + 1;
    if (this.rec.firstNotOwned === null) this.rec.firstNotOwned = this.turn;
  }

  cast({ card, from, cost, x = 0, flashback, how, viaStatic, payLife, kicked = false, freeVia = null, way = null }) {
    freeVia?.usedThisTurn?.add('freeSpells');       // ("once during each of your turns, you may cast ...")
    if (this.table ? this.table.active === this : true) (this.table ?? this).lastSpells = ((this.table ?? this).lastSpells ?? 0) + 1;
    const p = card.p;
    this.rec.mvCastAt[this.turn] = (this.rec.mvCastAt[this.turn] ?? 0) + p.mv;
    // the spell leaves the hand before it is paid for (rule 601.2a): a trigger during the payment can't discard it
    const fromHand = from === 'hand' && this.hand.includes(card);
    if (fromHand) this.hand.splice(this.hand.indexOf(card), 1);
    let colorsSpent = 0;
    const extra = this.extraPayment(p);
    if (extra.length) {
      const all = [...this.pool, ...extra];
      pay(this, all, cost, { x, forCommander: from === 'command', allowTreasure: true });
      colorsSpent = this.lastColorsSpent;
      const used = extra.filter(u => !all.includes(u));
      if (used.length) this.log(`paid with ${used.map(u => u.kind === 'delve' ? `delve ${u.card.p.name}` : `${u.kind} ${u.src.p.name}`).join(', ')}`);
      this.pool = all.filter(u => !extra.includes(u));
    } else { pay(this, this.pool, cost, { x, forCommander: from === 'command', allowTreasure: true, exclude: card, forCard: p }); colorsSpent = this.lastColorsSpent; }
    if (from === 'hand') { /* left the hand above */ }
    else if (from === 'command') { this.commandZone.splice(this.commandZone.indexOf(card), 1); this.commanderCasts.set(card.p.name, (this.commanderCasts.get(card.p.name) ?? 0) + 1); if (this.rec.commanderTurn === null) this.rec.commanderTurn = this.turn; }
    else if (from === 'graveyard') { if (viaStatic) this.useGraveyardPermission(card, false); this.gy.splice(this.gy.indexOf(card), 1); if (!flashback && !viaStatic && !way) this.castFromGraveyard = null; }
    else if (from === 'libraryTop') { this.lib.shift(); if (payLife) this.lifePaid = (this.lifePaid ?? 0) + payLife; }
    else if (from === 'cascade') { /* already out of the library */ }
    else if (from === 'suspend' || from === 'madness') { /* already out of exile */ }
    else if (from === 'linked') this.exile.splice(this.exile.indexOf(card), 1);
    else if (from === 'exile') this.impulse = this.impulse.filter(i => i.card !== card);
    else if (from === 'borrowed') {
      const bw = this.borrowed.find(b => b.card === card);
      card.owner ??= bw?.owner;     // (a real player's card keeps its owner here)
      // (the mana only for spells we don't own pays what the cost was lowered by: Game.castable)
      if (bw && !bw.free && bw.freeTurn !== this.turn && this.notOwnedManaTurn === this.turn && this.notOwnedMana > 0)
        this.notOwnedMana = Math.max(0, this.notOwnedMana - Math.max(0, costMv(p.cost) - costMv(cost)));
      this.borrowed = this.borrowed.filter(b => b.card !== card);
      this.markNotOwned();
      if (costMv(cost) === 0 && costMv(p.cost) > 0 && this.rec.firstFreeCast === null) this.rec.firstFreeCast = this.turn;
    }
    // cast from the graveyard with terms: its other costs, and what happens to it afterwards (src/engine/graveyard.js)
    if (way) { way.use?.(); if (way.tap) { way.tap.tapped = true; this.log(`tap ${way.tap.p.name} for ${p.name}`); } payExtra(this, card, way.extra); }
    if (flashback || way?.after === 'exile') card.exileInstead = true;
    this.use(p.name);
    if (this.pilot.isKey(p)) this.markKey(from === 'hand' ? 'cast' : from === 'command' ? 'commander' : `cast from ${from}`, p.name);
    if (from === 'borrowed') this.trigger('castNotOwned');
    this.log(`cast ${p.name}${from === 'hand' ? '' : ` from ${from === 'command' ? 'the command zone' : from === 'borrowed' ? `${card.owner.name}'s cards${costMv(cost) === 0 && costMv(p.cost) > 0 ? ' for free' : ''}` : from}`}${how === 'miracle' ? ' (miracle)' : ''}${x ? ` X=${x}` : ''}${kicked ? ' (kicked)' : ''}`);
    const sac = p.effects.find(e => e.do === 'sacrifice' && e.asCost);
    const sacrificed = sac ? this.sacrificeChosen(sac.what) : null;     // ("the sacrificed creature's power": ctx.sacrificed)
    this.spellsThisTurn = (this.spellsThisTurn ?? 0) + 1;
    (this.castThisTurn ??= []).push(p);          // ("if you've cast an instant or sorcery spell this turn")
    this.noteCast(p, from);
    if (isCreature(p)) this.creatureSpellsThisTurn = (this.creatureSpellsThisTurn ?? 0) + 1;
    this.event('youCast', p, { card, nth: this.spellsThisTurn, creatureNth: isCreature(p) ? this.creatureSpellsThisTurn : null, from, what: `cast ${p.name}` });
    if (this.table) { this.table.notify(this, 'opponentFirstSpell', card); this.table.notify(this, 'opponentCast', card); }
    if (p.keywords.includes('cascade')) this.cascade(p.mv, { below: true, via: p.name });
    const storm = p.keywords.includes('storm') ? this.spellsThisTurn - 1 : 0;
    const ctx = { src: card, via: how === 'miracle' ? `${p.name} (miracle)` : p.name, x, fromGraveyard: from === 'graveyard', kicked, fromHand: from === 'hand', colorsSpent, spell: p, ...(sacrificed && sacrificed !== true ? { sacrificed } : {}) };
    this.fire(p.effects.filter(e => e.when === 'cast'), ctx);
    // at a table the spell goes on the stack (src/engine/stack.js): the players may respond (counter it, protect what it
    // targets) before it resolves; a removal chooses its targets now
    const resolve = plan => this.resolveSpell(card, { from, x, ctx, storm, flashback, plan, way });
    if (this.table) {
      const plan = !isPermanentType(p) && p.interact ? planInteract(this, p, 'resolve', null, { x, src: card, sacrificed: ctx.sacrificed }) : null;
      castOnStack(this.table, this, card, plan, () => resolve(plan));
      return;
    }
    resolve(null);
  }

  // a spell resolves: a permanent enters, an instant or sorcery does what it does (plan: its removal at a table)
  resolveSpell(card, { from, x, ctx, storm, flashback, plan, way = null }) {
    const p = card.p;
    if (p.exilesItself) card.exileInstead = true;
    this.copyResponse(card);
    if (isPermanentType(p)) {
      delete card.exileInstead;        // (only the spell: the permanent it becomes may die into the graveyard)
      const entered = this.enter(card, { how: from === 'graveyard' ? 'cast from graveyard' : from === 'command' ? 'commander' : 'cast', x, kicked: ctx.kicked, fromHand: ctx.fromHand, colorsSpent: ctx.colorsSpent });
      if (entered && way?.name === 'escape') entered.escaped = true;
      if (entered && way?.thenExile) entered.thenExile = way.thenExile;
      if (entered && way?.counters) this.addCounters(entered, way.counters.kind, way.counters.n);
    } else {
      // (an effect that counts what the removal moved, "draw a card for each creature destroyed this way", after it)
      const late = e => (e.n?.count === 'moved' || e.n?.of === 'last' || e.perCount?.count === 'moved') && !p.effects.some(f => f.when === 'resolve' && f !== e && ['discard', 'move'].includes(f.do));
      const rctx = { ...ctx, moved: [] };
      let rs = p.effects.filter(e => e.when === 'resolve');
      // (a modal spell split in two: its modes chosen once, over all of them)
      if (rs.some(late) && rs.some(e => e.mode !== undefined)) {
        const ms = this.pilot.bestModes(this, rs, rctx);
        rs = rs.filter(e => e.mode === undefined || ms.includes(e.mode)).map(e => (e.mode === undefined ? e : { ...e, mode: undefined }));
      }
      runEffects(this, rs.filter(e => !late(e)), rctx);
      if (plan?.length) applyPlan(this, plan, p.name, rctx.moved);   // removal and board wipes, at a table
      runEffects(this, rs.filter(late), rctx);
      if (!this.table) runEffects(this, faceEffects(p), ctx);         // "any target" alone: an opponent
      for (let i = 0; i < storm; i++) { this.log(`storm copy of ${p.name}`); runEffects(this, [...p.effects.filter(e => e.when === 'resolve'), ...(this.table ? [] : faceEffects(p))], ctx); }
      if (p.roles.includes('ramp') && p.effects.some(e => ['treasure', 'fetchBasic'].includes(e.do))) this.markRamp();
      if (card.token) { /* a copy of a card ceases to exist (rule 707.10a) */ }
      else if (card.owner) this.toOwner(card, 'gy');
      else if (from === 'hand' && p.keywords.includes('rebound')) { this.suspended.push({ card, n: 1, rebound: true }); this.log(`rebound: ${p.name} is cast again next upkeep`); }
      else (flashback ? this.exile : this.gy).push(card);
      delete card.exileInstead;
    }
  }

  // "copy target instant or sorcery spell": before our spell resolves, a copier in hand (an instant, or a flash creature
  // with that enters trigger) or an activated ability on the battlefield copies it, when the copy is worth something and
  // the mana is there. One copier per spell, and copiers aren't copied.
  copyResponse(card) {
    const p = card.p;
    if (this.respondingTo || p.effects.some(e => e.do === 'copyTarget')) return;
    const fits = e => e.do === 'copyTarget' && (!e.on || e.on.some(t => p.types.includes(t))) && (e.maxMv === undefined || p.mv <= e.maxMv);
    if (!this.hand.some(c => c.p.effects.some(fits)) && !this.battlefield.some(x => abilities(x.p).some(ab => ab.effects.some(fits)))) return;
    if (!(this.pilot.castValue(this, card) > 0)) return;
    this.respondingTo = card;
    try {
      for (const c of this.hand) {
        const instant = c.p.types.includes('Instant') || c.p.keywords.includes('flash');
        if (!instant || !c.p.effects.some(e => fits(e) && ['resolve', 'enters'].includes(e.when))) continue;
        if (!pay(this, this.pool, c.p.cost, { dry: true, allowTreasure: false, exclude: c })) continue;
        this.cast({ card: c, from: 'hand', cost: c.p.cost });
        return;
      }
      for (const x of this.battlefield) for (const ab of abilities(x.p)) {
        if (ab.fromHand || ab.fromGraveyard || !ab.effects.some(fits) || !this.canActivate(x, ab)) continue;
        const cost = this.abilityCost(x, ab.cost, ab);
        if (!pay(this, this.pool, cost, { dry: true, allowTreasure: false })) continue;
        this.activate({ ability: ab, perm: x, cost });
        return;
      }
    } finally { this.respondingTo = null; }
  }

  payFromGraveyard(card, ab) {
    card.gyAbility = this.turnKey;
    if (ab.tapOther) for (const y of this.tapOtherChoice(card, ab.tapOther).slice(0, ab.tapOther.n)) { y.tapped = true; this.pool = this.pool.filter(u => u.src !== y); }
    if (ab.lifeCost) { this.life -= ab.lifeCost; this.lifePaid = (this.lifePaid ?? 0) + ab.lifeCost; }
    // (lands to hand: tapped ones first, their mana is used)
    for (let i = 0; i < (ab.returnLands ?? 0); i++) {
      const l = this.lands().sort((a, b) => (this.pool.some(u => u.src === a) ? 1 : 0) - (this.pool.some(u => u.src === b) ? 1 : 0) || (isBasicLand(b.p) ? 1 : 0) - (isBasicLand(a.p) ? 1 : 0))[0];
      if (l) { this.pool = this.pool.filter(u => u.src !== l); this.leave(l, 'hand'); }
    }
  }
  activate({ ability: ab, perm: x, cost, zoneCard, zone, target = null }) {
    if (givenTap(ab)) for (const y of this.tapOtherChoice(x, ab.tapOther).slice(0, ab.tapOther.n)) { y.tapped = true; this.pool = this.pool.filter(u => u.src !== y); }
    const treasures = this.treasures;
    pay(this, this.pool, cost ?? {}, { allowTreasure: true, exclude: zoneCard });
    const treasuresPaid = treasures - this.treasures;       // ("for each mana from Treasures spent to activate this ability")
    let sacrificed = null;            // ("the sacrificed creature's power": ctx.sacrificed)
    if (zoneCard) {                     // from hand (the card is discarded) or graveyard (the card is exiled)
      const from = zone === 'hand' ? this.hand : this.gy;
      // (an ability that returns the card itself: it stays in the graveyard until the ability resolves)
      if (ab.stays) this.payFromGraveyard(zoneCard, ab);
      else {
        from.splice(from.indexOf(zoneCard), 1);
        (zone === 'hand' && !ab.exileSelf ? this.gy : this.exile).push(zoneCard);
      }
      if (zone === 'hand' && !ab.exileSelf) this.event('youDiscard', zoneCard.p, { card: zoneCard, what: `discarded ${zoneCard.p.name}` });
      if (ab.discardCost) this.discardChosen(ab.discardCost);
      if (ab.sacrificeOther) for (let i = 0; i < (ab.sacrificeCount ?? 1); i++) sacrificed = this.sacrificeChosen(ab.sacrificeOther);
      if (ab.exileGraveyard) this.exileFromGraveyard(ab.exileGraveyard, zoneCard);
      this.use(zoneCard.p.name);
      this.log(`activate ${zoneCard.p.name} from ${zone}: ${ab.effects.map(e => e.do).join(' + ')}`);
      this.resolveAbility(ab.effects, { src: zoneCard, via: zoneCard.p.name, ...(sacrificed?.p ? { sacrificed } : {}) }, `${zoneCard.p.name} ability`);
      return;
    }
    if (ab.tap) {
      x.tapped = true;
      this.pool = this.pool.filter(u => u.src !== x);    // a land or rock: its mana is used for the ability instead
    }
    x.usedThisTurn.add(ab.key);
    if (ab.discardCost) this.discardChosen(ab.discardCost);
    if (ab.sacrificeOther) for (let i = 0; i < (ab.sacrificeCount ?? 1); i++) sacrificed = this.sacrificeChosen(ab.sacrificeOther);
    x.usedCount = { ...x.usedCount, [ab.key]: (x.usedCount?.[ab.key] ?? 0) + 1 };
    if (ab.requiresPrepared) x.prepared = false;
    if (ab.removeCounter && x.counters) x.counters[ab.removeCounter.kind] -= ab.removeCounter.n;
    if (ab.putCounter) x.counters = { ...x.counters, [ab.putCounter.kind]: (x.counters?.[ab.putCounter.kind] ?? 0) + ab.putCounter.n };
    if (ab.tapOther && !givenTap(ab)) for (const y of this.tapOtherChoice(x, ab.tapOther).slice(0, ab.tapOther.n)) { y.tapped = true; this.pool = this.pool.filter(u => u.src !== y); }
    if (ab.exileGraveyard) this.exileFromGraveyard(ab.exileGraveyard);
    if (ab.sacrifice) this.leave(x, 'graveyard', 'sacrifice');
    if (ab.returnSelf) this.leave(x, 'hand');
    if (ab.exileSelf) this.leave(x, 'exile');
    this.use(x.p.name);
    this.log(`activate ${x.p.name}: ${ab.effects.map(e => e.do).join(' + ')}`);
    this.resolveAbility(ab.effects, { src: x, via: x.p.name, treasuresPaid, ...(target ? { target } : {}), ...(sacrificed?.p ? { sacrificed } : {}) }, `${x.p.name} ability`);
  }
}

// what can be sacrificed for "sacrifice a <what>": by type; "a token", "an artifact token" only tokens, "a nontoken creature" no token
const fitsSacrifice = (what, x) => {
  if (/^tokens?$/.test(what)) return !!x.token;
  if (/^(?:artifact|creature) tokens?$/.test(what) && !x.token) return false;
  if (/^nontoken /.test(what) && x.token) return false;
  const non = what.match(/^non-([a-z]+) /)?.[1];
  if (non && x.p.subtypes.some(t => t.toLowerCase() === non)) return false;
  return x.p.types.some(t => what.includes(t.toLowerCase())) || (/ or token$/.test(what) && !!x.token);
};

// an ability another permanent has from this one (tapOther: attached, or a land of ours)
const givenTap = ab => !!ab.tapOther && (!!ab.tapOther.attached || ab.tapOther.filter?.type === 'land');

// activated abilities: consecutive 'activated' effects with the same costs form one ability
export function abilities(p) {
  if (p._abilities) return p._abilities;
  const out = [];
  for (const e of p.effects.filter(e => e.when === 'activated')) {
    const key = JSON.stringify([e.abilityMode, e.cost, e.tap, e.sacrifice, e.discardCost, e.sacrificeOther, e.sacrificeCount, e.requiresPrepared, e.oncePerTurn, e.unknownCost, e.unknownCondition, e.fromHand, e.fromGraveyard, e.removeCounter, e.exileSelf, e.returnSelf, e.putCounter, e.tapOther, e.exileGraveyard, e.condition, ...(e.stays ? [e.returnLands, e.lifeCost] : [])]);
    const last = out[out.length - 1];
    if (last && last.key === key) last.effects.push(e);
    else out.push({ key, cost: e.cost ?? null, tap: !!e.tap, sacrifice: !!e.sacrifice, discardCost: e.discardCost ?? 0, sacrificeOther: e.sacrificeOther ?? null,
      sacrificeCount: e.sacrificeCount ?? 1, requiresPrepared: !!e.requiresPrepared, oncePerTurn: !!e.oncePerTurn,
      fromHand: !!e.fromHand, fromGraveyard: !!e.fromGraveyard, removeCounter: e.removeCounter ?? null,
      condition: e.condition ?? null, exileSelf: !!e.exileSelf, returnSelf: !!e.returnSelf, putCounter: e.putCounter ?? null, tapOther: e.tapOther ?? null, exileGraveyard: e.exileGraveyard ?? null,
      unknownCost: !!e.unknownCost, unknownCondition: !!e.unknownCondition, ...(e.stays ? { stays: true, returnLands: e.returnLands, lifeCost: e.lifeCost } : {}), effects: [e] });
  }
  Object.defineProperty(p, '_abilities', { value: out, enumerable: false });
  return out;
}
