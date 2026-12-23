// Carries out profile effects ({ when, do, ... }, see docs/card-profiles.md) in a game.
// Choices (what to discard, which creature to reanimate, ...) are made by the pilot (g.pilot).
import { unitsOf, landProduces, pay, buildPool } from './mana.js';
import { costMv } from '../profile/cost.js';
import { matchesFilter, isBasicLand, BASIC_NAMES } from '../profile/filter.js';
import { countOf } from '../profile/amounts.js';
import { matchesEvent } from '../profile/events.js';
import { triggerOnStack } from './stack.js';
import { copyProfile, copyCounters } from './copy.js';
import { anyTarget, applyPlan } from './interact.js';
import { freeCastHandlers, freeOption, freeWorth } from './freecast.js';

const PERMANENT_TYPES = ['Artifact', 'Battle', 'Creature', 'Enchantment', 'Land', 'Planeswalker'];
const num = n => (typeof n === 'number' ? n : 0);
// counters an effect puts on what it affected: a number or a count ("for each creature your opponents control")
const counterAmount = (g, c, ctx) => (c.n && typeof c.n === 'object' ? countOf(g, c.n, ctx) : num(c.n));
export const isReanimation = e => e.do === 'reanimate' || e.do === 'reanimateCopy';

// our own turn: at a table the active player; alone, every moment but the opponents' interaction after our turn
const ourTurn = g => (g.table ? g.table.active === g : !g.theirTurn);

// ctx: { src (permanent or card), via (name for the records), x, fromGraveyard }
export function conditionMet(g, cond, ctx = {}) {
  if (!cond) return true;
  if (cond.graveyardAtLeast && g.gy.length < cond.graveyardAtLeast) return false;
  if (cond.creaturesInGraveyardAtLeast && g.gy.filter(c => c.p.types.includes('Creature')).length < cond.creaturesInGraveyardAtLeast) return false;
  if (cond.castFromGraveyard && !ctx.fromGraveyard) return false;
  if (cond.notEscaped && ctx.src?.escaped) return false;      // ("sacrifice it unless it escaped": Game.resolveSpell)
  if (cond.kicked && !(ctx.kicked ?? ctx.src?.kicked)) return false;     // kicker: the spell or the permanent it became
  if (cond.notKicked && (ctx.kicked ?? ctx.src?.kicked)) return false;
  if (cond.unknown) return false;
  if (cond.countAtLeast && countOf(g, cond.countAtLeast.spec, ctx) < cond.countAtLeast.n) return false;
  if (cond.countMore && !(countOf(g, cond.countMore[0], ctx) > countOf(g, cond.countMore[1], ctx))) return false;
  if (cond.cardTypesInGraveyard && new Set(g.gy.flatMap(c => c.p.types)).size < cond.cardTypesInGraveyard) return false;
  if (cond.blessing && !g.cityBlessing()) return false;
  if (cond.lifeAtLeast && (g.life ?? 40) < cond.lifeAtLeast) return false;
  // "if that player has two or fewer cards in hand": the opponent whose event it is (Game.opponentEvent)
  if (cond.thatHandAtMost !== undefined && !(ctx.opp && ctx.opp.hand.length <= cond.thatHandAtMost)) return false;
  if (cond.thatHandAtLeast !== undefined && !(ctx.opp && ctx.opp.hand.length >= cond.thatHandAtLeast)) return false;
  if (cond.basicLandsAtLeast && g.lands().filter(x => isBasicLand(x.p)).length < cond.basicLandsAtLeast) return false;
  if (cond.anyLifeAtMost && !((g.life ?? 40) <= cond.anyLifeAtMost || (g.oppLife ?? []).some(l => l > 0 && l <= cond.anyLifeAtMost))) return false;
  if (cond.attackersAtLeast && (g.attackersNow ?? 0) < cond.attackersAtLeast) return false;
  if (cond.attackedThisTurn && g.attackedTurn !== g.turn) return false;
  if (cond.oppLostLife && g.oppLostLifeTurn !== g.turn) return false;
  if (cond.oppDamagedAtLeast && !(g.dealt?.key === g.turnKey && Math.max(0, ...g.dealt.by) >= cond.oppDamagedAtLeast)) return false;
  if (cond.freeCast !== undefined && !!ctx.freeCasts !== cond.freeCast) return false;      // ("if you don't cast it this way")
  if (cond.creatureDied && !(g.diedThisTurn > 0)) return false;
  if (cond.permanentLeft && !(g.leftThisTurn > 0)) return false;
  if (cond.castFromHand && !ctx.fromHand) return false;
  if (cond.libraryAtMost !== undefined && g.lib.length > (typeof cond.libraryAtMost === 'number' ? cond.libraryAtMost : countOf(g, cond.libraryAtMost, ctx))) return false;
  if (cond.monarch && !g.monarch) return false;
  // the monarch (rule 724, Game.monarchWho): "if an opponent is the monarch", "if there is no monarch", "if that player is
  // the monarch" (the opponent of the event), "if you were the monarch as the turn began"
  if (cond.opponentMonarch && typeof g.monarchWho() !== 'number') return false;
  if (cond.noMonarch && g.monarchWho() !== null) return false;
  if (cond.thatMonarch && (ctx.oppIndex ?? (ctx.opp ? g.opps.indexOf(ctx.opp) : -1)) !== g.monarchWho()) return false;
  if (cond.wasMonarch && !g.wasMonarch) return false;
  if (cond.initiative && !g.initiative) return false;
  if (cond.dungeonCompleted && !g.dungeonsDone?.length) return false;
  if (cond.turnAtMost && g.turn > cond.turnAtMost) return false;
  if (cond.controlsNotOwnedAtLeast && g.battlefield.filter(x => x.card?.owner).length < cond.controlsNotOwnedAtLeast) return false;
  // "if that player controls more creatures than you" (the opponent whose event it is), "if an opponent controls more ..."
  const controls = (o, type) => (type === 'Land' && typeof o.lands === 'number' ? o.lands : o.battlefield.filter(y => y.p.types.includes(type)).length);
  if (cond.thatControlsMore && !(ctx.opp && controls(ctx.opp, cond.thatControlsMore) > g.battlefield.filter(y => y.p.types.includes(cond.thatControlsMore)).length)) return false;
  if (cond.opponentControlsMore && !(g.opps ?? []).some(o => controls(o, cond.opponentControlsMore) > g.battlefield.filter(y => y.p.types.includes(cond.opponentControlsMore)).length)) return false;
  if (cond.rolled && !((ctx.roll ?? ctx.amount) >= cond.rolled[0] && (ctx.roll ?? ctx.amount) <= cond.rolled[1])) return false;      // the die rolled
  // without simulated opponents: they play a land each turn
  if (cond.opponentMoreLands && Math.max(...(g.opps.length ? g.opps.map(o => o.lands) : [g.turn])) <= g.lands().length) return false;                // a condition the profiler couldn't read ("if ..., instead ..."): the base effect happens
  // "... on equipped creature if it's red": the color of the permanent this Equipment or Aura is attached to
  if (cond.attachedColor && !(ctx.src?.equippedTo?.p && matchesFilter({ colors: [cond.attachedColor] }, ctx.src.equippedTo.p))) return false;
  // (of 'subject': the permanent the trigger is about, "whenever enchanted creature attacks, ... if it has three or more")
  // ("when ~ dies, if it had a counter on it": it is the subject)
  const counted = cond.counters?.of === 'subject' ? ctx.subject ?? ctx.src : ctx.src;
  if (cond.counters && (cond.counters.kind === 'any' ? Object.values(counted?.counters ?? {}).reduce((s, k) => s + k, 0)
    : counted?.counters?.[cond.counters.kind] ?? 0) < cond.counters.n) return false;
  // "if that spell's mana value is 5 or greater": the card or permanent the trigger is about
  if (cond.subjectIs && !(ctx.subject?.p && matchesEvent(cond.subjectIs, ctx.subject.p, { x: ctx.subject }))) return false;
  if (cond.noCounters && (counted?.counters?.[cond.noCounters] ?? 0) > 0) return false;      // "if ~ has no charge counters on it"
  // "during your turn": at a table the active player; alone, every moment but the opponents' interaction after our turn
  if (cond.yourTurn && (g.table ? g.table.active !== g : g.theirTurn)) return false;
  // "during combat": while a combat at the table has attackers (Table.combat); alone there are no other players' spells to stop
  if (cond.duringCombat && !g.table?.combat) return false;
  if (cond.selfUntapped && ctx.src?.tapped) return false;
  if (cond.drawsThisTurnAtLeast && (g.drawsThisTurn ?? 0) < cond.drawsThisTurnAtLeast) return false;
  if (cond.spellsThisTurnAtLeast && (g.spellsThisTurn ?? 0) - (cond.noncreature ? g.creatureSpellsThisTurn ?? 0 : 0) < cond.spellsThisTurnAtLeast) return false;
  if (cond.xAtLeast && (ctx.x ?? 0) < cond.xAtLeast) return false;
  if (cond.countAtMost && countOf(g, cond.countAtMost.spec, ctx) > cond.countAtMost.n) return false;
  if (cond.commanderOnBattlefield && !g.battlefield.some(x => x.p.commander)) return false;
  if (cond.selfTapped && !ctx.src?.tapped) return false;
  if (cond.handAtMost !== undefined && g.hand.length > cond.handAtMost) return false;
  if (cond.handAtLeast !== undefined && g.hand.length < cond.handAtLeast) return false;
  if (cond.lifeAtMost && (g.life ?? 40) > cond.lifeAtMost) return false;
  if (cond.lifeGainedAtLeast && (g.lifeGainedThisTurn ?? 0) < cond.lifeGainedAtLeast) return false;
  if (cond.tokenThisTurn && !((g.tokensMade ?? 0) > (g.tokensAtTurnStart ?? 0))) return false;
  // descend: a permanent card that is in the graveyard now and wasn't at the start of the turn (one that came and went
  // again this turn is missed: never taken as met)
  if (cond.descended && !g.gy.some(c => !g.gyAtTurnStart?.has(c) && PERMANENT_TYPES.some(k => c.p.types.includes(k)))) return false;
  // the turn before: the spells counted as day and night count them (Game.dayNightTurn)
  if (cond.lastTurnSpellsAtMost !== undefined && ((g.table ?? g).prevTurnSpells ?? 0) > cond.lastTurnSpellsAtMost) return false;
  if (cond.lastTurnSpellsAtLeast !== undefined && ((g.table ?? g).prevTurnSpells ?? 0) < cond.lastTurnSpellsAtLeast) return false;
  if (cond.mainPhase && !(g.inMain && !g.instantSpeed && (g.table ? g.table.active === g : !g.theirTurn))) return false;
  if (cond.beforeAttackers && !(g.inMain && !g.combatDone && (g.table ? g.table.active === g : !g.theirTurn))) return false;
  if (cond.attackedWithAtLeast && !(g.attackedTurn === g.turn && (g.attackersNow ?? 0) >= cond.attackedWithAtLeast)) return false;
  if (cond.upkeep && !g.inUpkeep) return false;
  if (cond.opponentLandsAtLeast && Math.max(...(g.opps?.length ? g.opps.map(o => o.lands) : [g.turn ?? 0])) < cond.opponentLandsAtLeast) return false;
  if (cond.enteredUntapped &&ctx.src?.enteredTapped !== false) return false;
  // its own state (ctx.src: the permanent with the ability)
  if (cond.selfMonstrous && !ctx.src?.monstrous) return false;
  if (cond.selfModified && !(Object.values(ctx.src?.counters ?? {}).some(k => k > 0) || g.battlefield.some(y => y.equippedTo && y.equippedTo === ctx.src))) return false;
  if (cond.selfEnteredThisTurn && !(ctx.src?.arrived === g.turn && ourTurn(g))) return false;
  if (cond.selfAttackedThisTurn && !(g.attackedTurn === g.turn && ourTurn(g) && g.attackingSet?.has(ctx.src))) return false;
  if (cond.selfAttacking && !(g.attackedTurn === g.turn && ourTurn(g) && g.attackingSet?.has(ctx.src) && !g.combatDone)) return false;
  // permanents that entered under our control this turn and are still here (one that left again is missed)
  if (cond.enteredThisTurn && !(ourTurn(g) && g.battlefield.filter(y => y.arrived === g.turn && matchesEvent(cond.enteredThisTurn.on, y.p, { x: y, src: ctx.src })).length >= cond.enteredThisTurn.n)) return false;
  if (cond.castThisTurn && !(ourTurn(g) && (g.castThisTurn ?? []).filter(p => matchesEvent(cond.castThisTurn.on, p)).length >= cond.castThisTurn.n)) return false;
  if (cond.attackPowerAtLeast && !(g.attackedTurn === g.turn && ourTurn(g) && [...(g.attackingSet ?? [])].reduce((s, y) => s + Math.max(0, g.powerOf ? g.powerOf(y) : 0), 0) >= cond.attackPowerAtLeast)) return false;
  if (cond.resolvedNth && ctx.resolvedNth !== cond.resolvedNth) return false;
  if (cond.resolvedAtMost && !(ctx.resolvedNth <= cond.resolvedAtMost)) return false;
  if (cond.not && conditionMet(g, cond.not, ctx)) return false;      // "unless ..."
  // our own events this turn, of a kind: "you discarded a card this turn", "you've sacrificed an artifact this turn"
  if (cond.eventThisTurn && !(ourTurn(g) && (g.turnEvents ?? []).filter(v => v.when === cond.eventThisTurn.when && matchesEvent(cond.eventThisTurn.on, v.p, { x: v.x })).length >= cond.eventThisTurn.n)) return false;
  // life compared with the opponents' (alone: their life as our damage left it)
  if (cond.lifeVsOpponent) {
    const theirs = g.table ? g.table.others(g).filter(o => o.life > 0).map(o => o.life) : (g.oppLife ?? []).filter(l => l > 0);
    const mine = g.life ?? 40;
    if (!(cond.lifeVsOpponent === 'more' ? theirs.some(l => mine > l) : theirs.some(l => l > mine))) return false;
  }
  if (cond.oppLifeAtMost && !(g.table ? g.table.others(g).some(o => o.life > 0 && o.life <= cond.oppLifeAtMost) : (g.oppLife ?? []).some(l => l > 0 && l <= cond.oppLifeAtMost))) return false;
  if (cond.controlsAtLeast) {
    const { n, type } = cond.controlsAtLeast;
    const count = g.battlefield.filter(x => x.p.types.includes(type) || (x.land?.landTypes ?? []).includes(type)).length;
    if (count < n) return false;
  }
  return true;
}

// "... instead": an effect marked replacesPrevious replaces the effect before it when its condition is met
export function withoutReplaced(g, effects, ctx = {}) {
  return effects.filter((e, i) => !(effects[i + 1]?.replacesPrevious && conditionMet(g, effects[i + 1].condition, ctx)));
}

export function runEffects(g, effects, ctx = {}) {
  // "if this is the second time this ability has resolved this turn": count this ability's resolutions this turn (per
  // permanent; the ability is known by its first effect)
  if (effects.some(e => e.condition?.resolvedNth || e.condition?.resolvedAtMost)) {
    const key = effects[0];
    const seen = (g.resolvedCounts ??= new WeakMap()).get(key) ?? new Map();
    g.resolvedCounts.set(key, seen);
    const now = g.table ? `${g.table.round}:${g.table.games.indexOf(g.table.active)}` : `${g.turn}:${!!g.theirTurn}`;     // (whose turn it is)
    const was = seen.get(ctx.src ?? null);
    const nth = was && was.now === now ? was.n + 1 : 1;
    seen.set(ctx.src ?? null, { now, n: nth });
    ctx = { ...ctx, resolvedNth: nth };
  }
  // what this resolution moves (discarded, destroyed, exiled, ...): "draw a card for each creature destroyed this way",
  // "then draw that many cards" (countOf 'moved')
  if (!ctx.moved) ctx = { ...ctx, moved: [] };
  effects = withoutReplaced(g, effects, ctx);
  // a permanent's mode chosen as it entered ("as ~ enters, choose ..."): only that mode's effects
  if (effects.some(e => e.entryMode !== undefined)) effects = effects.filter(e => e.entryMode === undefined || e.entryMode === (ctx.src?.chosenMode ?? 0));
  // "choose one" / "choose two": only the best modes' effects (plus the effects that aren't part of a mode)
  if (effects.some(e => e.mode !== undefined)) {
    const ms = g.pilot.bestModes(g, effects, ctx);
    effects = effects.filter(e => e.mode === undefined || ms.includes(e.mode));
  }
  if (effects.some(targetsOpponent)) g.crime?.();
  // (an optional payment is judged by everything it pays for: the effect it is on and the ones that follow it, ifPaid)
  const run = (e, i) => {
    if (e.payCost) { const after = effects.slice(i + 1), end = after.findIndex(f => !f.ifPaid); ctx.paysFor = end < 0 ? after : after.slice(0, end); }
    // ("create ... if <condition>. Otherwise, ...": decided once, before either branch)
    if (e.branch === 'if') ctx = { ...ctx, branchMet: ctx.branchMet ?? conditionMet(g, e.condition, ctx) };
    if (e.branch && ctx.branchMet !== undefined) { if (ctx.branchMet === (e.branch === 'if')) runEffect(g, { ...e, condition: undefined }, ctx); return; }
    runEffect(g, e, ctx);
  };
  // (one effect at a time; token groups of one sentence, "create a Food token and a Treasure token", at the same time: e.together)
  for (let i = 0; i < effects.length;) {
    let end = i + 1;
    while (effects[end]?.together) end++;
    const group = () => { for (; i < end; i++) run(effects[i], i); };
    if (g.batchTokens) g.batchTokens(group); else group();
  }
  // "remove those counters": after the effects that needed them
  for (const e of effects) if (e.condition?.counters?.consume && ctx.src?.counters) ctx.src.counters[e.condition.counters.kind] = 0;
}

