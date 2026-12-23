// Runs many goldfish games of one deck and aggregates the results.
// Archetype modules (src/archetypes/) can be passed in: their `pilot` strategy and `reportRows` are used; this file
// doesn't know any archetype itself.
import { playOne, tablePilots } from './table.js';
import { Pilot } from './pilot.js';
import { makeRng } from './rng.js';
import { defaultGoals, validateCondition, describe } from './goals.js';
import { goldfishCoverage } from '../profile/goldfish.js';

export const DEFAULTS = { games: 2000, turns: 7, seed: 1, checkTurn: 5, opponents: 3, opponentTappedShare: 0.7 };

// how often each nonland card was cast once it was in hand, and how many turns it sat in hand although affordable:
// a card that is often affordable but rarely cast points at a pilot that values it too low (or a profile that misses
// what the card does)
function castRates(games, profiles) {
  const out = [];
  for (const p of profiles) {
    if (p.land || p.commander) continue;
    let seen = 0, cast = 0, held = 0;
    for (const g of games) {
      const inHand = g.inHandTurns?.[p.name] ?? 0, used = g.used[p.name] !== undefined;
      if (inHand || used) seen++;
      if (used) cast++;
      held += g.heldAffordable?.[p.name] ?? 0;
    }
    if (seen) out.push({ name: p.name, seen: seen / games.length, castRate: cast / seen, heldAffordable: held / seen });
  }
  return out;
}

