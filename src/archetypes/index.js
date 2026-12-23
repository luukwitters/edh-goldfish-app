// Archetype modules: everything that belongs to one deck genre. The engine and the generic proposals never mention a
// genre; they get these modules passed in.
//
// A module: {
//   id, name,
//   detect(ctx) → { score, evidence, threshold }    is the deck this genre?
//   predicates                                       goal conditions (added to src/engine/goals.js)
//   pilot, setup(profiles, config)                   strategy hooks for the generic pilot (src/engine/pilot.js)
//   reportRows(games, { turns, pilot })              extra per-turn rows (read by the tests, not shown in the app)
// }
// A module applies when its score reaches its threshold, or when decks/<deck>/config.json lists it in "archetypes"
// (config wins: "archetypes": [] turns all of them off). Add a module when there is a deck of that genre to test it with.
import { addPredicates } from '../engine/goals.js';
import reanimator from './reanimator.js';

export const ARCHETYPES = [reanimator];
for (const m of ARCHETYPES) if (m.predicates) addPredicates(m.predicates);

// Returns [{ module, score, evidence, source: 'config' | 'detected' }] for the modules that apply.
export function detectArchetypes(ctx) {
  const results = ARCHETYPES.map(m => ({ module: m, ...m.detect(ctx) }));
  if (Array.isArray(ctx.config.archetypes)) {
    return results.filter(r => ctx.config.archetypes.includes(r.module.id)).map(r => ({ ...r, source: 'config' }));
  }
  return results.filter(r => r.score >= r.threshold).map(r => ({ ...r, source: 'detected' }));
}
