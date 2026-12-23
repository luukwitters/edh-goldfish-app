// Deck goals: what the deck builder wants to have happened by a certain turn ("the commander cast by turn 4").
// Goals come from decks/<deck>/config.json ("goals"); without them the engine uses generic defaults.
//
// A goal: { "name": "...", "byTurn": 5, "when": <condition> }
// A condition is a predicate name, a predicate with a value, or a combination:
//   "commanderCast"                       { "manaAtLeast": 8 }
//   { "all": [cond, ...] }   { "any": [cond, ...] }   { "not": cond }
// Predicates are checked at the end of each turn; event predicates stay true once they happened.
// The predicates here work for any deck. Archetype modules (src/archetypes/) add their own with addPredicates().

const EVENTS = new Set(['commanderCast', 'keyCard', 'rampPlayed', 'castNotOwned', 'freeCast', 'won']);

export const PREDICATES = {
  // events (true from the turn they first happened)
  commanderCast: { describe: 'the commander was cast', test: g => g.rec.commanderTurn !== null },
  castNotOwned: { describe: "a card you don't own was cast or played", test: g => g.rec.firstNotOwned !== null },
  freeCast: { describe: 'a spell was cast without paying its mana cost', test: g => g.rec.firstFreeCast !== null },
  notOwnedAtLeast: { describe: n => `${n}+ cards you don't own cast or played`, test: (g, n) => Object.values(g.rec.notOwned).reduce((s, x) => s + x, 0) >= n, value: true },
  commanderCastByTurn: { describe: n => `the commander was cast by turn ${n}`, test: (g, n) => g.rec.commanderTurn !== null && g.rec.commanderTurn <= n, value: true },
  won: { describe: 'the game was won ("you win the game", or every opponent at 0 life)', test: g => g.rec.wonTurn !== null },
  damageAtLeast: { describe: n => `opponents lost ${n}+ life in total`, test: (g, n) => (g.rec.damageAt[g.turn] ?? 0) >= n, value: true },
  keyCard: { describe: 'a key card was played', test: g => g.rec.firstKey !== null },
  rampPlayed: { describe: 'a ramp card was played', test: g => g.rec.rampTurn !== null },
  // the state at the end of the turn
  commanderOnBattlefield: { describe: 'the commander is on the battlefield', test: g => g.battlefield.some(x => x.p.commander) },
  keyCardOnBattlefield: { describe: 'a key card is on the battlefield', test: g => g.battlefield.some(x => !x.temporary && g.pilot.isKey(x.p)) },
  keyCardsAtLeast: { describe: n => `${n}+ key cards on the battlefield`, test: (g, n) => new Set(g.battlefield.filter(x => g.pilot.isKey(x.p)).map(x => x.p.name)).size >= n, value: true },
  manaAtLeast: { describe: n => `${n}+ mana available this turn`, test: (g, n) => (g.rec.manaAt[g.turn] ?? 0) >= n, value: true },
  landsAtLeast: { describe: n => `${n}+ lands on the battlefield`, test: (g, n) => g.lands().length >= n, value: true },
  creaturesAtLeast: { describe: n => `${n}+ creatures on the battlefield`, test: (g, n) => g.creatures().length >= n, value: true },
  onBattlefield: { describe: names => `on the battlefield: ${[].concat(names).join(' + ')}`, test: (g, names) => [].concat(names).every(n => g.battlefield.some(x => x.p.name === n)), value: true },
  inHandOrBattlefield: { describe: names => `in hand or on the battlefield: ${[].concat(names).join(' + ')}`, test: (g, names) => [].concat(names).every(n => g.battlefield.some(x => x.p.name === n) || g.hand.some(c => c.p.name === n)), value: true },
  cast: { describe: names => `cast: ${[].concat(names).join(' or ')}`, test: (g, names) => [].concat(names).some(n => g.rec.used[n] !== undefined), value: true },
};

// Archetype modules register their own predicates: { name: { describe, test(g, value), value?, event? } }
export function addPredicates(extra) {
  for (const [name, def] of Object.entries(extra)) {
    PREDICATES[name] = def;
    if (def.event) EVENTS.add(name);
  }
}

