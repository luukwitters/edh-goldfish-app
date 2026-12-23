// Plays one range of games of a run (from..to), as src/threads/worker.js does for the command line. Every game has its
// own random stream (seed, game number), so a range played here gives exactly the games one thread would play.
// Used by the game workers (web/game-worker.js) and, with one worker, by web/worker.js itself.
// The task is what simulate() hands its `parallel` runner (src/engine/simulate.js): plain data that crosses to a worker.
import { playOne } from '../src/engine/table.js';
import { Pilot } from '../src/engine/pilot.js';
import { makeRng } from '../src/engine/rng.js';
import { ARCHETYPES } from '../src/archetypes/index.js';

// onProgress(played): every 25 games and at the end
export function playRange(task, from, to, onProgress = null) {
  const { profiles, options, config, identity, archetypeIds, opponentPool } = task;
  const archetypes = ARCHETYPES.filter(m => archetypeIds.includes(m.id));
  const o = { ...options, archetypes };
  const pilot = new Pilot(profiles, { config, identity, archetypes });
  const games = [];
  for (let i = from; i < to; i++) {
    const rnd = makeRng(Math.imul(o.seed, 1000003) + i);
    games.push(playOne(profiles, { ...o, rnd, log: false, opponentPool }, pilot, null).rec);
    if (onProgress && ((i + 1 - from) % 25 === 0 || i + 1 === to)) onProgress(i + 1 - from);
  }
  return games;
}