// a spell or ability that targets an opponent, something they control or a card in their graveyard commits a crime:
// the effects of ours that need such a target (removal at a table: Game.crime from its plan, interact.js)
export const targetsOpponent = e => (e.do === 'opponentCards' && e.who === 'target') || (e.do === 'drain' && e.who === 'one') || (e.do === 'gainControl' && !e.all)
  || e.do === 'goad' || (['mill', 'discard', 'draw', 'move'].includes(e.do) && e.who === 'target');

// counters as an optional payment (c: { kind, n, among: 'permanents' | 'creatures' }, without among from the source itself):
// taken when they are there and the effect is worth more than them. +1/+1 counters are worth their stats, and never the
// last toughness of a creature; other counters only wait to be spent
function payCounters(g, { kind, n, among }, value, ctx) {
  const has = x => x.counters?.[kind] ?? 0;
  const spare = x => (kind === '+1/+1' && x.p.types.includes('Creature') ? Math.min(has(x), g.toughnessOf(x) - 1) : has(x));
  const from = (among ? g.battlefield.filter(x => among === 'permanents' || x.p.types.includes('Creature')) : [ctx.src]).filter(x => x && g.battlefield.includes(x) && spare(x) > 0);
  if (from.reduce((s, x) => s + spare(x), 0) < n || value <= (kind === '+1/+1' ? n : 0)) return false;
  let left = n;
  for (const x of from.sort((a, b) => has(b) - has(a))) { const k = Math.min(left, spare(x)); x.counters = { ...x.counters, [kind]: has(x) - k }; left -= k; }
  g.log(`${n} ${kind} counter${n === 1 ? '' : 's'} removed (${ctx.via ?? ''})`);
  return true;
}

export function runEffect(g, e, ctx = {}) {
  g.budget?.(e.do);
  if ((e.delay === 'endStep' || e.delay === 'upkeep') && !ctx.delayedRun) { (g.delayed ??= []).push({ e, ctx }); return; }
  if (e.ifPaid && !g.lastPaid) return;
  // "you may pay {2}. If you do, ...": paid from the pool when it can be and the effect is worth it
  // ("you may remove three quest counters from ~. If you do, ...": the payment is counters)
  const worth = () => g.pilot.effectValue(g, { ...e, payCost: undefined }, ctx) + (ctx.paysFor ?? []).reduce((s, f) => s + g.pilot.effectValue(g, { ...f, ifPaid: undefined }, ctx), 0);
  if (e.payCost?.counters) {
    g.lastPaid = conditionMet(g, e.condition, ctx) && payCounters(g, e.payCost.counters, worth(), ctx);
    if (!g.lastPaid) return;
  } else if (e.payCost) {
    // (worth its mana, or worth anything when the mana left after paying still casts every nonland card in hand the
    // mana left now casts: the payment takes mana nothing else would use, as extort's {W/B} after a spell)
    const c = costMv(e.payCost), v = worth();
    const left = (g.pool ?? []).filter(u => !u.only && u.kind !== 'hand' && u.kind !== 'treasure').length;
    const mvs = [...g.hand.filter(h => !h.p.types.includes('Land')).map(h => h.p.mv ?? 0), ...(g.commandZone ?? []).map(h => (h.p.mv ?? 0) + (g.commanderTax?.(h) ?? 0))];
    const spare = v > 0 && !mvs.some(m => m <= left && m > left - c);
    g.lastPaid = pay(g, g.pool, e.payCost, { dry: true, allowTreasure: v >= 5 * c }) && (v >= 5 * c || spare);
    if (!g.lastPaid) return;
    pay(g, g.pool, e.payCost, { allowTreasure: v >= 5 * c });
    g.log(`pay for ${e.do} (${ctx.via ?? ''})`);
  }
  // an effect with an "otherwise" outcome (to hand instead of the battlefield when a condition fails) handles its own condition
  if (!(e.otherwise && e.condition?.graveyardAtLeast) && !conditionMet(g, e.condition, ctx)) return;
  // a variable amount ("for each creature you control"): counted now
  // (of: 'target', the power of the creature that gets the counters: counted with it, putCounters)
  if (e.n && typeof e.n === 'object' && e.n.of !== 'target') e = { ...e, n: countOf(g, e.n, ctx) };
  if (e.n === 'X' && ['gainLife', 'loseLife', 'treasure', 'investigate'].includes(e.do)) e = { ...e, n: ctx.x ?? 0 };     // X as paid
  if (e.perCount) e = { ...e, amount: countOf(g, e.perCount, ctx), perCount: undefined };
  const h = HANDLERS[e.do];
  if (!h) return;
  // counters: "... onto the battlefield. Put a +1/+1 counter on it": what this effect put onto the battlefield gets them
  // "... then attach ~ to it": the Equipment or Aura goes on the creature this effect put onto the battlefield (e.attach)
  const before = (e.counters && e.do !== 'pump') || e.attach ? new Set(g.battlefield) : null;
  h(g, e, ctx);
  if (before && e.counters) for (const y of g.battlefield.filter(y => !before.has(y))) g.addCounters(y, e.counters.kind, counterAmount(g, e.counters, ctx));
  if (before && e.attach) {
    const entered = g.battlefield.filter(y => !before.has(y) && isCreatureP(y.p))[0];
    if (entered) HANDLERS.attach(g, { do: 'attach', what: e.attach, to: 'subject', ...(e.attach === 'chosen' ? { equipment: { yours: true, subtypes: ['equipment'] } } : {}) }, { ...ctx, subject: entered });
  }
}

// the permanents a putCounters effect may put counters on (attacking, entered this turn: as they are now)
export const counterCandidates = (g, e, ctx) => g.battlefield.filter(y => (e.which ? matchesEvent(e.which, y.p, { x: y, src: ctx.src, chosenType: g.pilot?.chosenType }) : matchesFilter(e.filter, y.p))
  && (!e.attacking || (g.attackedTurn === g.turn && ourTurn(g) && !!g.attackingSet?.has(y))) && (!e.entered || y.arrived === g.turn));
// the targets of "double the number of ... counters on (up to N) target ...": the ones with the most counters
export const doublingTargets = (g, e, ctx = {}) => {
  const total = y => Object.entries(y.counters ?? {}).reduce((s, [k, n]) => s + ((e.kind ? k === e.kind : !/^-/.test(k)) ? Math.max(0, n) : 0), 0);
  return g.battlefield.filter(y => matchesEvent(e.which ?? {}, y.p, { x: y, src: ctx.src }) && total(y) > 0).sort((a, b) => total(b) - total(a)).slice(0, e.count ?? 1);
};
// the token part of a "counters or tokens" choice (fabricate, endure) as a createToken effect
export const tokensInstead = (e, n) => ({ do: 'createToken', n: e.tokens ?? n, token: e.size ? { ...e.token, power: String(n), toughness: String(n) } : e.token });
const isCreatureP = p => p.types.includes('Creature');
const isAttacher = p => (p.subtypes.includes('Equipment') || p.subtypes.includes('Aura')) && !isCreatureP(p);
// attach (rule 701.3, src/profile/read/attach.js): which Equipment or Aura of ours goes on which creature of ours, and what
// that is worth to the pilot (Pilot.equipValue); null when there is nothing to attach or nothing to attach it to
export function attachChoice(g, e, ctx = {}) {
  const things = e.what === 'self' ? [ctx.src] : e.what === 'subject' ? [ctx.subject]
    : g.battlefield.filter(y => matchesEvent(e.equipment ?? {}, y.p, { x: y, src: ctx.src }));
  const xs = things.filter(y => y && g.battlefield.includes(y) && isAttacher(y.p));
  const onto = e.to === 'self' ? [ctx.src] : e.to === 'subject' ? [ctx.subject]
    : g.creatures().filter(c => matchesEvent(e.which ?? {}, c.p, { x: c, src: ctx.src }));
  const cs = onto.filter(c => c && g.battlefield.includes(c) && isCreatureP(c.p) && g.creatures().includes(c));
  let best = null;
  for (const x of xs) for (const c of cs) {
    if (x.equippedTo === c || g.protectedFrom(c, x)) continue;
    const v = g.pilot.equipValue(g, x, c);
    if (!best || v > best.v) best = { x, c, v };
  }
  return best;
}

// one permanent of another player (c, c.owner set) comes under our control with the effect's duration (gainControl)
function takeControl(g, e, ctx, c) {
  if (c.owner.seat) c.owner.takeFromBattlefield(c);           // a real player's permanent (table)
  else c.owner.battlefield.splice(c.owner.battlefield.indexOf(c), 1);
  g.rec.stolen++;
  const held = e.while && ctx.src && g.battlefield.includes(ctx.src) ? ctx.src : null;
  g.log(`gain control of ${c.p.name} (${c.owner.name})${e.until === 'eot' ? ' until end of turn' : e.until === 'nextTurn' ? ' until the end of our next turn' : held ? ` while ${held.p.name} ${e.while === 'tapped' ? 'stays tapped' : 'stays'}` : ''}`);
  const x = g.enter(c, { how: 'control', via: ctx.via, haste: !!e.haste, temporary: e.sticks === false });
  if (!x) return;
  if (e.untap) x.tapped = false;
  if (e.until === 'eot') x.giveBack = c.owner;
  if (e.until === 'nextTurn') { x.giveBack = c.owner; x.giveBackTurn = g.turn + 1; }
  if (held) { x.giveBack = c.owner; x.giveBackTurn = Infinity; x.heldBy = held; x.heldTapped = e.while === 'tapped'; }
}

const DIE = { name: 'die', types: [], subtypes: [], keywords: [], effects: [] };
// the token of a createToken effect, with its size counted now (e.size: 'X' or a count)
export function sizedToken(g, e, ctx = {}) {
  if (!e.size) return e.token;
  const k = String(Math.max(0, e.size === 'X' ? num(ctx.x) : countOf(g, e.size, ctx)));
  return { ...e.token, power: k, toughness: k };
}

