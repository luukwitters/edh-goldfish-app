// What the questions need from the separate games (the run's averages alone can't answer "in how many games do I have
// 5 mana on turn 4"). records: one per game, as the engine keeps them; cards: [{ name, mv, colors }]; identity: the colors.
const round = x => Math.round(x * 1000) / 1000;
export function gameStats(records, { T, commander, identity, cards }) {
  const N = records.length, turns = Array.from({ length: T }, (_, i) => i + 1), share = f => round(records.filter(f).length / N);
  const spread = key => turns.map(t => { const l = records.map(g => g[key]?.[t] ?? 0).sort((a, b) => a - b); return [0.1, 0.5, 0.9].map(q => l[Math.min(N - 1, Math.floor(q * N))]); });
  // the first turn the commander could be paid for: its full mana value and all its colors, or the turn it was cast (a
  // cheaper way to cast it counts too)
  const payable = (g, mv, colors) => turns.find(t => (g.manaAt[t] ?? 0) >= mv && colors.every(c => (g.colorsAt[t] ?? []).includes(c))) ?? 99;
  const first = g => Math.min(g.commanderTurn ?? 99, payable(g, commander.mv, identity));
  const could = commander ? records.map(first) : [];
  return {
    // manaAtLeast[n - 1][turn - 1]: the share of games with n or more mana
    manaAtLeast: Array.from({ length: 12 }, (_, n) => turns.map(t => share(g => (g.manaAt[t] ?? 0) >= n + 1))),
    mana: spread('manaAt'), draws: spread('extraDrawsAt'), creatures: spread('creaturesAt'), damage: spread('damageAt'),
    drewExtra: turns.map(t => share(g => (g.extraDrawsAt[t] ?? 0) >= 1)),
    // the share of games with at least as many lands on the battlefield as turns played: no land drop missed so far
    landDrops: turns.map(t => share(g => (g.landsAt[t] ?? 0) >= t)),
    could: turns.map(t => round(could.filter(x => x <= t).length / N)),
    // per card: the share of games it was cast or put to use by each turn (the commander's screen shows it)
    used: Object.fromEntries(cards.map(c => [c.name, turns.map(t => share(g => (g.used[c.name] ?? 99) <= t))])),
    // per card: the share of games it was in hand by each turn, drawn or in the opening hand (pure probability)
    inHand: Object.fromEntries(cards.map(c => [c.name, turns.map(t => share(g => (g.firstInHand?.[c.name] ?? 99) <= t))])),
    // per card: the share of games that could pay for it by each turn, its mana value and its colors
    canPay: Object.fromEntries(cards.map(c => { const at = records.map(g => payable(g, c.mv, c.colors ?? [])); return [c.name, turns.map(t => round(at.filter(x => x <= t).length / N))]; })),
  };
}

// Two decks played on the same seed: game k of A and game k of B start from the same random stream, so a one-card
// change leaves most games alike and the difference is measured per game. For each line of the comparison and each
// turn: { a, b, noise }, the averages of A and B (shares are averages of 0 and 1, as the app shows them) and how far
// their difference can be off by chance, 1.96 standard errors of the per-game differences (95%; the app's own noise
// line, ±98/√games, is the same rule for a single share at 50%). deck: { T, commander: { mv }, identity } for A and B.
export function compareStats(recA, recB, a, b) {
  const N = Math.min(recA.length, recB.length), T = Math.min(a.T, b.T), turns = Array.from({ length: T }, (_, i) => i + 1);
  const payable = (g, deck) => Math.min(g.commanderTurn ?? 99, turns.find(t => (g.manaAt[t] ?? 0) >= deck.commander.mv && deck.identity.every(c => (g.colorsAt[t] ?? []).includes(c))) ?? 99);
  // line → (game, turn, deck) → a number
  const LINES = {
    mana: (g, t) => g.manaAt[t] ?? 0,
    colors: (g, t, d) => +d.identity.every(c => (g.colorsAt[t] ?? []).includes(c)),
    draws: (g, t) => g.extraDrawsAt[t] ?? 0,
    pay: (g, t, d) => +(payable(g, d) <= t),
    keep: g => +(g.mull === 0),
    ramp: g => +(g.rampTurn !== null && g.rampTurn <= 2),
    drops: (g, t) => +((g.landsAt[t] ?? 0) >= t),
    creatures: (g, t) => g.creaturesAt[t] ?? 0,
    damage: (g, t) => g.damageAt[t] ?? 0,
    ...Object.fromEntries(Array.from({ length: 12 }, (_, n) => [`atLeast${n + 1}`, (g, t) => +((g.manaAt[t] ?? 0) >= n + 1)])),
  };
  const pair = (f, t) => {
    let sa = 0, sb = 0, sd = 0, sd2 = 0;
    for (let k = 0; k < N; k++) { const x = f(recA[k], t, a), y = f(recB[k], t, b), d = y - x; sa += x; sb += y; sd += d; sd2 += d * d; }
    const variance = N > 1 ? Math.max(0, (sd2 - (sd * sd) / N) / (N - 1)) : 0;
    return { a: round(sa / N), b: round(sb / N), noise: round((1.96 * Math.sqrt(variance)) / Math.sqrt(N)) };
  };
  return { games: N, turns: T, lines: Object.fromEntries(Object.entries(LINES).map(([k, f]) => [k, turns.map(t => pair(f, t))])) };
}
