// How much of a deck a goldfish game can see. Every nonland card falls in one group:
//   acts      it has an effect, mana ability or land drop the engine plays
//   body      a creature whose only goldfish value is being on the battlefield (its text is about combat or keywords)
//   opponents it only does something to or with opponents (interaction, stealing, their hands and libraries)
//   unknown   the profile couldn't read what it does (❌/⚠️ without a playable effect)
const OPPONENT_SCOPES = ['interaction', 'opponents'];

export function goldfishGroup(p) {
  if (p.mana || p.effects.some(e => e.do && !['none', 'interaction'].includes(e.do))) return 'acts';
  if (p.modeled === 'none' || (p.modeled === 'partial' && !p.outOfScope.length)) return 'unknown';
  if (p.outOfScope.some(o => OPPONENT_SCOPES.includes(o.scope)) || p.roles.some(r => ['removal', 'wipe', 'counter'].includes(r))) return 'opponents';
  if (p.types.includes('Creature')) return 'body';
  return p.modeled === 'full' ? 'opponents' : 'unknown';
}

export function goldfishCoverage(profiles) {
  const groups = { acts: [], body: [], opponents: [], unknown: [] };
  for (const p of profiles) if (!p.roles.includes('land')) for (let i = 0; i < p.qty; i++) groups[goldfishGroup(p)].push(p);
  const total = Object.values(groups).reduce((s, g) => s + g.length, 0);
  return { ...groups, total, actsShare: total ? groups.acts.length / total : 0 };
}