const HANDLERS = {
  // attach an Equipment or Aura of ours to a creature of ours (attachChoice); "up to one" or a chosen Equipment only when
  // the pilot gains by it (the same rule as an equip)
  attach: (g, e, ctx) => {
    // "attach any number of / all Equipment you control to ...": every one that gains (all of them: n 'all' without upTo),
    // onto the creature that gains the most from them together
    if (e.n === 'all') {
      const cs = (e.to === 'self' ? [ctx.src] : g.creatures().filter(c => matchesEvent(e.which ?? {}, c.p, { x: c, src: ctx.src }))).filter(c => c && g.creatures().includes(c));
      const xs = g.battlefield.filter(y => matchesEvent(e.equipment ?? {}, y.p, { x: y, src: ctx.src }) && isAttacher(y.p));
      const gain = c => xs.reduce((s, x) => s + Math.max(0, x.equippedTo === c ? 0 : g.pilot.equipValue(g, x, c)), 0);
      const c = cs.sort((a, b) => gain(b) - gain(a))[0];
      if (c) for (const x of xs) if (x.equippedTo !== c && !g.protectedFrom(c, x) && (!e.upTo || g.pilot.equipValue(g, x, c) > 0 || !x.equippedTo)) g.attach(x, c);
      return;
    }
    const best = attachChoice(g, e, ctx);
    if (!best || ((e.upTo || e.what === 'chosen') && best.v <= 0 && best.x.equippedTo)) return;
    g.attach(best.x, best.c);
  },
  // zone moves: aliases of move (below)
  draw: (g, e, ctx) => move(g, { ...e, from: 'library', to: 'hand', chooser: 'draw' }, ctx),
  discard: (g, e, ctx) => move(g, { ...e, from: 'hand', to: 'graveyard', chooser: 'worst', ...(e.symmetric ? { who: 'each' } : {}) }, ctx),
  // hand and graveyard back into the library (also the opponents' with "each player")
  shuffleHandGraveyard: (g, e) => {
    g.lib.push(...g.hand.splice(0), ...g.gy.splice(0));
    g.rnd.shuffle(g.lib);
    g.log('hand and graveyard shuffled into the library');
    if (e.symmetric) for (const o of g.opps) { o.lib.push(...o.hand.splice(0), ...o.gy.splice(0)); g.rnd.shuffle(o.lib); }
  },
  // the best of the top N cards on top (for the next draw)
  reorder: (g, e) => {
    const top = g.lib.splice(0, num(e.n) || 1);
    const best = g.pilot.bestCard(g, top);
    g.lib.unshift(...(best ? [best, ...top.filter(c => c !== best)] : top));
    g.reorderedTurn = g.turn;
    g.log(`reorder top ${top.length}: ${best?.p.name ?? '—'} on top`);
  },
  // the permanent the trigger is about ("sacrifice that permanent": the one an Equipment became unattached from)
  sacrificeSubject: (g, e, ctx) => { const x = ctx.subject; if (x?.p && g.battlefield.includes(x)) { g.log(`sacrifice ${x.p.name}`); g.leave(x, 'graveyard'); } },
  sacrificeSelf: (g, e, ctx) => { if (ctx.src && g.battlefield.includes(ctx.src)) { g.log(`sacrifice ${ctx.src.p.name}`); g.leave(ctx.src, 'graveyard'); } },
  // tokens: real permanents with their own profile (src/profile/tokens.js)
  createToken: (g, e, ctx) => {
    // ("each player creates ...": the other players at the table too, each with the same amount)
    if (e.who === 'each') for (const o of g.table?.others(g).filter(o => g.table.alive(o)) ?? []) o.batchTokens(() => HANDLERS.createToken(o, { ...e, who: undefined, n: e.n === 'X' ? ctx.x ?? 0 : e.n }, { ...ctx, src: null }));
    // a size counted as the token is made ("an X/X ..., where X is ..."); a token that replaces it (rule 614.1a)
    const token = g.tokenReplaced(sizedToken(g, e, ctx));
    const creature = token.types.includes('Creature');
    const n = (e.n === 'X' ? (ctx.x ?? 0) : e.n === 'variable' ? 1 : num(e.n)) * g.tokenFactor(creature);
    for (let i = 0; i < n && g.tokenRoom(); i++) {
      const tx = g.enter({ p: token, id: g.nextId++, token: true }, { how: 'token', tapped: !!e.tapped, via: ctx.via, temporary: e.sticks === false, haste: !!e.haste, ...(e.attach === 'self' && i === 0 ? { bearer: ctx.src } : {}) });
      // "tapped and attacking": joins the attack while attackers are being declared (g.joining, combat); otherwise only tapped
      if (e.attacking && g.joining && tx && g.battlefield.includes(tx)) g.joining.push({ x: tx, src: ctx.src, defender: ctx.defender ?? null });
    }
    g.extraTokens([...token.types.map(t => t.toLowerCase()), ...token.subtypes.map(t => t.toLowerCase())], n);
  },
  createTokenCopy: (g, e, ctx) => {
    // "for each creature token you control, create a token that's a copy of that creature": one copy of each, the group as
    // it was before the first copy (608.2: the "for each" set is fixed as the effect starts)
    if (e.of === 'each') {
      const games = g.table?.games ?? [g];
      const pool = e.whose === 'opponent' ? games.filter(o => o !== g).flatMap(o => o.battlefield) : g.battlefield;
      const group = pool.filter(y => (!e.filter.token || y.token) && matchesFilter({ ...e.filter, token: undefined }, y.p, { x: y, chosenType: g.pilot.chosenType }));
      // (another player's creatures: the player with the most worth copying)
      const list = e.whose === 'opponent' ? games.filter(o => o !== g).map(o => group.filter(y => o.battlefield.includes(y)))
        .sort((a, b) => b.reduce((s, y) => s + g.pilot.permanentValue(g, y.p), 0) - a.reduce((s, y) => s + g.pilot.permanentValue(g, y.p), 0))[0] ?? [] : group;
      for (const y of list) HANDLERS.createTokenCopy(g, { ...e, of: 'subject' }, { ...ctx, subject: y });
      return;
    }
    // (the permanent this equipment or aura is attached to; a target: the best one the wording allows, any player's)
    // (of 'card': the card itself, exiled from the graveyard to make the token - embalm, eternalize, encore)
    const from = ['self', 'card'].includes(e.of) ? ctx.src : e.of === 'subject' ? ctx.subject : e.of === 'attached' ? ctx.src?.equippedTo ?? ctx.src?.attachedTo
      : g.pilot.bestCopy(g, (e.of === 'best' ? g.copyCandidates(e) : g.battlefield).filter(y => (e.of !== 'bestToken' || y.token) && matchesFilter(e.filter, y.p)), e);
    if (!from?.p || (!['subject', 'card'].includes(e.of) && !(g.table?.games ?? [g]).some(o => o.battlefield.includes(from)))) return;
    // "you may exile it. If you do, create a token that's a copy of that creature": its card goes from the graveyard to exile
    if (e.exileSubject) {
      const o = (g.table?.games ?? [g]).find(o => o.gy.includes(from.card));
      if (!o) return;
      o.gy.splice(o.gy.indexOf(from.card), 1); o.exile.push(from.card);
      g.log(`exile ${from.card.p.name} from a graveyard`);
    }
    // (rule 707: the copiable values with the effect's exceptions; "create two tokens that are copies", "X tokens")
    const n = (e.n === 'X' ? (ctx.x ?? 0) : e.n === undefined ? 1 : (num(e.n) || 1)) * g.tokenFactor();
    const src = ctx.src?.baseP ?? ctx.src?.p;
    for (let i = 0; i < n && g.tokenRoom(); i++) {
      const p = g.tokenReplaced(copyProfile(from, e.mods, { source: src, ability: e }));
      g.enter({ p, id: g.nextId++, token: true }, { how: 'token', via: ctx.via, tapped: !!e.tapped, temporary: e.sticks === false || !!e.mods?.temporary, haste: !!e.haste, counters: copyCounters(p, e.mods, ctx.x ?? 0) });
    }
  },
  // "roll a d20": ctx.roll, for the effects after it; several dice: their sum ("equal to the result"), each die its own event
  rollDie: (g, e, ctx) => {
    const dice = Array.from({ length: (e.dice ?? 1) + (e.perTreasure ? ctx.treasuresPaid ?? 0 : 0) }, () => 1 + Math.floor(g.rnd() * e.sides));
    ctx.roll = dice.reduce((a, b) => a + b, 0);
    g.log(`roll ${dice.length > 1 ? dice.length : 'a'} d${e.sides}: ${dice.join(', ')}`);
    for (const r of dice) g.event('youRoll', DIE, { amount: r, what: `rolled a ${r}` });
    g.event('youRollDice', DIE, { amount: Math.max(...dice), what: 'rolled dice' });
  },
  selfToLibraryTop: (g, e, ctx) => { if (ctx.src && g.battlefield.includes(ctx.src)) g.leave(ctx.src, 'libraryTop'); },
  // to 'subject': on the permanent that triggered the ability ("whenever a creature you control enters, put a +1/+1 counter on it")
  // (an amount the reader couldn't count: one counter, like a variable draw)
  // "remove an ice counter from ~", "remove all flood counters from it" (a state trigger may see the last one go: Game.stateBased)
  removeCounter: (g, e, ctx) => {
    const x = ctx.src;
    // (fading: "remove a fade counter from it. If you can't, sacrifice it")
    if (!x?.counters?.[e.kind]) { if (e.orSacrifice && x && g.battlefield.includes(x)) { g.log(`${x.p.name}: no ${e.kind} counter to remove, sacrificed`); g.leave(x, 'graveyard', 'sacrifice'); } return; }
    x.counters = { ...x.counters, [e.kind]: e.n === 'all' ? 0 : Math.max(0, x.counters[e.kind] - num(e.n)) };
    g.log(`${x.p.name}: ${e.n === 'all' ? 'all' : num(e.n)} ${e.kind} counter${e.n === 1 ? '' : 's'} removed (${x.counters[e.kind]} left)`);
  },
  // time counters on suspended cards and permanents (rule 702.62; src/profile/read/counters.js): removing them from our own
  // suspended card brings its cast closer (Game.tickSuspended), putting them on an opponent's holds theirs back
  timeCounters: (g, e, ctx) => {
    const n = e.n === 'X' ? ctx.x ?? 0 : typeof e.n === 'object' ? countOf(g, e.n, ctx) : num(e.n);
    if (!(n > 0)) return;
    const players = g.table ? g.table.games.filter(o => g.table.alive(o)) : [g];
    const takeOff = (o, x, k) => { x.counters = { ...x.counters, time: Math.max(0, x.counters.time - k) }; o.log(`${x.p.name}: ${k} time counter${k > 1 ? 's' : ''} removed (${x.counters.time} left)`); };
    if (e.scope === 'each') {
      for (const o of players) {
        for (const s of o.suspended.filter(s => !s.rebound)) { if (e.op === 'remove') o.tickSuspended(s, n); else s.n += n; }
        for (const x of o.battlefield.filter(x => x.counters?.time > 0)) { if (e.op === 'remove') takeOff(o, x, n); else o.addCounters(x, 'time', n); }
      }
      return;
    }
    if (e.op === 'remove') {
      const s = bestSuspended(g, n);
      if (s) { g.tickSuspended(s, n); return; }
      const x = e.scope === 'one' && g.battlefield.find(x => x.counters?.time > 0 && timeWanted(g, x) < 0);
      if (x) takeOff(g, x, Math.min(n, x.counters.time));
      return;
    }
    // put: on an opponent's suspended card, else on our own permanent that loses one each turn (it stays longer)
    const theirs = e.scope === 'one' && players.filter(o => o !== g).flatMap(o => o.suspended.filter(s => !s.rebound))[0];
    if (theirs) { theirs.n += n; return; }
    const own = e.scope === 'own' ? g.suspended.find(s => !s.rebound) : g.battlefield.find(x => x.counters?.time > 0 && timeWanted(g, x) > 0);
    if (own?.card && !own.p) own.n += n;
    else if (own) g.addCounters(own, 'time', n);
  },
  // time travel (rule 701.56): one time counter off each of our suspended cards, and on or off each of our permanents with
  // time counters, whichever helps it (timeWanted)
  timeTravel: (g, e) => {
    for (let i = 0; i < (num(e.n) || 1); i++) {
      for (const s of g.suspended.filter(s => !s.rebound)) g.tickSuspended(s, 1);
      for (const x of g.battlefield.filter(x => x.counters?.time > 0)) {
        const w = timeWanted(g, x);
        if (w < 0) { x.counters = { ...x.counters, time: x.counters.time - 1 }; g.log(`time travel: a time counter off ${x.p.name}`); }
        else if (w > 0) g.addCounters(x, 'time', 1);
      }
    }
  },
  addCounter: (g, e, ctx) => g.addCounters(e.to === 'subject' ? ctx.subject : e.to === 'attached' ? ctx.src?.equippedTo : ctx.src, e.kind, typeof e.n === 'number' ? e.n : e.n === 'X' ? (ctx.x ?? 0) : e.n && typeof e.n === 'object' ? countOf(g, e.n, ctx) : 1),
  entersWithCounters: () => {},           // handled when the permanent enters (Game.enter)
  putCounters: (g, e, ctx) => {
    const n = e.n === 'X' ? (ctx.x ?? 0) : typeof e.n === 'object' ? countOf(g, e.n, ctx) : num(e.n);
    const cands = counterCandidates(g, e, ctx);
    // several targets ("each of up to two target creatures"): the best ones, each at most once (a count: "up to X")
    const most = e.count === 'X' ? (ctx.x ?? 0) : typeof e.count === 'object' ? countOf(g, e.count, ctx) : e.count ?? (e.distribute ? n : 1);
    const picked = [];
    if (e.target === 'each') picked.push(...cands);
    // bolster: the best creature among those with the least toughness
    else if (e.target === 'least') {
      const least = Math.min(...cands.map(y => g.toughnessOf(y)));
      const y = g.pilot.bestCounterTarget(g, cands.filter(y => g.toughnessOf(y) === least), e.kind);
      if (y) picked.push(y);
    } else for (let i = 0; i < most; i++) { const y = g.pilot.bestCounterTarget(g, cands.filter(c => !picked.includes(c)), e.kind); if (!y) break; picked.push(y); }
    // "distribute N counters among ...": the pilot divides them, at least one on each (a map: permanent → counters)
    const share = e.distribute ? g.pilot.divideCounters(g, picked, n) : null;
    // (an amount that looks at the creature itself, "where X is that creature's power": fixed for all of them first)
    const own = e.n?.of === 'target' ? new Map(picked.map(y => [y, countOf(g, e.n, { ...ctx, target: y })])) : null;
    for (const y of share ? [...share.keys()] : picked) {
      g.addCounters(y, e.kind, share?.get(y) ?? own?.get(y) ?? n);
      if (ctx.spell && e.target !== 'each' && y.p.types.includes('Creature')) g.event('youTargets', y.p, { x: y, spell: ctx.spell, what: `${ctx.spell.name} targets ${y.p.name}` });
      if (!g.battlefield.includes(y)) continue;
      // "It gains trample until end of turn. Untap it.": the same creatures, this turn
      if (e.gains) HANDLERS.pump(g, { do: 'pump', power: 0, keywords: e.gains }, { ...ctx, target: y });
      if (e.untap) y.tapped = false;
      if (e.haste) y.sick = false;
    }
  },
  // one more of each kind of counter on each of our permanents that has counters
  proliferate: g => { for (const y of [...g.battlefield]) for (const [k, n] of Object.entries(y.counters ?? {})) if (n > 0 && !/^-/.test(k)) g.addCounters(y, k, 1); },
  putBack: (g, e, ctx) => move(g, { ...e, from: 'hand', to: 'libraryTop', chooser: 'worst' }, ctx),
  // (costs are paid before the spell resolves; what was sacrificed: ctx.sacrificed, "that creature's power")
  sacrifice: (g, e, ctx) => {
    if (e.asCost) return;
    if (e.edict && g.table) return;          // ("each player sacrifices": at a table the edict takes ours, src/engine/interact.js)
    const x = g.sacrificeChosen(e.what, e.another ? ctx.src : null, { nontoken: e.nontoken });
    ctx.sacrificed = x && x !== true ? x : null;          // (nothing to sacrifice: "that creature's power" is 0)
    if (ctx.sacrificed) ctx.moved?.push(x);
  },
  mill: (g, e, ctx) => move(g, { ...e, from: 'library', to: 'graveyard', chooser: 'top' }, ctx),
  surveil: (g, e) => num(e.n) && g.pilot.surveil(g, num(e.n), 'graveyard'),
  scry: (g, e) => num(e.n) && g.pilot.surveil(g, num(e.n), 'bottom'),
  tutor: (g, e, ctx) => move(g, { ...e, from: 'library', chooser: 'tutor', what: e.filter }, ctx),
  fetchBasic: (g, e, ctx) => move(g, { ...e, from: 'library', to: 'battlefield', chooser: 'basic', e }, ctx),
  addMana: (g, e, ctx) => {
    const amount = e.special === 'opponentsTappedLands' ? g.opponentsTappedLands()
      : e.perCounter ? (ctx.src?.counters?.[e.perCounter] ?? 0) : num(e.amount);
    g.pool.push(...unitsOf(e.produces, amount, 'ritual', null));
  },
  treasure: (g, e, ctx) => {
    g.addTreasures(e.n === 'variable' ? 0 : num(e.n), !!e.tapped);
    if (e.who === 'each') for (const o of g.table?.others(g).filter(o => g.table.alive(o)) ?? []) o.addTreasures(num(e.n), !!e.tapped);
  },
  untapLands: (g, e) => {
    const tapped = g.lands().filter(x => x.tapped).slice(0, num(e.n));
    for (const x of tapped) { x.tapped = false; g.pool.push(...unitsOf(landProduces(g, x), x.land.amount ?? 1, 'land', x)); }
  },
  // "untap ~": the source can tap again (for mana: its mana goes back into the pool)
  // an additional combat phase after this one (game.js: at most one per turn)
  extraCombat: g => { if (g.extraCombat !== 'done') g.extraCombat = true; },
  // "untap all creatures you control" (for another combat)
  // (before the first combat, as a sorcery that gives another combat: the untap is for that next combat)
  // "untap all <permanents> you control during each other player's untap step" (opponentUntap): at a table, the mana
  // they make is open for instants and abilities in that player's turn
  untapYours: (g, e, ctx) => {
    let n = 0;
    for (const x of g.battlefield) if (x.tapped && (e.on?.self ? x === ctx.src : matchesEvent(e.on ?? {}, x.p, { x }))) { x.tapped = false; n++; }
    if (n && g.table && g.table.active !== g) g.openMana = buildPool(g);
    if (n) g.log(`untap ${n} permanent${n > 1 ? 's' : ''} (${ctx.via})`);
  },
  untapCreatures: g => { if (!g.combatCount) g.untapBeforeExtra = true; else for (const x of g.creatures()) x.tapped = false; },
  untapSelf: (g, e, ctx) => {
    const x = ctx.src;
    if (!x?.tapped || !g.battlefield.includes(x)) return;
    x.tapped = false;
    if (x.land) g.pool.push(...unitsOf(landProduces(g, x), x.land.amount ?? 1, 'land', x));
    else if (x.p.mana && !x.p.mana.cost && !x.p.mana.oneShot && !(x.sick && x.p.mana.sick)) g.pool.push(...unitsOf(x.p.mana.produces, x.p.mana.amount ?? 1, 'rock', x));
  },
  reanimate: (g, e, ctx) => reanimate(g, e, ctx, false),
  reanimateCopy: (g, e, ctx) => reanimate(g, e, ctx, true),
  regrow: (g, e, ctx) => move(g, { ...e, from: 'graveyard', to: 'hand', chooser: 'best', regrow: true, what: e.filter }, ctx),
  prepared: (g, e, ctx) => { if (ctx.src) ctx.src.prepared = true; },
  // look at the top cards: each pick (the effect itself, then e.also) takes the best matching ones of those seen to its
  // zone, the rest go to e.rest. take: a number, 'all' (every matching one), 'half' (an opponent split them into piles)
  dig: (g, e, ctx) => {
    const seen = g.lib.splice(0, digLook(g, e, ctx));
    const picked = [];
    for (const pick of [e, ...(e.also ?? [])]) {
      const k = pick.take === 'all' ? seen.length : pick.take === 'half' ? Math.floor(seen.length / 2)
        : pick.take === 'X' ? ctx.x ?? 0 : typeof pick.take === 'object' ? countOf(g, pick.take, ctx) : num(pick.take ?? 1);
      for (let i = 0; i < k; i++) {
        const c = g.pilot.bestCard(g, seen.filter(c => !picked.includes(c) && matchesFilter(pick.filter, c.p, { x: ctx.x, chosenType: g.pilot.chosenType ?? null })));
        if (!c) break;
        picked.push(c);
        if (pick.to === 'impulse') g.impulse.push({ card: c, until: g.turn });
        else place(g, c, pick.to ?? 'hand', pick, ctx);
        if (pick.to === 'battlefield' && c.p.land) g.markRamp();
      }
    }
    if (picked[0]) ctx.last = picked[0];
    const rest = seen.filter(c => !picked.includes(c));
    if (e.rest === 'graveyard') g.gy.push(...rest);
    else if (e.rest === 'hand') g.hand.push(...rest);
    else if (e.rest === 'exile') g.exile.push(...rest);
    else if (e.rest === 'top') g.lib.unshift(...rest);
    else g.lib.push(...rest);
  },
  digLand: (g, e) => {
    const seen = g.lib.splice(0, num(e.look));
    const land = seen.find(c => c.p.land);
    if (land) { seen.splice(seen.indexOf(land), 1); g.enter(land, { tapped: !!e.tapped, how: 'fetch' }); g.markRamp(); }
    g.lib.push(...seen);
  },
  impulse: (g, e) => {
    const until = e.until === 'always' ? Infinity : g.turn + (e.until === 'nextTurn' ? 1 : 0);
    // ("you may cast noncreature spells from among those cards": the others, and lands when it says cast, stay in exile)
    const may = c => (!e.what || matchesEvent(e.what, c.p)) && !(e.castOnly && c.p.land);
    for (const c of g.lib.splice(0, num(e.n) || 1)) if (may(c)) g.impulse.push({ card: c, until, ...(e.free ? { free: true } : {}) }); else g.exile.push(c);
  },
  extraBeginningPhase: g => g.extraBeginningPhase(),
  move: (g, e, ctx) => move(g, e, ctx),
  freeIfCommander: () => {},
  abilityCostReduction: () => {},
  targetTax: () => {},
  // a cost change for this turn ("historic spells you cast this turn cost {2} less", "the next spell you cast this turn
  // costs {1} less": Game.reducedCost; a static one is read from the battlefield). fixed: counted as it resolves.
  costReduction: (g, e, ctx) => {
    if (e.when === 'static' || !e.until) return;
    const now = e.fixed && e.spec ? { ...e, n: (e.n ?? 1) * countOf(g, e.spec, ctx), spec: undefined } : e;
    (g.tempCosts ??= []).push({ e: now, key: g.turnKey, src: ctx.src ?? null });
  },
  // "your opponents can't cast spells this turn", "target player can't cast spells this turn": a ban that lasts (Game.castBanned;
  // "target": the opponent with the most cards in hand). A static one is read from the battlefield.
  cantCast: (g, e) => {
    if (e.when === 'static') return;
    const player = e.who === 'target' ? (g.table?.others(g).filter(o => g.table.alive(o)) ?? []).sort((a, b) => b.hand.length - a.hand.length)[0] ?? null : null;
    if (e.who === 'target' && !player) return;
    ((g.table ?? g).castBans ??= []).push({ e, g, player, key: g.turnKey, turn: g.turn });
  },
  // "all creatures gain haste until end of turn": summoning-sick creatures can attack and tap this turn
  // "{2}{U}: Level 2": the Class gains that level's abilities, and its "when ~ becomes level 2" trigger runs
  levelUp: (g, e, ctx) => {
    const x = ctx.src;
    if (!x || !g.battlefield.includes(x) || (x.level ?? 1) !== e.level - 1) return;
    x.level = e.level;
    x.p = g.levelProfile(x.p, e.level);
    g.log(`${x.p.name} becomes level ${e.level}`);
    runEffects(g, x.p.levelBase.effects.filter(f => f.when === 'levelUp' && f.level === e.level), { src: x, via: x.p.name });
  },
  // "+2/+0 until end of turn": extra power for combat this turn (self, all matching creatures, or the best attacker)
  // (per: "+x/+x, where x is the number of creatures you control", counted as it resolves; team: which of our
  // creatures, team.another: not the source, team.attacking: only this combat's attackers)
  // (a pump on one target: e.another, not the source; e.which, a kind the target must be; per.of 'target': counted on the
  // creature it pumps, "x is its power"; e.count: up to that many targets, the strongest attackers; who 'subject': the
  // permanent that triggered the ability, "whenever another creature you control enters, that creature gets +2/+0")
  pump: (g, e, ctx) => {
    const on = ctx.target ? [ctx.target].filter(x => g.battlefield.includes(x)) : e.who === 'subject' ? [ctx.subject].filter(x => x?.p && g.battlefield.includes(x)) : e.who === 'self' ? [ctx.src].filter(x => x && g.battlefield.includes(x))
      : e.who === 'enchanted' ? [ctx.src?.equippedTo].filter(x => x && g.battlefield.includes(x))
      : e.who === 'all' ? (e.team?.attacking ? g.attackers() : g.creatures()).filter(x => !(e.team?.another && x === ctx.src)
        && (e.team ? matchesEvent({ ...e.team, another: undefined, attacking: undefined }, x.p, { x, chosenType: g.pilot?.chosenType, chosenColor: g.pilot?.chosenColor }) : matchesFilter(e.filter, x.p)))
      : g.attackers().filter(x => matchesFilter(e.filter, x.p) && (!e.which || matchesEvent(e.which, x.p, { x })) && !(e.another && x === ctx.src)).sort((a, b) => g.powerOf(b) - g.powerOf(a)).slice(0, e.count ?? 1);
    for (const x of on) {
      if (ctx.spell && e.who === 'target') g.event('youTargets', x.p, { x, spell: ctx.spell, what: `${ctx.spell.name} targets ${x.p.name}` });
      const k = e.per ? countOf(g, e.per, { ...ctx, target: x }) : 1;
      const n = k * (e.power === 'X' ? num(ctx.x) : num(e.power)), t = k * (e.toughness === 'X' ? num(ctx.x) : num(e.toughness ?? 0));
      const old = g.pumped(x, 'power') || g.pumped(x, 'toughness') || g.pumped(x, 'keywords') ? x.pump : null;
      const kws = (e.keywords ?? []).map(k => k !== 'protection:choice' ? k : `protection:${g.commonOpposingColor()}`);
      x.pump = { turn: g.turn, power: (old?.power ?? 0) + n, toughness: (old?.toughness ?? 0) + t, keywords: [...new Set([...(old?.keywords ?? []), ...kws])] };
      if (e.counters) g.addCounters(x, e.counters.kind, counterAmount(g, e.counters, { ...ctx, target: x }));     // "target creature gets +1/+0 ... Put a +1/+1 counter on it"
    }
  },
  // one: a single creature ("target creature gains haste"): the strongest one that arrived this turn
  // self: only the permanent whose ability it is ("{B}: ~ gains haste")
  // subject: only the permanent that triggered the ability ("whenever a creature enters, it gains haste"); on: a kind of creature
  grantHaste: (g, e, ctx) => {
    const sick = g.creatures().filter(x => x.sick && matchesFilter(e.filter, x.p) && (!e.on || matchesEvent(e.on, x.p)) && (!e.subject || x === ctx.subject) && (!e.self || x === ctx.src));
    for (const x of e.one ? sick.sort((a, b) => g.powerOf(b) - g.powerOf(a)).slice(0, e.count ?? 1) : sick) {
      x.sick = false;
      if (x.p.mana && !x.tapped && !x.p.mana.cost) g.pool.push(...unitsOf(x.p.mana.produces, x.p.mana.amount ?? 1, 'rock', x));
    }
  },
  grantAbility: () => {}, tokenReplace: () => {},      // (read where they matter: Game.grantedTo, Game.tokenReplaced)
  anthem: () => {},
  attackTax: () => {},
  // manifest / cloak (rule 701.40, 701.58): the top card of the library face down, a 2/2 creature with no abilities, name,
  // types or cost (Game.enterFaceDown; it may be turned face up later: Game.turnUpCost); manifest dread: look at two,
  // manifest one, the other to the graveyard
  manifest: (g, e, ctx) => {
    if (e.dread && g.lib.length >= 2) {
      const [a, b] = g.lib.slice(0, 2);
      const keep = a.p.types.includes('Creature') ? a : b;
      g.lib.splice(g.lib.indexOf(keep === a ? b : a), 1);
      g.gy.push(keep === a ? b : a);
      g.lib.splice(g.lib.indexOf(keep), 1); g.lib.unshift(keep);
    }
    const card = g.lib.shift();
    if (!card) return;
    g.enterFaceDown(card, { how: e.cloak ? 'cloak' : 'manifest', via: ctx.via });
  },
  // a permanent becomes a copy of the best permanent (or card) the effect may copy (layer 1, rule 707.4: no leave or
  // enter; counters and other effects on it stay)
  copyOf: (g, e, ctx) => {
    const x = e.who === 'self' ? ctx.src : (ctx.target ?? g.creatures().sort((a, b) => g.powerOf(a) - g.powerOf(b))[0]);
    if (!x || !g.battlefield.includes(x)) return;
    // ("that creature": the permanent the trigger is about)
    const from = e.of === 'subject' ? (ctx.subject?.p && ctx.subject !== x ? ctx.subject : null)
      : g.pilot.bestCopy(g, g.copyCandidates({ filter: { type: 'creature' }, ...e }).filter(y => y !== x && (!e.nonlegendary || !y.p.legendary)), e);
    if (from) g.addLayer(x, { copy: copyProfile(from, e.mods, { source: x.baseP ?? x.p, ability: e }), eot: e.eot });
  },
  // exploit: sacrifice a creature as it enters, when its "when ~ exploits a creature" payoff is worth more than that creature
  exploit: (g, e, ctx) => {
    const x = ctx.src, pay = x?.p.effects.filter(f => f.when === 'exploits') ?? [];
    // ("whenever a creature you control exploits a creature", on any of our permanents: event youExploit)
    const others = x ? g.battlefield.flatMap(y => y.p.effects.filter(f => f.when === 'youExploit' && matchesEvent(f.on, x.p, { x, src: y })).map(f => [y, f])) : [];
    if (!x || !(pay.length || others.length) || !g.canSacrifice('creature')) return;
    if (g.pilot.effectsValue(g, pay, { src: x }) + others.reduce((s, [y, f]) => s + g.pilot.effectValue(g, f, { src: y }), 0) <= g.sacrificeCost('creature', 1, x)) return;
    g.sacrificeChosen('creature');
    if (pay.length) g.fire(pay, { src: x, via: `${x.p.name}, exploit` });
    g.event('youExploit', x.p, { x, what: `${x.p.name} exploits a creature` });
  },
  // evolve: a creature entering with greater power or toughness gives it a +1/+1 counter
  evolve: (g, e, ctx) => { const x = ctx.src, y = ctx.subject?.p ? ctx.subject : null; if (x && y && y !== x && (g.powerOf(y) > g.powerOf(x) || g.toughnessOf(y) > g.toughnessOf(x))) g.addCounters(x, '+1/+1', 1); },
  // mentor: a +1/+1 counter on another attacking creature with lesser power; training: on itself, if another attacker has greater power
  mentor: (g, e, ctx) => { const x = ctx.src; const to = (g.currentAttackers ?? []).filter(y => y !== x && g.powerOf(y) < g.powerOf(x)).sort((a, b) => g.powerOf(b) - g.powerOf(a))[0]; if (to) g.addCounters(to, '+1/+1', 1); },
  training: (g, e, ctx) => { const x = ctx.src; if (x && (g.currentAttackers ?? []).some(y => y !== x && g.powerOf(y) > g.powerOf(x))) g.addCounters(x, '+1/+1', 1); },
  // riot: haste when it can still attack this turn, otherwise a +1/+1 counter
  riot: (g, e, ctx) => { const x = ctx.src; if (!x) return; if (g.inMain && !g.combatDone) { x.sick = false; g.log(`${x.p.name}: riot, haste`); } else g.addCounters(x, '+1/+1', 1); },
  layer: (g, e, ctx) => {
    let x = e.who === 'self' ? ctx.src : ctx.target;
    if (!x && e.who === 'target') {
      // the pilot's pick: one of the other players' biggest creatures (shrinking it), or our best fit (animating a land or token)
      const pool = e.theirs ? (g.table?.others(g) ?? []).flatMap(o => o.creatures()) : g.battlefield.filter(y => matchesFilter(e.filter, y.p) && !y.tapped && (!e.tokenOnly || y.token));
      x = pool.sort((a, b) => (b.ctl ?? g).powerOf(b) - (a.ctl ?? g).powerOf(a))[0];
      if (!e.theirs && e.creature) x = pool.find(y => !y.p.types.includes('Creature') || y.token) ?? x;
    }
    if (!x) return;
    (x.ctl ?? g).addLayer(x, e);
  },
  // persist / undying: back from the graveyard with a counter, if it had none of that kind as it died
  returnWithCounter: (g, e, ctx) => {
    const x = ctx.src;
    if (!x || x.token || (x.counters?.[e.kind] ?? 0) > 0 || !g.gy.includes(x.card)) return;
    g.gy.splice(g.gy.indexOf(x.card), 1);
    const back = g.enter(x.card, { how: 'return', via: `${x.p.name}, ${e.kind === '-1/-1' ? 'persist' : 'undying'}` });
    if (back) g.addCounters(back, e.kind, 1);
  },
  // modular: its +1/+1 counters onto another artifact creature as it dies
  // (e.kind absent: counters of every kind it has; e.n: that many, else all; e.remove: they leave the source, which stays)
  moveCounters: (g, e, ctx) => {
    const kinds = e.kind ? [e.kind] : Object.keys(ctx.src?.counters ?? {}).filter(k => ctx.src.counters[k] > 0);
    const to = g.pilot.bestCounterTarget(g, g.battlefield.filter(y => y !== ctx.src && matchesFilter(e.filter, y.p) && y.p.types.includes('Creature')), kinds[0]);   // (an artifact creature)
    if (!to) return;
    for (const k of kinds) {
      const n = Math.min(ctx.src?.counters?.[k] ?? 0, e.n ?? Infinity);
      if (n <= 0) continue;
      if (e.remove) ctx.src.counters = { ...ctx.src.counters, [k]: ctx.src.counters[k] - n };
      g.addCounters(to, k, n);
    }
  },
  // counters a player has ("you get an experience counter"): they stay for the game
  playerCounter: (g, e) => { g.playerCounters = { ...g.playerCounters, [e.kind]: (g.playerCounters?.[e.kind] ?? 0) + (num(e.n) || 1) }; g.log(`${e.kind} counters: ${g.playerCounters[e.kind]}`); },
  // fabricate N, endure N: N +1/+1 counters on the creature, or tokens (e.tokens of them, N without it; e.size: an N/N
  // token), whichever the pilot values more; a creature that has left can't get counters
  countersOrTokens: (g, e, ctx) => {
    const x = e.to === 'subject' ? ctx.subject : ctx.src, n = num(e.n);
    if (n <= 0) return;
    const make = tokensInstead(e, n);
    if (x && g.battlefield.includes(x) && g.pilot.countersOver(g, x, n, make, ctx)) g.addCounters(x, '+1/+1', n);
    else HANDLERS.createToken(g, make, ctx);
  },
  // "double the number of +1/+1 counters on ~ / on each creature you control": that many more
  doubleCounters: (g, e, ctx) => {
    // (kind absent: every kind it has; 'best': the targets that gain the most)
    const has = y => Object.entries(y?.counters ?? {}).filter(([k, n]) => n > 0 && (e.kind ? k === e.kind : !/^-/.test(k)));
    const ours = e.target === 'self' ? [ctx.src] : e.target === 'best' ? doublingTargets(g, e, ctx) : g.creatures();
    for (const y of ours) for (const [k, n] of has(y)) g.addCounters(y, k, n);
  },
  // amass N: an Army token (0/0) if there is none, then N +1/+1 counters on an Army
  amass: (g, e, ctx) => {
    const n = e.n === 'X' ? num(ctx.x) : num(e.n);
    let army = g.battlefield.find(y => y.p.subtypes.includes('Army'));
    if (!army) {
      const p = { name: 'Army Token', qty: 1, mv: 0, cost: { generic: 0, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] }, types: ['Creature'],
        subtypes: ['Army', ...(e.subtype ? [e.subtype[0].toUpperCase() + e.subtype.slice(1).replace(/s$/, '')] : [])], legendary: false, commander: false,
        keywords: [], power: '0', toughness: '0', roles: ['creature'], effects: [{ when: 'static', do: 'entersWithCounters', kind: '+1/+1', n }], alt: {}, outOfScope: [], modeled: 'full', notes: [], source: 'auto', token: true };
      g.enter({ p, id: g.nextId++, token: true }, { how: 'token', via: ctx.via });
      return;
    }
    g.addCounters(army, '+1/+1', n);
  },
  // explore: reveal the top card; a land goes to the hand, otherwise a +1/+1 counter (the card stays on top)
  explore: (g, e, ctx) => {
    const top = g.lib[0];
    if (top && top.p.types.includes('Land')) { g.lib.shift(); g.hand.push(top); g.log(`explore: ${top.p.name} to hand`); }
    else if (e.who === 'subject' ? ctx.subject : ctx.src) g.addCounters(e.who === 'subject' ? ctx.subject : ctx.src, '+1/+1', 1);
  },
  // adapt N: N +1/+1 counters, if it has none; monstrosity N: N +1/+1 counters, once, and then its "when ~ becomes
  // monstrous" triggers (when: 'monstrous')
  adapt: (g, e, ctx) => { if (ctx.src && !(ctx.src.counters?.['+1/+1'] > 0)) g.addCounters(ctx.src, '+1/+1', num(e.n)); },
  monstrosity: (g, e, ctx) => {
    if (!ctx.src || ctx.src.monstrous) return;
    ctx.src.monstrous = true;
    g.addCounters(ctx.src, '+1/+1', e.n === 'X' ? num(ctx.x) : num(e.n));
    g.fire(ctx.src.p.effects.filter(x => x.when === 'monstrous'), { src: ctx.src, via: ctx.src.p.name });
  },
  preventNext: (g, e, ctx) => {
    if (!ctx.target) return;
    (g.preventShields ??= []).push({ source: ctx.target });
    g.log(`the next damage ${ctx.target.p.name} would deal to ${g.table ? g.name : 'you'} this turn is prevented`);
  },
  // a damage shield until end of turn: on a permanent (x.prevent) or on the player (g.preventYou); "all" is Infinity.
  // "any target" goes to the target the combat trick chose (src/engine/stack.js); without one it does nothing
  preventDamage: (g, e, ctx) => {
    const n = e.n === 'all' ? Infinity : e.n === 'X' ? num(ctx.x) : num(e.n);
    if (!(n > 0)) return;
    if (e.to === 'you') { g.preventYou = (g.preventYou ?? 0) + n; g.log(`the next ${n === Infinity ? 'all' : n} damage to ${g.table ? g.name : 'you'} this turn is prevented`); return; }
    if (e.to === 'creatures') { for (const y of g.battlefield) if (y.p.types.includes('Creature')) y.prevent = (y.prevent ?? 0) + n; g.log('all damage to your creatures this turn is prevented'); return; }
    const x = e.to === 'self' ? ctx.src : ctx.target;
    if (!x?.p) return;
    x.prevent = (x.prevent ?? 0) + n;
    g.log(`the next ${n === Infinity ? 'all' : n} damage to ${x.p.name} this turn is prevented`);
  },
  preventGain: g => { const s = g.preventShields?.at(-1); if (s) s.gain = true; },
  graveyardReplace: () => {},   // a static: Graveyard (src/engine/game.js) and Game.leave
  lifeMod: () => {},            // a static: Game.gainLife
  damageMod: () => {},          // a static: Game.modDamage ("deals double that damage instead")
  dieReplace: () => {},         // a static: Game.leave ("would die, exile it instead")
  // goad: the creatures of the other player with the most power on its board (or one: the strongest one there is)
  goad: (g, e) => {
    if (!g.table) return;
    const others = g.table.others(g).filter(o => g.table.alive(o));
    const power = xs => xs.reduce((s, x) => s + Math.max(0, x.ctl?.powerOf(x) ?? 0), 0);
    const xs = e.who === 'player' ? (others.sort((a, b) => power(b.creatures()) - power(a.creatures()))[0]?.creatures() ?? [])
      : [others.flatMap(o => o.creatures()).sort((a, b) => b.ctl.powerOf(b) - a.ctl.powerOf(a))[0]].filter(Boolean);
    for (const x of xs) x.goaded = g;
    if (xs.length) g.log(`goads ${xs.length === 1 ? xs[0].p.name : `${xs.length} creatures of ${xs[0].ctl.name}`}`);
  },
  // protection until the end of the turn (x.shield: src/engine/interact.js; an activated one is used in response to removal,
  // src/engine/stack.js): scope 'one' the ability's target, 'all' our permanents of a kind, 'enchanted' the creature an Aura
  // or equipment is on. Only at a table: nothing in a goldfish game targets or destroys.
  shield: (g, e, ctx) => {
    if (!g.table) return;
    const grants = Object.fromEntries(e.grants.map(k => [k, true]));
    const on = (e.scope === 'enchanted' ? [ctx.src?.equippedTo] : e.scope === 'all' ? g.battlefield.filter(x => matchesFilter(e.filter, x.p)) : [ctx.target])
      .filter(x => x && g.battlefield.includes(x));
    for (const x of on) x.shield = { ...(x.shield ?? {}), ...grants, until: 'eot' };
    if (on.length) g.log(`${on.length === 1 ? on[0].p.name : `${on.length} permanents`} gain ${e.grants.join(' and ')}`);
  },
  // a regeneration shield on the creature until the end of the turn (combat.js, interact.js use it)
  regenerate: (g, e, ctx) => {
    const x = e.who === 'target' ? ctx.target : ctx.src;
    if (!x || !g.battlefield.includes(x)) return;
    x.regen = (x.regen ?? 0) + 1;
    g.log(`${x.p.name} gets a regeneration shield`);
  },
  // a fog: this turn, combat damage by these creatures is prevented (at a table; the Table clears it at the end of the turn)
  fog: (g, e, ctx) => {
    if (e.you) { g.fogged = true; g.log('combat damage to you is prevented this turn'); return; }
    if (e.who === 'target') { if (ctx.target) { ctx.target.fog = true; g.log(`combat damage by ${ctx.target.p.name} is prevented this turn`); } return; }
    for (const o of g.table?.games ?? [g]) for (const x of o.creatures()) if (!e.on || matchesEvent({ ...e.on, yours: undefined }, x.p, { x })) x.fog = true;
    g.log('combat damage is prevented this turn');
  },          // a static: src/engine/combat.js (the attacking player pays it)
  // (who: 'opponents' each opponent gains, 'opponent' / 'that' one of them - the player of the event, else the one with
  // the least life; Game.oppLife alone, the seat's own life at a table)
  gainLife: (g, e, ctx) => {
    if (!e.who || e.who === 'self' || e.who === 'you') { g.gainLife(num(e.n), ctx.via); return; }
    const n = num(e.n);
    if (!(n > 0)) return;
    const alive = g.oppLife.map((l, i) => i).filter(i => g.oppLife[i] > 0);
    const that = ctx.opp ? g.opps.indexOf(ctx.opp) : ctx.oppIndex ?? -1;
    const hit = e.who === 'opponents' ? alive : that >= 0 ? [that] : alive.length ? [alive.reduce((a, b) => (g.oppLife[b] < g.oppLife[a] ? b : a))] : [];
    for (const i of hit) { if (g.table) g.table.others(g)[i]?.gainLife?.(n, ctx.via); else g.oppLife[i] += n; }
    if (hit.length) g.log(`${hit.length > 1 ? 'each opponent gains' : 'an opponent gains'} ${n} life (${ctx.via ?? ''})`);
  },
  drain: (g, e, ctx) => {
    const n = num(e.n === 'X' ? ctx.x : e.n);
    // a punisher ("loses 3 life unless that player discards a card"): each player hit gives a card from their hand, or else
    // their cheapest matching permanent, when they can; only the others lose the life
    if (e.unless) {
      if (!(n > 0)) return;
      const players = g.table ? g.table.others(g) : g.opps ?? [];
      const alive = g.oppLife.map((l, i) => i).filter(i => g.oppLife[i] > 0);
      const that = e.who === 'that' ? (ctx.opp ? g.opps.indexOf(ctx.opp) : ctx.oppIndex ?? (g.table && ctx.defender ? g.table.others(g).indexOf(ctx.defender) : -1)) : -1;
      const hit = e.who === 'each' ? alive : e.who === 'that' ? alive.filter(i => i === that) : [g.drainTarget()].filter(i => i >= 0);
      const gives = o => {
        if (!o) return false;
        const k = e.unless.discard ?? 0;
        if (k && (o.hand?.length ?? 0) >= k) {
          for (let j = 0; j < k; j++) { const c = o.hand.find(c => c.p.land || c.p.types?.includes('Land')) ?? o.hand.at(-1); o.hand.splice(o.hand.indexOf(c), 1); o.gy.push(c); }
          g.log(`${o.name ?? 'an opponent'} discards ${k} instead of losing life (${ctx.via ?? ''})`);
          return true;
        }
        const f = e.unless.sacrifice;
        const y = f && (o.battlefield ?? []).filter(y => (!f.nonland || !(y.p.land || y.p.types?.includes('Land'))) && (!f.types || f.types.some(t => y.p.types?.map(x => x.toLowerCase()).includes(t)))).sort((a, b) => (a.p.mv ?? 0) - (b.p.mv ?? 0))[0];
        if (!y) return false;
        if (typeof o.leave === 'function') o.leave(y, 'graveyard', 'sacrifice'); else { o.battlefield.splice(o.battlefield.indexOf(y), 1); o.gy.push(y); }
        g.log(`${o.name ?? 'an opponent'} sacrifices ${y.p.name} instead of losing life (${ctx.via ?? ''})`);
        return true;
      };
      for (const i of hit) if (!gives(players[i])) g.drain(n, i, ctx.via, e.damage ? { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0) } : null);
      return;
    }
    // "its controller loses 2 life": the player whose creature it is (the attacking player, at a table)
    if (e.who === 'subject') {
      const i = g.table && ctx.player ? g.table.others(g).indexOf(ctx.player) : -1;
      if (i >= 0 && n > 0) { g.oppLife[i] -= n; g.log(`${ctx.player.name} loses ${n} life (${ctx.via ?? ''})`); }
      return;
    }
    // "that player": the opponent whose action triggered it (an opponent's cast, draw or upkeep: Game.opponentEvent)
    // (the player dealt combat damage: ctx.oppIndex alone, ctx.defender at a table)
    if (e.who === 'that') {
      const i = ctx.opp ? g.opps.indexOf(ctx.opp) : ctx.oppIndex != null ? ctx.oppIndex : g.table && ctx.defender ? g.table.others(g).indexOf(ctx.defender) : -1;
      if (i < 0) return;
      g.drain(n, i, ctx.via, e.damage ? { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0) } : null);
      return;
    }
    // "defending player": the player attacked (ctx.defender, at a table); in a goldfish game the opponent attacked is the
    // one with the least life, as for 'one'
    if (e.who === 'defender' && g.table) {
      const i = ctx.defender ? g.table.others(g).indexOf(ctx.defender) : -1;
      if (i < 0) return;
      g.drain(n, i, ctx.via, e.damage ? { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0) } : null);
      return;
    }
    // "each other opponent": every opponent but the one dealt combat damage (ctx.defender at a table; ctx.oppIndex, the
    // opponent attacked, in a goldfish game)
    if (e.who === 'others') {
      const i = g.table ? (ctx.defender ? g.table.others(g).indexOf(ctx.defender) : -1) : ctx.oppIndex ?? -1;
      if (i < 0) return;
      for (let j = 0; j < g.oppLife.length; j++) if (j !== i) g.drain(n, j, ctx.via, e.damage ? { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0) } : null);
      return;
    }
    // "target player and each creature they control" (setsDefender): the player it hits is the one whose creatures the
    // rest of the ability deals damage to (ctx.defender, the wipe's filter.defending)
    if (e.setsDefender && e.who === 'one') {
      const i = g.drainTarget();
      if (i < 0) return;
      if (g.table) ctx.defender = g.table.others(g)[i];
      g.drain(n, i, ctx.via, e.damage ? { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0) } : null);
      return;
    }
    // "any target" (orCreature): at a table a creature it kills when that is worth more than the damage to a player
    // (src/engine/interact.js anyTarget); alone it goes to a player
    const colors = ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0);
    if (e.orCreature && e.who === 'one' && g.table) {
      const t = anyTarget(g, n, colors);
      if (t?.x) { applyPlan(g, [{ i: { kind: 'damage', scope: 'one', filter: { types: ['creature'] }, n, colors }, b: { o: t.o, x: t.x } }], ctx.via); return; }
    }
    // "... and 3 damage to each of up to two other targets" (other): each player only once in the same ability
    if (e.orCreature && e.who === 'one') {
      const hit = (ctx.playersHit ??= []);
      const i = g.drainTarget(e.other ? hit : []);
      if (i < 0) return;
      hit.push(i);
      g.drain(n, i, ctx.via, e.damage ? { colors } : null);
      return;
    }
    g.drain(n, e.who, ctx.via, e.damage ? { colors: ['W', 'U', 'B', 'R', 'G'].filter(c => ctx.src?.p?.cost?.[c] > 0) } : null);
  },
  loseLife: (g, e) => { g.life -= num(e.n); },
  // a card exiled and linked to the source (imprint from hand, hideaway from the top of the library)
  exileLinked: (g, e, ctx) => {
    const x = ctx.src;
    if (!x || !g.battlefield.includes(x)) return;
    let card = null;
    if (e.from === 'hand' || e.from === 'graveyard') {
      const zone = e.from === 'hand' ? g.hand : g.gy, cands = zone.filter(c => matchesFilter(e.filter, c.p));
      // (a card it will copy or cast for free: the best one; else the one we miss least)
      const uses = e.from === 'graveyard' || x.p.effects.some(f => f.do === 'copyCast');
      card = !cands.length ? null : uses ? cands.sort((a, b) => freeWorth(g, b) + b.p.mv - freeWorth(g, a) - a.p.mv)[0] : g.pilot.worstCards(g, g.hand.length).find(c => cands.includes(c));
      if (card) zone.splice(zone.indexOf(card), 1);
    } else {
      const top = g.lib.splice(0, num(e.look) || 1);
      card = [...top].sort((a, b) => freeWorth(g, b) - freeWorth(g, a)).find(c => freeWorth(g, c) > 0) ?? g.pilot.bestCard(g, top.filter(c => !c.p.land)) ?? top[0] ?? null;
      g.lib.push(...top.filter(c => c !== card));
    }
    if (!card) return;
    g.exile.push(card);
    x.linked = [...(x.linked ?? []), card];
    g.log(`exile ${card.p.name} with ${x.p.name}`);
  },
  // casts without paying the mana cost (src/engine/freecast.js): freeCast, copyCast, playLinked, ...
  ...freeCastHandlers(),
  attachedDies: () => {},
  // "reveal cards from the top of your library until you reveal N <cards>": those go to e.to, the others to e.rest
  digUntil: (g, e, ctx) => {
    const want = num(e.n === 'X' ? ctx.x : e.n) || 1;
    const found = [], others = [];
    // ("with mana value equal to the result": a count, worked out now)
    const filter = { ...e.filter };
    for (const k of ['maxMv', 'minMv']) if (filter[k] && typeof filter[k] === 'object') filter[k] = countOf(g, filter[k], ctx);
    while (g.lib.length && found.length < want) { const c = g.lib.shift(); (matchesFilter(filter, c.p) ? found : others).push(c); }
    g.log(`reveal until: ${found.map(c => c.p.name).join(', ') || 'nothing'} (${others.length} other cards)`);
    for (const c of found) place(g, c, e.to ?? 'hand', e, ctx);
    if (e.rest === 'graveyard') g.gy.push(...others); else if (e.rest === 'hand') g.hand.push(...others); else g.lib.push(...others);
  },
  impulseExile: (g, e, ctx) => move(g, { ...e, from: 'library', to: 'exile', chooser: 'top', n: num(e.n) || 1 }, ctx),
  // blink: the permanent with the best enter-the-battlefield effects leaves and comes back (a new object: untapped, no counters)
  blink: (g, e, ctx) => {
    const etbValue = x => g.pilot.effectsValue(g, x.p.effects.filter(f => f.when === 'etb'));
    const best = g.battlefield.filter(x => !x.token && !x.land && x !== ctx.src && matchesFilter(e.filter, x.p) && !x.p.effects.some(f => f.do === 'blink')).sort((a, b) => etbValue(b) - etbValue(a))[0];
    if (!best || etbValue(best) <= 0) return;
    g.log(`blink ${best.p.name}`);
    const card = exileForReturn(g, best);
    if (card) g.enter(card, { how: 'blink', via: ctx.via });
  },
  // "exile ~, then return it to the battlefield": a new object with its front face up (a transformed card turns back); a token is gone
  returnFront: (g, e, ctx) => {
    const x = ctx.src;
    if (!x || !g.battlefield.includes(x)) return;
    g.log(`${x.p.name}: exiled and returned`);
    if (x.token) { g.leave(x, 'exile'); return; }
    const card = exileForReturn(g, x);
    if (card) g.enter(card, { how: 'blink', via: ctx.via });
  },
  // the Saga's final chapter has resolved: it is sacrificed (not when it left and came back as a new object meanwhile)
  sagaEnds: (g, e, ctx) => { const x = ctx.src; if (x && g.battlefield.includes(x) && x.lore >= e.final) g.leave(x, 'graveyard', 'sacrifice'); },
  transform: (g, e, ctx) => { const x = ctx.src; if (x && g.battlefield.includes(x) && ((x.baseP ?? x.p).back || (x.baseP ?? x.p).frontP)) g.transform(x); },
  // "exile ~, then return it to the battlefield transformed": it comes back as its back face (a new object: its ETB happens)
  returnTransformed: (g, e, ctx) => {
    const x = ctx.src;
    if (!x || !g.battlefield.includes(x) || !(x.baseP ?? x.p).back || x.token) return;
    const front = x.baseP ?? x.p;
    const card = exileForReturn(g, x);
    if (card) g.enter(card, { face: { ...front.back, commander: front.commander, front: front.name, frontP: front }, how: 'return', via: `${front.name}, transformed` });
  },
  extraTurn: (g, e) => { g.extraTurns = (g.extraTurns ?? 0) + num(e.n); g.log('an extra turn after this one'); },
  win: (g, e, ctx) => g.win(ctx.via),
  winOnEmptyDraw: () => {},
  // "if you're the monarch, you may cast a spell from among cards exiled with ~ without paying its mana cost" (this turn)
  freeCastExiled: (g, e, ctx) => {
    const cands = g.borrowed.filter(b => b.src === ctx.src && !b.card.p.land && !b.saved);
    const best = cands.map(b => ({ b, v: g.pilot.castValue(g, b.card) })).sort((a, b) => b.v - a.v)[0];
    if (best && best.v > 0) { best.b.freeTurn = g.turn; g.log(`may cast for free this turn: ${best.b.card.p.name}`); }
  },
  investigate: (g, e) => { const n = (typeof e.n === 'number' ? e.n : 1) * g.tokenFactor(); g.addClues(n); g.extraTokens(['clue', 'artifact'], n); },
  tokenDoubler: () => {}, tokenExtra: () => {}, othersEnterWithCounters: () => {}, playFromTop: () => {}, playFromGraveyard: () => {},
  // a copy of the spell a "whenever you cast" trigger is about: a permanent spell's copy is a token
  copySpell: (g, e, ctx) => {
    const spell = ctx.subject?.p ? ctx.subject : null;
    if (!spell) return;
    const n = e.n === 'spellsBefore' ? Math.max(0, (g.spellsThisTurn ?? 1) - 1) : typeof e.n === 'number' ? e.n : 1;
    for (let i = 0; i < n; i++) {
      g.log(`copy of ${spell.p.name}`);
      // rule 707.10f: a copy of a permanent spell becomes a token as it resolves; a spell copy keeps the choices (X)
      if (spell.p.types.some(t => ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle'].includes(t))) {
        if (g.tokenRoom()) { const p = copyProfile(spell, e.mods); g.enter({ p, id: g.nextId++, token: true }, { how: 'token', via: ctx.via, x: spell.x ?? 0, counters: copyCounters(p, e.mods, spell.x ?? 0) }); }
      } else runEffects(g, spell.p.effects.filter(x => x.when === 'resolve'), { src: spell, via: `copy of ${spell.p.name}`, ...(spell.x !== undefined ? { x: spell.x } : {}) });
    }
  },
  // "copy target instant or sorcery spell": the spell this copier responds to (Game.copyResponse)
  copyTarget: (g, e, ctx) => {
    const spell = g.respondingTo;
    if (!spell) return;
    for (let i = 0; i < (e.n ?? 1); i++) HANDLERS.copySpell(g, {}, { ...ctx, subject: spell });
  },
  discover: (g, e, ctx) => g.cascade(e.n === 'X' ? (ctx.x ?? 0) : num(e.n), { via: 'discover', toHandAllowed: true }), counterModifier: () => {}, landTypesAdd: () => {}, grantMana: () => {}, anyColorSpend: () => {}, landExtraMana: () => {}, etbDoubler: () => {}, drawDoubler: () => {}, manaMultiplier: () => {}, enterDiscard: () => {},
  // static "you may play an additional land" is counted in Game.playLand; an activated one puts a land from hand onto the battlefield
  extraLand: (g, e) => {
    if (e.when === 'static') return;
    if (e.thisTurn) { g.extraDrops += e.n ?? 1; return; }        // "you may play an additional land this turn"
    const choice = g.pilot.chooseLand(g, g.hand.filter(c => c.p.land).map(card => ({ card, land: card.p.land })));
    if (!choice) return;
    g.hand.splice(g.hand.indexOf(choice.card), 1);
    g.log(`put ${choice.card.p.name} onto the battlefield`);
    g.enter(choice.card, { tapped: g.entersTapped(choice.land, choice.card), how: 'land' });
  },
  // "you may cast ... from your graveyard this turn", "target card in your graveyard gains flashback", an emblem that lets
  // you: what may be cast, kept for the turn or the game (src/engine/graveyard.js graveyardWays)
  graveyardPermission: (g, e) => { (g.graveyardPermits ??= []).push({ e, key: g.turnKey, id: `permit:${g.nextId++}` }); },
  graveyardExileTurn: (g, e, ctx) => { g.exileGraveyardTurn = { key: g.turnKey, via: ctx.via ?? 'this turn' }; },
  castFromGraveyard: (g, e) => { g.castFromGraveyard = e.filter ?? {}; },
  // mana that may only be spent on spells we don't own (CR 108.3): it pays for this turn's casts of others' cards (Game.castable)
  notOwnedMana: (g, e) => {
    if (g.notOwnedManaTurn !== g.turn) g.notOwnedMana = 0;
    g.notOwnedManaTurn = g.turn;
    g.notOwnedMana += num(e.amount) || 1;
  },
  landManaBonus: (g, e, ctx) => {
    // the aura enchants the land with the most colors it doesn't add yet; the bonus is counted from the next pool on
    const land = g.lands().find(x => !(x.bonus?.length));
    if (land) (land.bonus ??= []).push({ produces: e.produces, amount: e.amount ?? 1, from: ctx.src });
  },
  // no effect in goldfish (or only the cost matters): noMaxHandSize and extraLand are read where needed
  // a player becomes the monarch (Game.becomeMonarch): you; who 'opponent' (target opponent: the one the event names, else
  // the one with the most life), 'player' (target player: the pilot picks itself)
  monarch: (g, e, ctx) => {
    if (e.who !== 'opponent') { g.becomeMonarch('you'); return; }
    const alive = g.oppLife.map((l, i) => i).filter(i => g.oppLife[i] > 0);
    const that = ctx.oppIndex ?? (ctx.opp ? g.opps.indexOf(ctx.opp) : -1);
    g.becomeMonarch(alive.includes(that) ? that : alive.sort((a, b) => g.oppLife[b] - g.oppLife[a])[0]);
  },
  // "you can't become the monarch this turn"
  noMonarchThisTurn: g => { g.noMonarchTurn = g.turn; },
  // the initiative (Game.takeInitiative) and venturing into the dungeon (Game.venture)
  initiative: g => g.takeInitiative('you'),
  venture: (g, e) => { for (let i = 0; i < (num(e.n) || 1); i++) g.venture(); },
  // cards of opponents that we may cast or play: from the top of their library, their graveyard or their hand
  //   { zone, who: target|each|that, look, keep (number | 'all' | 0: only exiled), filter, free, anyMana, play, until: thisTurn|nextTurn|always|now, rest }
  //   who 'all': each player's library, ours too (our card is exiled and playable as an impulse card); who 'any': one
  //   pick among the cards of every opponent's zone ("from a graveyard", "face-up cards your opponents own from exile")
  //   to 'battlefield': the kept cards are put onto the battlefield under our control (permanent cards only)
  //   chooser 'they': that player picks (the card they need least); total: the mana value budget of "until they have
  //   exiled cards with total mana value N or greater"; maxMv: "spells with mana value X or less from among them"
  opponentCards: (g, e, ctx) => {
    if (!g.opps.length) return;
    // ("that player": the opponent of the event, or the one a combat-damage trigger hit)
    const that = ctx.opp ?? (ctx.oppIndex != null ? g.opps[ctx.oppIndex] : null);
    const zone = e.zone ?? 'library';
    const opps = ['each', 'all'].includes(e.who) ? g.opps : e.who === 'that' && that ? [that] : [g.pilot.chooseOpponent(g, zone)];
    const until = e.until === 'always' ? Infinity : e.until === 'nextTurn' ? g.turn + 1 : g.turn;
    if (e.who === 'all' && zone === 'library' && e.keep && g.lib.length) {      // each player's library: ours as an impulse card
      // ("each player exiles cards from the top of their library until they exile a nonland card. you may cast ...")
      if (e.revealUntil && e.free && e.until === 'now') HANDLERS.freeCast(g, { do: 'freeCast', from: 'library', until: {}, casts: 1, rest: 'exile' }, ctx);
      else {
      const c = g.lib.shift();
      // (a free spell cast "now" is cast this turn, in the next main phase, or never)
      if (e.until === 'now' && (!e.free || c.p.land)) g.exile.push(c);
      else g.impulse.push({ card: c, until: e.until === 'now' ? g.turn : until, ...(e.free ? { free: true } : {}) });
      }
    }
    if (e.who === 'any') { opponentPool(g, e, ctx, until); return; }
    for (const o of opps) {
      if (zone === 'hand') { opponentHand(g, e, ctx, o, until); continue; }
      let seen;
      if (zone === 'library' && e.revealUntil) {          // "exiles cards from the top until they exile a <type> card"
        const i = o.lib.findIndex(c => matchesFilter(e.filter, c.p) && !c.p.land);
        seen = o.lib.splice(0, i < 0 ? o.lib.length : i + 1);
      } else if (zone === 'library' && e.total) {          // "until they have exiled cards with total mana value N or greater"
        let sum = 0, i = 0;
        while (i < o.lib.length && sum < e.total) sum += o.lib[i++].p.mv;
        seen = o.lib.splice(0, i);
      } else if (zone === 'library') seen = o.lib.splice(0, e.look === undefined ? 1 : digLook(g, e, ctx));
      else seen = oppZone(o, zone).filter(c => matchesFilter(e.filter, c.p) && (zone !== 'battlefield' || !c.p.land));
      if (seen[0]) ctx.last = seen[0];
      const fits = seen.filter(c => fitsBorrow(e, c, ctx));
      const keep = pickKept(g, e, fits, ctx);
      if (zone === 'library') {
        const rest = seen.filter(c => !keep.includes(c));
        if (e.rest === 'graveyard') o.gy.push(...rest); else if (e.rest === 'exile') o.exile.push(...rest); else o.lib.push(...rest);
      } else for (const c of keep) {
        if (zone === 'battlefield' && o.seat) { o.takeFromBattlefield(c); continue; }      // a real player's permanent (table)
        const z = oppZone(o, zone); z.splice(z.indexOf(c), 1);
      }
      for (const c of keep) c.owner ??= o;          // a real player's card (table): it stays theirs
      useKept(g, e, ctx, keep, until);
    }
  },
  // cast one of the cards saved by this permanent ("cast a spell from among cards exiled with ~ without paying its mana cost")
  castSaved: (g, e, ctx) => {
    const saved = g.borrowed.filter(b => b.saved === ctx.via && !b.card.p.land && freeOption(g, b.card, 'borrowed')).map(b => b.card);
    const c = g.pilot.bestBorrow(g, saved, { free: true });
    if (c && g.pilot.castValue(g, c) > 0) { const b = g.borrowed.find(b => b.card === c); b.free = true; b.saved = null; g.castBorrowedNow(c); }
  },
  // gain control of an opponent's permanent (the best one the filter allows); until: 'eot' gives it back in the cleanup
  // (Game.giveBack; a temporary one is the one that hits hardest this turn), sticks: false sacrifices it at end of turn,
  // untap / haste: it can attack and tap this turn
  // n: that many targets ("up to three target creatures", X); until 'nextTurn': back in the cleanup of our next turn;
  // while 'source' / 'tapped': back when the source leaves the battlefield or goes back itself / when it untaps
  // (x.heldBy, Game.leave, Game.giveBack, the untap step)
  // all: every permanent the filter allows, of one opponent ('one': "all artifacts that player controls", the one hit
  // in combat or else the one with the most of them) or of every opponent ('each': "all creatures")
  gainControl: (g, e, ctx) => {
    const n = e.n === 'X' ? ctx.x ?? 0 : e.n ?? 1;
    const landOk = /\bland\b/.test(e.filter?.type ?? '');
    const fits = c => (!c.p.land || landOk) && matchesFilter(e.filter, c.p, { x: ctx.x });
    if (e.all) {
      if (!g.opps.length) return;
      const from = e.all === 'each' ? g.opps : [g.opps.includes(ctx.defender) ? ctx.defender : g.opps.reduce((a, b) => (b.battlefield.filter(fits).length > a.battlefield.filter(fits).length ? b : a))];
      for (const o of from) for (const c of o.battlefield.filter(fits)) { c.owner ??= o; takeControl(g, e, ctx, c); }
      return;
    }
    for (let i = 0; i < n; i++) {
      const cands = g.opps.flatMap(o => o.battlefield.filter(fits).map(c => { c.owner ??= o; return c; }));
      const c = g.pilot.bestSteal(g, cands, { brief: e.until === 'eot' || e.sticks === false });
      for (const x of cands) if (x !== c && x.owner?.seat) delete x.owner;
      if (!c) return;
      takeControl(g, e, ctx, c);
    }
  },
  // exchange of control (rule 701.12b): ours (the source, give 'self', or our least useful one give.filter allows) for
  // the best one of theirs the filter allows (share: of a card type ours has); both stay where they went. Nothing
  // happens without both (an exchange with one target gone does nothing), and a "may" one only when it gains us more.
  exchangeControl: (g, e, ctx) => {
    const ours = e.give === 'self' ? (ctx.src && g.battlefield.includes(ctx.src) ? ctx.src : null) : g.pilot.worstToGive(g, g.battlefield.filter(x => !x.token && (!x.p.land || /\bland\b/.test(e.give.filter?.type ?? '')) && matchesFilter(e.give.filter, x.p, { x: ctx.x })));
    if (!ours || !g.opps.length) return;
    const landOk = /\bland\b/.test(e.filter?.type ?? '');
    const shares = c => !e.share || c.p.types.some(t => ours.p.types.includes(t));
    const cands = g.opps.flatMap(o => o.battlefield.filter(c => (!c.p.land || landOk) && c !== ours.card && shares(c) && matchesFilter(e.filter, c.p, { x: ctx.x })).map(c => { c.owner ??= o; return c; }));
    const c = g.pilot.bestSteal(g, cands);
    for (const x of cands) if (x !== c && x.owner?.seat) delete x.owner;
    if (!c) return;
    if (e.may && g.pilot.permanentValue(g, c.p) <= g.pilot.permanentValue(g, ours.p)) { if (c.owner?.seat) delete c.owner; return; }
    const o = c.owner;
    takeControl(g, {}, ctx, c);
    g.giveAway(ours, o);
  },
  // give a permanent of ours to an opponent for good (Game.giveAway): the source itself (what 'self'), every other
  // permanent (what 'allOther'), or the least useful ones the filter allows (n, upTo: only one that is a burden to keep)
  giveControl: (g, e, ctx) => {
    if (!g.opps.length) return;
    let o = g.opps.reduce((a, b) => (b.battlefield.length < a.battlefield.length ? b : a));
    // to the player with the most (or least) of something: none when that is us or a tie for the most (for the least we
    // choose among the tied, ourselves first)
    if (e.to) {
      const key = e.to.most ?? e.to.least;
      const ofUs = key === 'life' ? g.life : g.battlefield.filter(x => isCreatureP(x.p) && (key === 'creatures' || x.p.subtypes.includes(key))).length;
      const ofThem = (o2, i) => (key === 'life' ? g.oppLife?.[i] ?? 0 : o2.battlefield.filter(c => c.p.types.includes('Creature') && (key === 'creatures' || c.p.subtypes.includes(key))).length);
      const vals = g.opps.map(ofThem);
      const best = e.to.most ? Math.max(...vals) : Math.min(...vals);
      if (e.to.most ? best <= ofUs || vals.filter(v => v === best).length > 1 : best >= ofUs) return;
      o = g.opps[vals.indexOf(best)];
    }
    if (e.what === 'self') { if (ctx.src && g.battlefield.includes(ctx.src)) g.giveAway(ctx.src, o); return; }
    if (e.what === 'allOther') { for (const x of g.battlefield.filter(x => x !== ctx.src && !x.token)) g.giveAway(x, o); return; }
    for (let i = 0; i < (e.n ?? 1); i++) {
      const x = g.pilot.worstToGive(g, g.battlefield.filter(x => !x.token && (!e.other || x !== ctx.src) && matchesFilter(e.filter, x.p, { x: ctx.x })));
      if (!x || (e.upTo && g.pilot.permanentValue(g, x.p) >= 0)) return;
      g.giveAway(x, o);
    }
  },
  ownersControl: (g, e) => g.ownersControl(e.who, e.filter),
  // search an opponent's library and put a card onto the battlefield under your control
  opponentLibraryToBattlefield: (g, e, ctx) => {
    if (!g.opps.length) return;
    const o = g.pilot.chooseOpponent(g, 'library');
    const c = g.pilot.bestSteal(g, o.lib.filter(c => matchesFilter(e.filter, c.p)));
    if (c) {
      c.owner ??= o; o.lib.splice(o.lib.indexOf(c), 1); g.rec.stolen++; g.log(`take ${c.p.name} from ${o.name}'s library`); g.enter(c, { how: 'steal', via: ctx.via }); }
    g.rnd.shuffle(o.lib);
  },
  enterAsCopy: () => {},           // handled as the permanent enters (Game.enter)
  noMaxHandSize: () => {},
  // an activated or triggered removal (e.interact): at a table it goes on the stack with its target; nothing in a goldfish
  // game (a trigger - not an activated or loyalty ability the pilot chose to use - happens now or never: now, any target)
  // (an activated removal used as a combat trick, src/engine/stack.js: its target, chosen for the fight, is ctx.target)
  // (filter.defending, "target creature defending player controls", "that player sacrifices a creature" after combat
  // damage: i.defender is the player attacked or dealt damage, ctx.defender; without one no target, src/engine/interact.js)
  // (ref 'subject', "destroy that creature" after combat damage to a creature: ctx.subject, src/engine/interact.js)
  interaction: (g, e, ctx) => {
    if (!g.table || !e.interact) return;
    const aimed = e.when === 'activated' && ctx.target?.p;
    const defender = e.interact.filter?.defending ? { defender: ctx.defender ?? null } : {};
    // (i.noCombat: "if you do, ~ assigns no combat damage this turn", the source then deals none: i.src)
    const src = e.interact.noCombat ? { src: ctx.src } : {};
    // (hitPlayer, "... and each creature they control": part of the damage the ability deals, not a choice: now)
    triggerOnStack(g.table, g, { name: ctx.via, interact: [{ ...e.interact, ...defender, ...src, when: 'activated', ...((e.when && !['activated', 'loyalty'].includes(e.when)) || aimed || e.interact.hitPlayer ? { now: true } : {}) }] }, 'activated', ctx.via, { src: ctx.src, subject: ctx.subject, sacrificed: ctx.sacrificed, ...(aimed ? { only: [ctx.target] } : {}) });
  },
  blinkSelf: () => {}, copySelf: () => {}, none: () => {},
};
export const HANDLED = new Set(Object.keys(HANDLERS));
// The `who` values each handler reads (null: it passes any on, Game.drain). An effect with a `who` its handler ignores
// plays for the wrong player while the card counts as understood ("each player mills" milling only you): src/validate.js
// part C flags it.
const MOVE_WHO = new Set(['self', 'you', 'each', 'opponents', 'opponent', 'target', 'that', 'defender']);
export const WHO_READ = new Map([
  ...['draw', 'discard', 'mill', 'putBack', 'move', 'regrow', 'tutor', 'fetchBasic', 'impulseExile'].map(k => [k, MOVE_WHO]),
  ['drain', null], ['ownersControl', null], ['gainLife', new Set(['self', 'you', 'opponents', 'opponent', 'that'])], ['graveyardReplace', null], ['dieReplace', null],      // (the last two: statics Game.leave reads)
  ['pump', new Set(['self', 'subject', 'enchanted', 'all', 'target'])], ['regenerate', new Set(['self', 'target'])],
  ['layer', new Set(['self', 'target'])], ['copyOf', new Set(['self', 'target'])], ['explore', new Set(['subject', 'self'])],
  ['goad', new Set(['player', 'one'])], ['cantCast', new Set(['target', 'each', 'opponents', 'you'])], ['monarch', new Set(['opponent', 'you'])],
  ['createToken', new Set(['each'])], ['treasure', new Set(['each'])],
  ['opponentCards', new Set(['each', 'all', 'that', 'target', 'any', 'one'])], ['fog', new Set(['target'])],
]);

