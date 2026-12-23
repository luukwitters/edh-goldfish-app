// A game worker: plays one range of games of a run (web/games.js) for web/worker.js, which splits a run over several of
// these so a heavy deck uses more than one core. It holds no card data: the task carries the card profiles.
//
// in:  { task, from, to }
// out: { type: 'played', n } (every 25 games) · { type: 'games', games } · { type: 'error', message, stack }
import { playRange } from './games.js';

self.onmessage = ({ data: { task, from, to } }) => {
  try {
    const games = playRange(task, from, to, n => postMessage({ type: 'played', n }));
    postMessage({ type: 'games', games });
  } catch (e) {
    postMessage({ type: 'error', message: e.message, stack: e.stack });
  }
};