// Options besides the game settings (DEFAULTS):
//   parallel    a runner that plays games in other threads: { from: fewest games worth it, available(), play(task, n) }
//               (Node: NODE_THREADS in src/threads/pool.js; without it every game is played in this thread)
//   timing      a function that gets one line with the time of the run (Node: console.error behind EDH_GOLDFISH_TIMING)
//   onProgress  (done, total), called every 50 games played in this thread (a browser's progress bar)
export function simulate(profiles, { config = {}, identity, archetypes = [], opponentPool = null, parallel: runner = null, timing = null, onProgress = null, ...options } = {}) {
  const o = { ...DEFAULTS, ...(config.turns ? { turns: config.turns } : {}), ...(config.engine ?? {}), ...options };
  o.checkTurn = Math.min(o.checkTurn, o.turns);
  o.goals = (config.goals ?? defaultGoals(profiles, { ...o, keyCards: config.keyCards ?? [] })).map(goal => ({ ...goal, byTurn: Math.min(goal.byTurn ?? o.checkTurn, o.turns) }));
  o.goals.forEach(goal => validateCondition(goal.when, `goal "${goal.name}"`));
  o.goalsFrom = config.goals ? 'from config.json' : 'defaults: no goals in config.json yet';
  const pilot = new Pilot(profiles, { config, identity, archetypes });
  const started = Date.now();
  o.archetypes = archetypes;
  // every game has its own random stream (seed, game number): the same game gets the same deal when the pilot changes,
  // and games can be split over worker threads without changing a single result
  let games = [];
  let logs = [];
  // (archetype modules reach the workers through archetypesUrl, their index: without it, one thread)
  const { archetypes: _, archetypesUrl, ...workerOptions } = o;
  // a full game (o.table: the other players' decks, src/engine/table.js) or a goldfish game
  const parallel = runner && o.games >= runner.from && runner.available() && (!archetypes.length || archetypesUrl)
    ? runner.play({ profiles, options: workerOptions, config, identity, archetypeIds: archetypes.map(m => m.id), archetypesUrl, opponentPool }, o.games) : null;
  if (parallel) ({ games, logs } = parallel);
  else {
    const others = o.table ? tablePilots(o.table) : null;
    for (let i = 0; i < o.games; i++) {
      const rnd = makeRng(Math.imul(o.seed, 1000003) + i);
      const { rec, logs: l } = playOne(profiles, { ...o, rnd, log: i < (o.log ?? 0) || !!o.keepLogs, opponentPool }, pilot, others);
      games.push(rec);
      if (l) logs.push(l);
      if (onProgress && ((i + 1) % 50 === 0 || i + 1 === o.games)) onProgress(i + 1, o.games);
    }
  }
  o.opponentCards = !!opponentPool?.length;
  const r = aggregate(games, o, profiles, pilot);
  // archetype modules add their own rows from the raw game records ({ id, label, values per turn })
  r.extraRows = archetypes.flatMap(m => m.reportRows?.(games, { turns: r.manaAt.length, pilot }) ?? []);
  // the time of every run (the command-line tools: EDH_GOLDFISH_TIMING=1 puts it on stderr, where a report spends its time)
  if (timing) timing(`simulate: ${o.games} games${o.opposition ? ' with opposition' : ''}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return { ...r, logs, records: o.keepLogs ? games : undefined };
}

function aggregate(games, o, profiles, pilot) {
  const N = games.length;
  const T = o.turns;
  const turns = Array.from({ length: T }, (_, i) => i + 1);
  const avg = f => games.reduce((s, g) => s + f(g), 0) / N;
  const share = f => games.filter(f).length / N;
  const by = key => turns.map(t => share(g => g[key] !== null && g[key] <= t));
  const identity = pilot.identity;
  const commander = profiles.find(p => p.commander);
  const ct = o.checkTurn;

  // how the first key card got played: cast from hand, or the card whose effect put it onto the battlefield
  const howKey = {};
  for (const g of games) {
    if (g.firstKey === null || g.firstKey > ct) continue;
    const key = g.firstKeyHow === 'cast' ? `cast from hand` : g.firstKeyHow.startsWith('cast from') ? g.firstKeyHow : `via ${g.firstKeyVia ?? g.firstKeyHow}`;
    howKey[key] = (howKey[key] ?? 0) + 1;
  }
  const used = {};
  for (const g of games) for (const [name, t] of Object.entries(g.used)) if (t <= ct) used[name] = (used[name] ?? 0) + 1;

  return {
    options: o, games: N, commander: commander?.name ?? null, identity, keyCards: [...pilot.keyCards], coverage: goldfishCoverage(profiles),
    mulligans: [0, 1, 2, 3].map(m => share(g => Math.min(3, g.mull) === m)),
    rampByT2: share(g => g.rampTurn !== null && g.rampTurn <= 2),
    rampCreatureByT2: share(g => g.rampCreatureTurn != null && g.rampCreatureTurn <= 2),
    rampOtherByT2: share(g => g.rampOtherTurn != null && g.rampOtherTurn <= 2),
    manaAt: turns.map(t => avg(g => g.manaAt[t] ?? 0)),
    mvCastAt: turns.map(t => avg(g => g.mvCastAt[t] ?? 0)),
    leftAt: turns.map(t => avg(g => g.leftAt[t] ?? 0)),
    manaAtLeast: n => share(g => (g.manaAt[ct] ?? 0) >= n),
    mana8: share(g => (g.manaAt[ct] ?? 0) >= 8),
    landsAt: turns.map(t => avg(g => g.landsAt[t] ?? 0)),
    creaturesAt: turns.map(t => avg(g => g.creaturesAt?.[t] ?? 0)),
    tokensMadeAt: turns.map(t => avg(g => g.tokensMadeAt?.[t] ?? 0)),
    extraDrawsAt: turns.map(t => avg(g => g.extraDrawsAt?.[t] ?? 0)),
    allColorsAt: turns.map(t => share(g => identity.every(c => (g.colorsAt[t] ?? []).includes(c)))),
    commanderBy: by('commanderTurn'),
    keyBy: by('firstKey'),
    notOwnedBy: by('firstNotOwned'),
    freeCastBy: by('firstFreeCast'),
    wonBy: by('wonTurn'),
    // a full game (o.table): won (first place), out of the game by each turn, life left, the average place (1-4)
    full: o.table ? {
      players: o.table.length + 1, won: share(g => g.wonTurn !== null), stillIn: share(g => g.wonTurn === null && g.lostTurn === null), place: avg(g => g.place ?? 0),
      outBy: by('lostTurn'), lifeAt: turns.map(t => avg(g => g.lifeAt?.[t] ?? (g.lostTurn != null && g.lostTurn <= t ? 0 : 40))),
      opponents: o.table.map(s => s.name),
    } : null,
    // with opposition: how often the opponents removed something of ours, and how often they wiped the board
    removedAvg: avg(g => g.removed ?? 0), wipedShare: avg(g => g.wipedTurn != null ? 1 : 0),
    damageAt: turns.map(t => avg(g => g.damageAt?.[t] ?? 0)),   // total life the opponents lost by the end of each turn
    notOwnedAvg: turns.map(t => avg(g => Object.entries(g.notOwned).filter(([k]) => +k <= t).reduce((s, [, v]) => s + v, 0))),
    stolenAvg: avg(g => g.stolen),
    screw: share(g => (g.landsAt[ct] ?? 0) < Math.min(4, ct)),
    flood: share(g => (g.handLandsAt[ct] ?? 0) >= 3),
    howKey,
    goals: o.goals.map((goal, i) => {
      const miss = {};
      for (const g of games) for (const m of g.goalMissing[i] ?? []) miss[m] = (miss[m] ?? 0) + 1;
      return { ...goal, condition: describe(goal.when), byTurnShare: turns.map(t => share(g => g.goals[i] !== null && g.goals[i] <= t)),
        missing: Object.entries(miss).sort((a, b) => b[1] - a[1]).map(([text, n]) => ({ text, share: n / N })) };
    }),
    castRates: castRates(games, profiles),
    used: Object.fromEntries(Object.entries(used).map(([k, v]) => [k, v / N])),
  };
}