// "return/put <cards> from <zone> to <zone>" (grammar.js): the best matching cards, or the source itself
// our suspended card to take n time counters off: one that is then cast (the most expensive), else the closest
export const bestSuspended = (g, n) => g.suspended.filter(s => !s.rebound)
  .sort((a, b) => ((b.n <= n) - (a.n <= n)) || (a.n <= n ? b.card.p.mv - a.card.p.mv : a.n - b.n))[0] ?? null;
// does our permanent with time counters want them off (-1: its "when ~ has no time counters" helps us) or on (+1: it loses
// one each turn and its last one going hurts, vanishing), or neither (0)
export function timeWanted(g, x) {
  const last = x.p.effects.filter(e => e.when === 'noCounters' && e.on?.counterKind === 'time');
  const v = last.length ? g.pilot.effectsValue(g, last, { src: x }) : 0;
  if (v > 0) return -1;
  return v < 0 || x.p.effects.some(e => e.do === 'removeCounter' && e.kind === 'time' && e.when !== 'activated') ? 1 : 0;
}
const ZONE = (g, z) => (z === 'graveyard' ? g.gy : z === 'hand' ? g.hand : z === 'library' ? g.lib : z === 'exile' ? g.exile : null);
const MAX_RETURNS_PER_TURN = 20;      // a land that sacrifices itself and a trigger that returns it: a loop the real game resolves with choices
// exile a permanent of ours to bring the same card back: from exile, or a commander from the command zone (its owner
// may leave it in exile, rule 903.9a); null when it went elsewhere (a card we don't own goes to its owner)
function exileForReturn(g, x) {
  const card = x.card;
  g.leave(x, 'exile');
  const i = g.exile.lastIndexOf(card);
  if (i >= 0) { g.exile.splice(i, 1); return card; }
  if (card.p.commander && g.commandZone.includes(card)) { g.commandZone.splice(g.commandZone.indexOf(card), 1); return card; }
  return null;
}

