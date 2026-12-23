// Archetype module: reanimator — put big creatures into the graveyard and bring them back.
// Everything specific to this genre lives here: detection, goal conditions, the pilot's strategy and its extra
// per-turn row. The engine and the generic proposals know nothing about it.
import { matchesFilter } from '../profile/filter.js';

const isReanimation = e => e.do === 'reanimate' || e.do === 'reanimateCopy';
const isCreature = p => p.types.includes('Creature');
const reanimationSpell = p => !isCreature(p) && p.effects.some(e => isReanimation(e) && e.from !== 'opponent');

// The creatures this deck wants to reanimate: config.json "reanimator": { "targets": [...] }; without one the
// noncommander creatures with mana value 5 or more.
export function reanimatorTargets(profiles, config = {}) {
  const set = config.reanimator?.targets;
  return new Set(Array.isArray(set) ? set : profiles.filter(p => isCreature(p) && !p.commander && p.mv >= 5).map(p => p.name));
}
const isTarget = (pilot, p) => pilot.state.reanimator?.targets.has(p.name) ?? false;
// how a reanimator player plays (hooks of the generic pilot, see src/engine/pilot.js)
const pilot = {
  // a 2-land hand with a cheap graveyard tutor is fine
  keepHandRoles: ['graveyard-tutor'],

  discardGain(g, c, pilot) {
    const p = c.p;
    if (isTarget(pilot, p)) {
      // the graveyard is the cheaper way to the battlefield, certainly with a reanimation spell in hand
      const canReanimate = g.hand.some(h => h !== c && reanimationSpell(h.p) && h.p.effects.some(e => isReanimation(e) && matchesFilter(e.filter, p)));
      return p.mv <= g.manaEstimate() && !canReanimate ? -5 : 30 + p.mv;
    }
    if (reanimationSpell(p)) return g.hand.some(h => h !== c && reanimationSpell(h.p)) ? -10 : -40;
    // enablers are needed while there is nothing to reanimate yet
    if (p.roles.some(r => ['loot', 'self-mill', 'graveyard-tutor'].includes(r)) && !g.gy.some(x => isTarget(pilot, x.p))) return -20;
    return undefined;
  },

  effectValue(g, e, ctx, pilot, value) {
    if (e.do === 'mill') return 2 * (typeof e.n === 'number' ? e.n : 0);
    if (e.do === 'tutor' && /graveyard/.test(e.to ?? '')) {
      const hasTarget = g.gy.some(c => isTarget(pilot, c.p));
      const canFind = g.lib.some(c => isTarget(pilot, c.p) && matchesFilter(e.filter, c.p));
      return canFind ? (hasTarget ? 12 : 45) : 0;
    }
    // "to hand instead" (graveyard too small) pulls a target out of the graveyard: not what this deck wants
    if (isReanimation(e) && e.otherwise === 'hand' && e.condition?.graveyardAtLeast && g.gy.length < e.condition.graveyardAtLeast
      && g.gy.some(c => isTarget(pilot, c.p))) return 0;
    return value;
  },

  chooseTutor(g, cands, to, pilot) {
    if (to === 'graveyard') return pilot.bestTarget(g, cands.filter(c => isTarget(pilot, c.p))) ?? pilot.bestTarget(g, cands.filter(c => isCreature(c.p)));
    if (to !== 'hand' && to !== 'top') return null;
    const lands = g.lands().length + g.hand.filter(c => c.p.land).length;
    if (lands < 4 || g.hand.some(c => reanimationSpell(c.p))) return null;
    // no reanimation in hand: a reanimation spell when there is a target, else a way to get one into the graveyard
    const hasTarget = g.gy.some(c => isTarget(pilot, c.p));
    return cands.find(c => (hasTarget ? reanimationSpell(c.p) : c.p.roles.includes('graveyard-tutor'))) ?? null;
  },

  // engines that reanimate are worth something before there is a target: the graveyard fills up
  permanentBonus(g, p) {
    let v = 0;
    if (p.effects.some(e => isReanimation(e) && ['upkeep', 'combat'].includes(e.when))) v += 25;
    if (p.effects.some(e => isReanimation(e) && e.when === 'activated')) v += 25;
    return v;
  },

  // a cast trigger that mills first and then reanimates usually finds a creature
  castBonus(g, card, pilot) {
    const p = card.p;
    const mills = p.effects.some(e => e.when === 'cast' && e.do === 'mill');
    return mills && p.effects.some(e => e.when === 'cast' && isReanimation(e)) && !g.gy.some(c => isTarget(pilot, c.p)) ? 20 : 0;
  },
};

export default {
  id: 'reanimator',
  name: 'Reanimator',
  pilot,
  // the module's own state in a game (pilot.state.reanimator)
  setup: (profiles, config) => ({ targets: reanimatorTargets(profiles, config) }),

  // goal conditions for this genre (registered with the engine's goals; see docs/question-round.md)
  predicates: {
    reanimated: { describe: 'a reanimation target was reanimated', event: true, test: g => g.rec.entries.some(e => e.how === 'reanimate' && isTarget(g.pilot, { name: e.name })) },
    targetInGraveyard: { describe: 'a reanimation target is in the graveyard', test: g => g.gy.some(c => isTarget(g.pilot, c.p)) },
    reanimationInHand: { describe: 'a reanimation spell is in hand', test: g => g.hand.some(c => reanimationSpell(c.p)) },
    reanimationEngine: {
      describe: 'a permanent that reanimates is on the battlefield',
      test: g => g.battlefield.some(x => x.p.effects.some(e => isReanimation(e) && ['activated', 'upkeep', 'combat'].includes(e.when)) || x.prepared),
    },
  },

  // extra rows for the per-turn table (the app shows them)
  reportRows(games, { turns, pilot }) {
    const targets = pilot.state.reanimator?.targets ?? new Set();
    const first = g => Math.min(...g.entries.filter(e => e.how === 'reanimate' && targets.has(e.name)).map(e => e.turn));
    const values = Array.from({ length: turns }, (_, i) => games.filter(g => first(g) <= i + 1).length / games.length);
    return [{ id: 'reanimated', label: 'Reanimation target reanimated', values }];
  },

  // How strongly does the deck look like reanimator? Returns { score, evidence }.
  detect(ctx) {
    const { profiles, list } = ctx;
    const reanimators = profiles.filter(p => !p.commander && p.effects.some(isReanimation));
    const gyTutors = profiles.filter(p => p.roles.includes('graveyard-tutor'));
    const commanderReanimates = ctx.commander?.effects.some(isReanimation);
    const score = reanimators.length + gyTutors.length + (commanderReanimates ? 3 : 0);
    const evidence = [
      `${reanimators.length} reanimation cards (${list(reanimators.slice(0, 5))}${reanimators.length > 5 ? ', …' : ''})`,
      gyTutors.length && `${gyTutors.length} graveyard tutors`,
      commanderReanimates && `the commander reanimates`,
    ].filter(Boolean).join('; ');
    return { score, evidence, threshold: 6 };
  },

};