// Throws on unknown predicates, so a typo in config.json is caught before the games run.
export function validateCondition(cond, where = 'goal') {
  if (typeof cond === 'string') { if (!PREDICATES[cond] || PREDICATES[cond].value) throw new Error(`${where}: unknown condition "${cond}" (known: ${Object.keys(PREDICATES).join(', ')})`); return; }
  if (!cond || typeof cond !== 'object') throw new Error(`${where}: condition must be a name or an object`);
  const [[key, val]] = Object.entries(cond);
  if (key === 'all' || key === 'any') { if (!Array.isArray(val)) throw new Error(`${where}: "${key}" needs a list`); val.forEach(c => validateCondition(c, where)); return; }
  if (key === 'not') return validateCondition(val, where);
  if (!PREDICATES[key]?.value) throw new Error(`${where}: unknown condition "${key}"`);
}

export function evaluate(g, cond) {
  if (typeof cond === 'string') return PREDICATES[cond].test(g);
  const [[key, val]] = Object.entries(cond);
  if (key === 'all') return val.every(c => evaluate(g, c));
  if (key === 'any') return val.some(c => evaluate(g, c));
  if (key === 'not') return !evaluate(g, val);
  return PREDICATES[key].test(g, val);
}

// The leaf conditions that are false right now (to explain a missed goal)
export function missing(g, cond) {
  if (typeof cond === 'string') return evaluate(g, cond) ? [] : [describe(cond)];
  const [[key, val]] = Object.entries(cond);
  if (key === 'all') return val.flatMap(c => missing(g, c));
  if (key === 'any') {
    if (val.some(c => evaluate(g, c))) return [];
    // simple alternatives ("spell in hand or engine or mana") are one missing thing; otherwise report the route that
    // came closest (fewest missing parts; on a tie the later, more specific one)
    if (val.every(c => typeof c === 'string' || !['all', 'any', 'not'].includes(Object.keys(c)[0]))) return [val.map(c => describe(c)).join(' or ')];
    let best = null;
    const isEvent = c => typeof c === 'string' && EVENTS.has(c);
    const routes = val.some(c => !isEvent(c)) ? val.filter(c => !isEvent(c)) : val;   // 'it already happened' explains nothing
    for (const c of routes) { const m = missing(g, c); if (!best || m.length <= best.length) best = m; }
    return best;
  }
  if (key === 'not') return evaluate(g, val) ? [`not (${describe(val)})`] : [];
  return evaluate(g, cond) ? [] : [describe(cond)];
}

export function describe(cond, nested = false) {
  if (typeof cond === 'string') return PREDICATES[cond].describe;
  const [[key, val]] = Object.entries(cond);
  const wrap = s => (nested ? `(${s})` : s);
  if (key === 'all') return wrap(val.map(c => describe(c, true)).join(' and '));
  if (key === 'any') return wrap(val.map(c => describe(c, true)).join(' or '));
  if (key === 'not') return `not ${describe(val, true)}`;
  const d = PREDICATES[key].describe;
  return typeof d === 'function' ? d(val) : d;
}

// Without goals in config.json: goals that make sense for any deck — early ramp when the deck is built for it, the
// commander on a sensible turn, and a key card by turn 5 when the key cards are known.
export function defaultGoals(profiles, { turns = 7, keyCards = [] } = {}) {
  const goals = [];
  const cheapRamp = profiles.filter(p => !p.roles.includes('land') && p.mv <= 2 && (p.mana || p.roles.includes('ramp'))).reduce((s, p) => s + p.qty, 0);
  if (cheapRamp >= 8) goals.push({ name: 'Ramp by turn 2', byTurn: 2, when: 'rampPlayed' });
  const commander = profiles.find(p => p.commander);
  if (commander) goals.push({ name: 'Commander cast', byTurn: Math.min(turns, Math.max(3, commander.mv - 1)), when: 'commanderCast' });
  if (keyCards.length) goals.push({ name: 'Key card played', byTurn: Math.min(turns, 5), when: 'keyCard' });
  return goals;
}