// how many cards a dig looks at: a number, X, or a count ("where X is the number of artifacts you control")
// An opponent's hand as a source (opponentCards with zone 'hand'). The pick: by `chooser` - you take what hurts them
// most (the highest mana value card the filter allows, lands last), they give up what they need least (lands and cheap
// cards first), or at random - `pick` cards (a number, 'X' or 'all'). Then either the picked cards go somewhere (`to`:
// that player discards them, they are exiled, they go to the bottom or the top of their library or are shuffled into it; `redraw`: then that player
// draws as many) or we may cast or play them (`keep`): a spell cast right away (until 'now') leaves their hand only
// when it is cast; with a duration the cards are exiled and borrowed.
const handWorth = c => (c.p.land ? 0.5 : c.p.mv);
const oppZone = (o, zone) => (zone === 'graveyard' ? o.gy : zone === 'hand' ? o.hand : zone === 'exile' ? o.exile : o.battlefield);
const PERMANENT = ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle', 'Land'];
// a card the effect may use: the filter, "with mana value X or less", a land only when it may be played or put
function fitsBorrow(e, c, ctx) {
  if (!matchesFilter(e.filter, c.p, { x: ctx.x })) return false;
  if (e.maxMv !== undefined && c.p.mv > (e.maxMv === 'X' ? ctx.x ?? 0 : num(e.maxMv))) return false;
  if (e.to === 'battlefield') return c.p.types.some(t => PERMANENT.includes(t));
  return e.play || !c.p.land;
}
// which of the cards to keep: we pick the best (to the battlefield: the best permanent), they pick the one they need least
function pickKept(g, e, fits, ctx) {
  const n = e.keep === 'all' ? fits.length : e.keep === 0 ? 0 : e.keep === 'X' ? num(ctx.x) : num(e.keep) || 1;     // (keep 0: the cards are only exiled)
  // (a spell we cast right away: one that can be cast)
  if (e.free && e.until === 'now' && e.chooser !== 'they') fits = fits.filter(c => c.p.land || freeOption(g, c, 'borrowed'));
  if (e.chooser === 'they') return [...fits].sort((a, b) => handWorth(a) - handWorth(b)).slice(0, n);
  const keep = [];
  for (let i = 0; i < n; i++) {
    const rest = fits.filter(x => !keep.includes(x));
    const c = e.to === 'battlefield' ? g.pilot.bestSteal(g, rest) : g.pilot.bestBorrow(g, rest, e);
    if (c) keep.push(c);
  }
  return keep;
}
// what happens to the kept cards: onto the battlefield under our control, cast right away (or never), or borrowed
function useKept(g, e, ctx, keep, until) {
  for (const c of keep) {
    if (e.to === 'battlefield') { g.rec.stolen++; g.log(`put ${c.p.name} (${c.owner.name}'s) onto the battlefield`); g.enter(c, { how: 'steal', via: ctx.via }); continue; }
    if (e.exileAfter) c.exileAfter = true;        // "if a spell cast this way would be put into a graveyard, exile it instead"
    if (e.until === 'now') {
      // cast right away (or never): free spells with a use are cast, the rest goes where the effect puts the other cards
      // (a card still in a graveyard stays there: "exile it instead" is only about a spell that was cast)
      if (e.free && !c.p.land && g.pilot.castValue(g, c) > 0 && freeOption(g, c, 'borrowed')) { g.borrow(c, { free: true, until: g.turn }); g.castBorrowedNow(c); }
      else { delete c.exileAfter; g.toOwner(c, e.zone === 'graveyard' || e.rest === 'graveyard' ? 'gy' : e.rest === 'bottom' ? 'lib' : 'exile'); }
    } else g.borrow(c, { free: e.free, anyMana: e.anyMana, play: e.play, until, saved: e.saved ? ctx.via : null, src: ctx.src });
  }
}
// one pick among the cards of every opponent's zone ("target creature card from a graveyard": ours too, when it goes to
// the battlefield; "up to three spells from among face-up cards your opponents own from exile")
function opponentPool(g, e, ctx, until) {
  const zone = e.zone ?? 'graveyard';
  const cands = g.opps.flatMap(o => oppZone(o, zone).filter(c => fitsBorrow(e, c, ctx)).map(c => ({ c, o })));
  const ours = zone === 'graveyard' && e.to === 'battlefield' ? g.gy.filter(c => fitsBorrow(e, c, ctx)) : [];
  const keep = pickKept(g, e, [...cands.map(x => x.c), ...ours], ctx);
  const theirs = [];
  for (const c of keep) {
    if (ours.includes(c)) { g.gy.splice(g.gy.indexOf(c), 1); g.log(`put ${c.p.name} onto the battlefield`); g.enter(c, { how: 'return', via: ctx.via }); continue; }
    const o = cands.find(x => x.c === c).o;
    const z = oppZone(o, zone); z.splice(z.indexOf(c), 1);
    c.owner ??= o;
    theirs.push(c);
  }
  useKept(g, e, ctx, theirs, until);
}
function opponentHand(g, e, ctx, o, until) {
  const fits = o.hand.filter(c => matchesFilter(e.filter, c.p, { x: ctx.x }));
  const n = e.pick === 'all' ? fits.length : e.pick === 'X' ? num(ctx.x) : num(e.pick) || 1;
  const order = e.chooser === 'random' ? g.rnd.shuffle([...fits])
    : [...fits].sort((a, b) => (e.chooser === 'they' ? handWorth(a) - handWorth(b) : handWorth(b) - handWorth(a)));
  const leave = c => { o.hand.splice(o.hand.indexOf(c), 1); c.owner ??= o; };
  const redraw = k => {
    if (!e.redraw || !k) return;
    if (o.seat) { o.seat.draw(k); return; }
    for (let i = 0; i < k && o.lib.length; i++) { o.hand.push(o.lib.shift()); g.opponentEvent('opponentDraw', o, o.hand.at(-1)); }
  };
  if (!e.keep) {                                    // an outcome only: discarded, exiled, or to the bottom of their library
    const picked = e.chooser ? order.slice(0, n) : [];
    if (!picked.length) return;
    g.log(`${o.name} ${{ graveyard: 'discards', exile: 'exiles', top: 'puts on top', library: 'shuffles away' }[e.to] ?? 'puts on the bottom'} ${picked.map(c => c.p.name).join(', ')}`);
    if (e.to === 'graveyard' && o.seat) o.seat.discardCards(picked);         // a real player's discard: its own triggers and madness
    else for (const c of picked) {
      o.hand.splice(o.hand.indexOf(c), 1);
      if (e.to === 'graveyard') { o.gy.push(c); g.opponentEvent('opponentDiscard', o, c); }
      else if (e.to === 'exile') o.exile.push(c);
      else if (e.to === 'top') o.lib.unshift(c);
      else if (e.to === 'library') { o.lib.push(c); g.rnd.shuffle(o.lib); } else o.lib.push(c);
    }
    redraw(picked.length);
    return;
  }
  // a permission: the cards we may cast are those they picked (they choose N), all of them, or any of the hand
  const cands = e.chooser === 'they' ? order.slice(0, n) : fits;
  if (e.until === 'now') {                          // cast one right away, free, or leave it in their hand
    const c = g.pilot.bestBorrow(g, cands.filter(x => !x.p.land && freeOption(g, x, 'borrowed')), e);
    if (!c || !e.free || g.pilot.castValue(g, c) <= 0) return;
    leave(c);
    g.borrow(c, { free: true, until: g.turn });
    g.castBorrowedNow(c);
    return;
  }
  const keep = e.keep === 'all' ? cands : [g.pilot.bestBorrow(g, cands, e)].filter(Boolean);
  for (const c of keep) leave(c);
  if (keep.length) g.log(`exile ${keep.map(c => c.p.name).join(', ')} from ${o.name}'s hand`);
  for (const c of keep) g.borrow(c, { free: e.free, anyMana: e.anyMana, play: e.play, until, src: ctx.src });
  redraw(keep.length);
}

