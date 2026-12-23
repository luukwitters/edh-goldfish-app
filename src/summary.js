// "At a glance": a short summary of the goldfish games in plain words, for players (the app's web/goldfish.js).
// Statistics only: what the games show, no advice on what to change.

const pct = x => `${Math.round(100 * (x ?? 0))}%`;
const one = x => (x ?? 0).toFixed(1);

// sampling noise of a share at this many games: the 95% interval at 50%, in percentage points
export const noisePoints = games => 196 * Math.sqrt(0.25 / Math.max(1, games));
export const noiseLine = games => `Sampling noise: a share can differ by about ±${noisePoints(games).toFixed(1)} points between runs of ${games.toLocaleString('en')} games, so smaller differences mean nothing.`;

// { r: the goldfish result, uncertain: the deck's key cards that aren't fully simulated, [{ name, modeled }] }
export function atAGlance({ r, uncertain = [] }) {
  const T = r.manaAt.length, last = T - 1;
  // noise: one line, shown once
  const out = { development: [], opposition: [], watch: [], noise: r.games ? noiseLine(r.games) : null };
  const mana = [2, 3, 4].filter(i => i < T).map(i => `${one(r.manaAt[i])} on turn ${i + 1}`).join(', ');
  const rampGoal = r.goals.some(g => /ramp/i.test(g.name));
  out.development.push(`Mana: ${mana} on average.${rampGoal ? '' : ` Ramp by turn 2 in ${pct(r.rampByT2)} of games.`}`);
  // the deck's own goals (from the question round); "by turn N" only when the name doesn't say it already
  for (const g of r.goals.slice(0, 4)) out.development.push(`${g.name}: ${pct(g.byTurnShare[g.byTurn - 1])} of games${/turn \d/i.test(g.name) ? '' : ` by turn ${g.byTurn}`}.`);
  if (r.commander && r.commanderBy?.[Math.min(5, last)] !== undefined) out.development.push(`Commander cast by turn ${Math.min(6, T)}: ${pct(r.commanderBy[Math.min(5, last)])}.`);
  const board = [];
  if ((r.tokensMadeAt?.[last] ?? 0) >= 1) { board.push(`${one(r.tokensMadeAt[last])} tokens made`); }
  if ((r.extraDrawsAt?.[last] ?? 0) >= 1) { board.push(`${one(r.extraDrawsAt[last])} extra cards drawn`); }
  if ((r.creaturesAt?.[last] ?? 0) >= 1) { board.push(`${one(r.creaturesAt[last])} creatures on the battlefield`); }
  if (board.length) out.development.push(`By turn ${T}: ${board.join(', ')}.`);

  if ((r.damageAt?.[last] ?? 0) >= 0.5) {
    out.opposition.push(`Damage to the opponents by turn ${T}: ${one(r.damageAt[last])} when nobody interacts.`);
    if ((r.wonBy?.[last] ?? 0) > 0) out.opposition.push(`Games won by turn ${T}: ${pct(r.wonBy[last])} in goldfish.`);
  }

  if (r.screw >= 0.08) out.watch.push(`Too few lands on turn ${r.options.checkTurn} in ${pct(r.screw)} of games.`);
  if (r.flood >= 0.1) out.watch.push(`Three or more lands stuck in hand in ${pct(r.flood)} of games.`);
  if (r.mulligans?.[0] < 0.6) out.watch.push(`Only ${pct(r.mulligans[0])} of opening hands are kept.`);
  if (uncertain.length) out.watch.push(`Key cards the simulation doesn't fully play, so the numbers about them are less certain: ${uncertain.map(u => `${u.name} (${u.modeled === 'none' ? 'not simulated' : 'partly'})`).join(', ')}.`);
  return out;
}