export function digLook(g, e, ctx) {
  return e.look === 'X' ? ctx.x ?? 0 : e.look && typeof e.look === 'object' ? countOf(g, e.look, ctx) : num(e.look);
}
function place(g, card, to, e, ctx) {
  if (to === 'battlefield') {
    g.returnsThisTurn = g.returnsTurn === g.turn ? (g.returnsThisTurn ?? 0) + 1 : 1;
    g.returnsTurn = g.turn;
    if (g.returnsThisTurn > MAX_RETURNS_PER_TURN) { g.gy.push(card); return; }
  }
  if (to === 'hand') g.hand.push(card);
  else if (to === 'battlefield') g.enter(card, { how: 'return', via: ctx.via, tapped: !!e.tapped, haste: !!e.haste });
  else if (to === 'libraryTop') g.lib.unshift(card);
  else if (to === 'libraryBottom' || to === 'library') g.lib.push(card);
  else if (to === 'graveyard') g.gy.push(card);
  else if (to === 'exile') g.exile.push(card);
}
// ---------- zone moves (rule 400.7; mill 701.17, discard 701.9, draw 121, search 701.23) ----------
// One executor for cards going from one zone to another, by any player: move(g, m, ctx) with
//   m = { from, to, who, n, what (a filter), chooser, how, tapped, ... }
//   from:    library | hand | graveyard | exile
//   to:      hand | battlefield | libraryTop | libraryBottom | library (shuffled in) | graveyard | exile
//   who:     whose cards move (the player who moves them makes the choices, rule 101.4):
//            self (you, the default) | each (each player) | opponents (each opponent) | opponent (target opponent: the one
//            with the most cards in that zone) | target (target player: the pilot picks itself or an opponent, by what the
//            move is worth to it) | that (the player of the event: ctx.opp, the opponent dealt damage) | defender
//   chooser: which cards: top (the library's top cards, no choice) | draw (a draw: replacements and triggers) | worst (the
//            ones the player needs least: a discard, cards put back) | best (the best the filter allows) | all
// The other players: at a table each is a Game (its own zones, events and pilot: SeatView.seat); in a goldfish game the
// simulated opponents (src/engine/opponents.js) have a library, hand, graveyard, exile and battlefield of cards and no
// choices of their own: they give up the cards they need least (handWorth) and draw without replacements.
// The effect kinds draw, discard, mill, putBack, regrow, tutor, fetchBasic, impulseExile and move are aliases of it
// (HANDLERS below); `who` on them names the player.
export function movePlayers(g, m, ctx = {}) {
  const who = m.who ?? 'self';
  if (who === 'self' || who === 'you') return [g];
  const alive = g.opps.filter((o, i) => !g.table || g.table.alive(o.seat ?? o)).filter((o, i) => (g.oppLife?.[g.opps.indexOf(o)] ?? 1) > 0);
  if (who === 'each') return [g, ...alive];
  if (who === 'opponents') return alive;
  // the player of the event: an opponent's action (Game.opponentEvent), the one dealt combat damage or attacked
  const that = () => {
    const x = ctx.opp ?? (ctx.oppIndex != null ? g.opps[ctx.oppIndex] : null) ?? ctx.defender ?? ctx.player ?? null;
    return x ? alive.find(o => o === x || o.seat === x) ?? null : null;
  };
  if (who === 'that' || who === 'defender') {
    const o = that();
    if (o) return [o];
    if (who === 'defender') return !g.table && alive.length ? [mostIn(alive, m.from)] : [];
    // a trigger on an event of ours ("whenever a player plays a land, that player draws a card"): we are that player
    return m.when && !['resolve', 'activated', 'loyalty', 'etb', 'static'].includes(m.when) && ctx.opp === undefined && ctx.oppIndex == null && !ctx.defender ? [g] : [];
  }
  if (who === 'opponent') return alive.length ? [mostIn(alive, m.from)] : [];
  // target player: ourselves when the move is worth something to us, else the opponent it costs the most
  if (who === 'target') return g.pilot.effectValue(g, { ...m, who: 'self' }, ctx) > 0 || !alive.length ? [g] : [mostIn(alive, m.from)];
  return [g];
}
const mostIn = (os, zone) => os.reduce((a, b) => (ZONE(b, zone ?? 'library')?.length > ZONE(a, zone ?? 'library')?.length ? b : a));

// Amounts that depend on the player (n): 'thatMany' - as many cards as this player moved with the move before in this
// resolution ("each player discards their hand, then draws that many cards minus one": each their own, plus m.plus);
// 'mostDiscarded' - the greatest number any of these players discarded ("draws cards equal to the greatest number of
// cards a player discarded this way"); 'discarded' - this player's own discard.
export function move(g, m, ctx = {}) {
  const players = movePlayers(g, m, ctx);
  if (m.n === 'mostDiscarded') m = { ...m, n: Math.max(0, ...players.map(p => (p === g ? g : p.seat ?? p).lastDiscarded ?? 0)) };
  if (players.length === 1 && players[0] === g) { moveOwn(g, m, ctx); return; }
  // a discard by other players only: "you draw a card for each card discarded this way" counts theirs (g.lastDiscarded);
  // when we discard too it stays our own count ("then draws cards equal to the greatest number discarded": ours, roughly)
  const discard = m.from === 'hand' && m.to === 'graveyard' && m.chooser === 'worst';
  let discarded = 0;
  for (const p of players) {
    const q = p === g ? g : p.seat;                          // a real player (table): its own zones and choices
    if (q) { moveOwn(q, q === g ? m : { ...m, who: 'self' }, q === g ? ctx : { moved: [] }); if (discard && q !== g) discarded += q.lastDiscarded ?? 0; }
    else discarded += moveOpponent(g, p, m, ctx);
  }
  if (discard && !players.includes(g)) g.lastDiscarded = discarded;
}

// a player's own cards (a Game): the kinds' own choices and records
const ownAmount = (p, m) => Math.max(0, (m.n === 'thatMany' ? p.lastMovedN ?? 0 : m.n === 'discarded' ? p.lastDiscarded ?? 0 : 0) + (m.plus ?? 0));
function moveOwn(g, m, ctx) {
  ctx.moved ??= [];
  const before = ctx.moved.length;
  moveOwnCards(g, m, ctx);
  // (how many cards this player moved: "then draws that many cards"; a draw doesn't count)
  if (m.chooser !== 'draw') g.lastMovedN = m.from === 'hand' && m.to === 'graveyard' && m.chooser === 'worst' ? g.lastDiscarded ?? 0 : ctx.moved.length - before;
}
function moveOwnCards(g, m, ctx) {
  const n = m.n === 'all' ? Infinity : num(m.n);
  if (m.from === 'library' && m.chooser === 'draw') {
    const before = g.hand.length;
    g.draw(m.n === 'variable' ? 1 : m.n === 'discarded' || m.n === 'thatMany' ? ownAmount(g, m) : n);
    if (g.hand.length > before) ctx.last = g.hand.at(-1);       // (the card drawn: "you lose life equal to its mana value")
    return;
  }
  if (m.from === 'library' && m.chooser === 'top' && m.to === 'graveyard') { g.mill(n === Infinity ? g.lib.length : n); return; }
  if (m.from === 'library' && m.chooser === 'top') { for (const c of g.lib.splice(0, n || 1)) put(g, c, m.to, m, ctx); return; }
  if (m.from === 'hand' && m.chooser === 'worst' && m.to === 'graveyard') {
    const k = m.n === 'hand' ? g.hand.length : n;
    g.lastDiscarded = Math.min(k, g.hand.length);
    // ("discards a card at random": not the pilot's choice)
    if (m.random) { const cards = g.rnd.shuffle([...g.hand]).slice(0, k); g.discardCards(cards); ctx.moved?.push(...cards); return; }
    ctx.moved?.push(...(g.discardChosen(k) ?? []));
    return;
  }
  if (m.from === 'hand' && m.chooser === 'worst') { for (const c of g.pilot.worstCards(g, n)) { g.hand.splice(g.hand.indexOf(c), 1); put(g, c, m.to, m, ctx); } return; }
  if (m.from === 'library' && m.chooser === 'tutor') { tutorOwn(g, m, ctx); return; }
  if (m.from === 'library' && m.chooser === 'basic') { fetchBasicOwn(g, m); return; }
  if (m.chooser === 'all') {                 // "shuffle your graveyard into your library", "exile your graveyard"
    const zone = ZONE(g, m.from), cards = zone.filter(c => matchesFilter(m.what, c.p, { x: ctx.x }));
    for (const c of cards) zone.splice(zone.indexOf(c), 1);
    for (const c of cards) put(g, c, m.to, m, ctx);
    ctx.moved?.push(...cards);
    if (m.to === 'library') g.rnd.shuffle(g.lib);
    return;
  }
  // regrow: the best card the filter allows, one
  if (m.regrow) {
    // ("with lesser mana value": than the permanent the trigger is about)
    const below = m.lesserMv ? (ctx.subject ?? ctx.src)?.p?.mv ?? 0 : Infinity;
    const c = g.pilot.bestCard(g, g.gy.filter(c => matchesFilter(m.what, c.p) && c.p.mv < below));
    if (c) { g.gy.splice(g.gy.indexOf(c), 1); put(g, c, 'hand', m, ctx); ctx.last = c; }
    return;
  }
  moveCards(g, m, ctx);
}

// an opponent of a goldfish game (no choices of its own: it gives up what it needs least, handWorth)
function moveOpponent(g, o, m, ctx) {
  // ("draws that many" after their discard: their own count, as ours is: g.lastDiscarded)
  const n = m.n === 'all' ? Infinity : m.n === 'X' ? num(ctx.x) : m.n === 'discarded' || m.n === 'thatMany' ? ownAmount(o, m) : num(m.n);
  const zone = ZONE(o, m.from);
  if (!zone) return 0;
  let cards;
  if (m.from === 'library' && (m.chooser === 'top' || m.chooser === 'draw')) cards = zone.slice(0, n);
  else if (m.chooser === 'all') cards = zone.filter(c => matchesFilter(m.what, c.p, { x: ctx.x }));
  else {
    const fits = zone.filter(c => matchesFilter(m.what, c.p, { x: ctx.x }));
    const k = m.n === 'hand' ? fits.length : n;
    cards = (m.random ? g.rnd.shuffle([...fits]) : [...fits].sort((a, b) => (m.chooser === 'best' ? handWorth(b) - handWorth(a) : handWorth(a) - handWorth(b)))).slice(0, k);
  }
  if (m.chooser !== 'draw') o.lastMovedN = cards.length;
  for (const c of cards) zone.splice(zone.indexOf(c), 1);
  const to = m.chooser === 'draw' ? 'hand' : m.to;
  for (const c of cards) {
    if (to === 'hand') o.hand.push(c);
    else if (to === 'graveyard') o.gy.push(c);
    else if (to === 'exile') o.exile.push(c);
    else if (to === 'libraryTop') o.lib.unshift(c);
    else if (to === 'battlefield') { o.battlefield.push(c); if (c.p.land) o.lands++; }
    else o.lib.push(c);
  }
  if (to === 'library') g.rnd.shuffle(o.lib);
  if (cards.length) g.log(`${o.name}: ${cards.length} card${cards.length > 1 ? 's' : ''} from ${m.from} to ${to} (${ctx.via ?? ''})`);
  // their events that our permanents see
  if (m.chooser === 'draw') for (const c of cards) g.opponentEvent('opponentDraw', o, c);
  if (m.from === 'hand' && to === 'graveyard') { o.lastDiscarded = cards.length; for (const c of cards) g.opponentEvent('opponentDiscard', o, c); }
  ctx.moved?.push(...cards);
  return cards.length;
}

function tutorOwn(g, m, ctx) {
  const n = num(m.n) || 1;
  for (const to of (m.to ?? 'hand').split('+')) {
    for (let i = 0; i < (to === 'graveyard' ? n : 1); i++) {
      const c = g.pilot.chooseTutor(g, m.what ?? {}, to, ctx.x);
      if (!c) break;
      g.lib.splice(g.lib.indexOf(c), 1);
      if (to === 'graveyard') g.gy.push(c); else if (to === 'top') g.lib.unshift(c);
      else if (to === 'battlefield') g.enter(c, { how: 'tutor', tapped: !!m.tapped }); else g.hand.push(c);
      g.log(`tutor ${c.p.name} to ${to}`);
    }
  }
  if (m.to !== 'top') g.rnd.shuffle(g.lib);
}

function fetchBasicOwn(g, m) {
  const n = num(m.n) || 1, toHand = num(m.toHand);
  let type = null;               // "basic land cards that share a land type": all of the first one's type
  for (let i = 0; i < n; i++) {
    const c = g.pilot.chooseBasic(g, m.e, type);
    if (c && m.e.sameType) type = c.p.subtypes.find(t => ['Plains', 'Island', 'Swamp', 'Mountain', 'Forest'].includes(t)) ?? null;
    if (!c) break;
    g.lib.splice(g.lib.indexOf(c), 1);
    if (i < n - toHand) { g.enter(c, { tapped: !!m.tapped, how: 'fetch' }); g.markRamp(); }
    else { g.hand.push(c); g.log(`${c.p.name} to hand`); }
  }
  g.rnd.shuffle(g.lib);
}

// a card to a zone of its owner: our own zones (place), the battlefield through Game.enter
function put(g, card, to, m, ctx) { place(g, card, to, m, ctx); }

function moveCards(g, e, ctx) {
  // the card of the permanent an Equipment or Aura was attached to, after it left (ctx.subject: Game.leave)
  if (e.of === 'attached') {
    const card = ctx.subject?.card;
    const from = card && [g.gy, g.exile].find(z => z.includes(card));
    if (!from || card.token || card.owner) return;
    from.splice(from.indexOf(card), 1);
    if (card.p.commander && e.to !== 'hand' && e.to !== 'battlefield') { g.toCommandZone(card); return; }
    place(g, card, e.to, e, ctx);
    return;
  }
  if (e.self) {
    const x = ctx.src;
    if (!x) return;
    if (g.battlefield.includes(x)) {        // the permanent itself
      if (['hand', 'exile', 'graveyard'].includes(e.to)) g.leave(x, e.to);
      else if (['libraryTop', 'library', 'libraryBottom'].includes(e.to)) {
        g.leave(x, 'libraryTop');
        if (e.to !== 'libraryTop' && !x.token && g.lib[0] === x.card) g.lib.push(g.lib.shift());
      }
      return;
    }
    const card = x.card ?? x;                 // the card in a zone (it died, or it is in the graveyard or the hand)
    const from = [g.gy, g.hand, g.exile].find(z => z.includes(card));
    if (!from || card.token || card.owner) return;
    from.splice(from.indexOf(card), 1);
    if (card.p.commander && e.to !== 'hand' && e.to !== 'battlefield') { g.toCommandZone(card); return; }
    place(g, card, e.to, e, ctx);
    return;
  }
  const zone = ZONE(g, e.from);
  if (!zone) return;
  const n = e.n === 'all' ? Infinity : num(e.n === 'X' ? ctx.x : e.n) || 1;
  // the cards are chosen once: a card that comes back and leaves again ("sacrifice it" on entering) isn't chosen twice
  // (a mana value that is a count, "equal to the number of charge counters on ~": worked out now)
  const mvOf = k => (typeof e.what?.[k] === 'object' ? { [k]: countOf(g, e.what[k], ctx) } : {});
  const what = e.what && (typeof e.what.maxMv === 'object' || typeof e.what.minMv === 'object') ? { ...e.what, ...mvOf('maxMv'), ...mvOf('minMv') } : e.what;
  const cands = zone.filter(c => matchesFilter(what, c.p, { x: ctx.x }) && !(e.to === 'battlefield' && (c.p.types.includes('Instant') || c.p.types.includes('Sorcery'))));
  for (let i = 0; i < n && cands.length; i++) {
    const c = e.from === 'library' ? cands[0] : g.pilot.bestCard(g, cands);
    cands.splice(cands.indexOf(c), 1);
    if (!zone.includes(c)) continue;
    zone.splice(zone.indexOf(c), 1);
    place(g, c, e.to, e, ctx);
    ctx.moved?.push(c); ctx.last = c;
  }
  if (e.shuffle) g.rnd.shuffle(g.lib);
}

function reanimate(g, e, ctx, copy) {
  // "from your graveyard" / "from a graveyard" (also opponents') / "from an opponent's graveyard"
  const zones = e.from === 'opponent' ? g.opps.map(o => o.gy) : e.from === 'any' ? [g.gy, ...g.opps.map(o => o.gy)] : [g.gy];
  if (!zones.length) return;
  const pick = filter => g.pilot.bestTarget(g, zones.flat().filter(c => c.p.types.includes('Creature') && matchesFilter(filter, c.p, { x: ctx.x })));
  const zoneOf = c => zones.find(z => z.includes(c));
  if (e.all) {
    const all = g.gy.filter(c => c.p.types.includes('Creature') && matchesFilter(e.filter, c.p, { x: ctx.x }));
    if (e.symmetric) for (const x of g.creatures().filter(x => !x.token)) g.leave(x, 'graveyard');   // "sacrifice all creatures, then return"
    // they return at the same time: all leave the graveyard first, so an enters trigger of one can't take another of them
    // out of the graveyard while they are still being returned (the same card would then enter twice)
    const back = all.filter(c => g.gy.includes(c));
    for (const c of back) g.gy.splice(g.gy.indexOf(c), 1);
    for (const c of back) g.enter(c, { how: 'reanimate', via: ctx.via, temporary: e.sticks === false, haste: !!e.haste });
    return;
  }
  const c = pick(e.filter);
  if (!c) return;
  ctx.last = c;
  if (!c.owner && !g.gy.includes(c)) c.owner = g.opps.find(o => o.gy.includes(c));     // a real player's card (table)
  if (c.owner) {            // an opponent's creature: it comes to us (a copy effect exiles their card)
    const z = zoneOf(c); z.splice(z.indexOf(c), 1);
    if (copy) { g.toOwner(c, 'exile'); g.enter({ p: copyProfile(c, e.mods), id: g.nextId++, token: true }, { how: 'reanimate', via: ctx.via, temporary: e.sticks === false, haste: !!e.haste }); }
    else g.enter(c, { how: 'reanimate', via: ctx.via, temporary: e.sticks === false, haste: !!e.haste });
    return;
  }
  if (e.otherwise === 'hand' && e.condition?.graveyardAtLeast && g.gy.length < e.condition.graveyardAtLeast) {
    g.gy.splice(g.gy.indexOf(c), 1); g.hand.push(c); g.log(`${c.p.name} to hand (${ctx.via}: condition not met)`); return;
  }
  g.gy.splice(g.gy.indexOf(c), 1);
  const x = copy
    ? (g.exile.push(c), g.enter({ p: copyProfile(c, e.mods), id: g.nextId++, token: true }, { how: 'reanimate', via: ctx.via, temporary: e.sticks === false, haste: !!e.haste }))
    : g.enter(c, { how: 'reanimate', via: ctx.via, temporary: e.sticks === false, haste: !!e.haste });
  // an Aura that returned a creature and is attached to it: when one leaves the battlefield, the other goes too
  if (x && e.aura && ctx.src && g.battlefield.includes(ctx.src)) { x.aura = ctx.src; ctx.src.attachedTo = x; }
}

// for fetchBasic: basic lands (or lands with a basic land type) in the library that the effect may find
export function fetchable(g, e) {
  return g.lib.filter(c => c.p.land && (e.anyLandWithType
    ? (c.p.land.landTypes ?? []).some(t => !e.landTypes || e.landTypes.includes(t))
    : isBasicLand(c.p) && (!e.landTypes || e.landTypes.some(t => c.p.subtypes.includes(t)))));
}
export { BASIC_NAMES };
