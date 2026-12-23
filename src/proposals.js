// The question round's generic part as plain functions (no files): the proposed answers to step 1 from a decklist, and
// the config those answers give (the app's settings, web/goldfish.js).
//
// ctx: { profiles, commander, list(cards), text(profile) } as src/deck-context.js builds it; combos: Commander
// Spellbook's complete combos for the deck (none in the app).
import { goldfishCoverage } from './profile/goldfish.js';
import { PLANS } from './deck-config.js';

const isCreature = p => p.types.includes('Creature');
const count = arr => arr.reduce((s, p) => s + p.qty, 0);

// generic signals from the decklist
export function deckSignals(ctx) {
  const nonland = ctx.profiles.filter(p => !p.roles.includes('land') && !p.commander);
  return {
    nonland,
    bigCreatures: nonland.filter(p => isCreature(p) && p.mv >= 6),
    creatures: nonland.filter(isCreature),
    tokenMakers: nonland.filter(p => p.outOfScope.some(o => o.scope === 'tokens') || /create[^.]*creature tokens?/.test(ctx.text(p))),
    theft: nonland.filter(p => /gain control of|(?:an opponent's|target opponent's|each opponent's) (?:library|hand|graveyard)|you don't own|cards? (?:an opponent owns|your opponents own)|(?:target opponent|each opponent|that player) (?:reveals|exiles)/.test(ctx.text(p))),
    equipment: nonland.filter(p => p.subtypes.includes('Equipment') || (p.subtypes.includes('Aura') && /enchanted creature (?:gets|has)/.test(ctx.text(p)))),
    counters: nonland.filter(p => /\+1\/\+1 counters?/.test(ctx.text(p))),
    interaction: nonland.filter(p => p.roles.some(r => ['removal', 'wipe', 'counter'].includes(r))),
    drain: nonland.filter(p => /each opponent loses|damage to each opponent/.test(ctx.text(p))),
    altWin: nonland.filter(p => /you win the game/.test(ctx.text(p))),
    cheapRamp: nonland.filter(p => p.mv <= 2 && (p.mana || p.roles.includes('ramp'))),
  };
}

// step 1: the proposed answers → { answers, plan, role, keyCards, start, evidence }
export function proposeAnswers(ctx, combos = []) {
  const { profiles, commander, list } = ctx;
  const signals = deckSignals(ctx);
  const { nonland } = signals;
  const plan = [];
  if (count(signals.bigCreatures) >= 6 || count(signals.counters) >= 10) plan.push('combat-big');   // big, or made big with counters
  if (count(signals.equipment) >= 8) plan.push('commander-damage');
  if (count(signals.tokenMakers) >= 8) plan.push('combat-wide');
  if (combos.length) plan.push('combo');
  if (count(signals.theft) >= 8) plan.push('theft');
  if (count(signals.drain) >= 5) plan.push('drain');
  if (count(signals.interaction) >= 12) plan.push('control');
  if (signals.altWin.length) plan.push('alt-win');
  if (!plan.length) plan.push('value');

  const commanderText = commander ? ctx.text(commander).split('\n').filter(l => !/^[a-z ,]+$/.test(l.trim()) || /\bwhenever\b|\bat the beginning\b/.test(l)).join('\n') : '';
  const engineCommander = commander && (commander.effects.some(e => e.do && e.do !== 'none') || commander.types.includes('Planeswalker')
    || /\bwhenever\b|\bat the beginning of\b|^[^.\n"]*(?:\{[^}]+\}|sacrifice|discard|exile)[^.\n"]*: |you control|spells? (?:you cast )?costs?|each (?:opponent|player)|can't/m.test(commanderText));
  const role = !commander ? null : engineCommander ? 'engine' : isCreature(commander) && commander.mv >= 5 ? 'threat' : 'colors';

  // key cards: engines, planeswalkers, big creatures, combo pieces, win-the-game cards (a proposal: the deck builder knows best)
  const comboPieces = new Set(combos.flatMap(v => v.cards));
  const MECHANICS = ['token', 'equipment', 'equipped', 'aura', 'enchanted creature', 'vehicle', 'instant', 'sorcery', 'noncreature spell',
    'artifact', 'enchantment', '+1/+1 counter', 'sacrifice', 'dies', 'graveyard', 'land enters', 'landfall', 'gain life', 'loses life',
    'treasure', 'food', 'clue', 'exile', 'copy', 'discard', 'mill', 'attacks', 'legendary', 'planeswalker', 'untap', 'cast from'];
  const cmdText = commander ? ctx.text(commander) : '';
  const cmdMechanics = MECHANICS.filter(m => cmdText.includes(m));
  // creature types the commander has or names (a tribe: "other elves you control", "dragon spells")
  const cmdTypes = commander ? [...commander.subtypes, ...profiles.flatMap(p => p.subtypes)].filter((t, i, a) => a.indexOf(t) === i
    && t.length > 2 && new RegExp(`\\b${t.toLowerCase()}s?\\b|\\b${t.toLowerCase().replace(/f$/, 've')}s\\b`).test(cmdText)) : [];
  const anchor = p => Math.min(4, 2 * cmdMechanics.filter(m => ctx.text(p).includes(m) || (m === 'equipment' && p.subtypes.includes('Equipment')) || (m === 'aura' && p.subtypes.includes('Aura'))).length)
    + (p.subtypes.some(t => cmdTypes.includes(t)) ? 3 : 0);
  const score = p => anchor(p) + (p.types.includes('Planeswalker') ? 3 : 0)
    // an engine: something that keeps giving value (small creatures with an ability count less than real engines)
    + (p.effects.some(e => ['upkeep', 'drawStep', 'mainPhase', 'landfall', 'combat', 'endStep', 'static', 'loyalty'].includes(e.when) || (e.when === 'activated' && e.do !== 'none')) && !p.mana ? (isCreature(p) && p.mv <= 3 ? 1 : 3) : 0)
    + (isCreature(p) && p.mv >= 6 ? 2 + p.mv / 10 + (plan.includes('combat-big') ? 1 : 0) : 0) + (comboPieces.has(p.name) ? 3 : 0) + (signals.altWin.includes(p) ? 4 : 0)
    + (plan.includes('theft') && signals.theft.includes(p) ? 4 + (p.types.includes('Creature') || p.types.includes('Enchantment') || p.types.includes('Artifact') ? 1 : 0) : 0);   // repeatable ones (permanents) first
  const keyCards = nonland.filter(p => !p.roles.includes('ramp') || p.types.includes('Planeswalker')).map(p => ({ p, s: score(p) })).filter(x => x.s >= 2)
    .sort((a, b) => b.s - a.s).slice(0, 8).map(x => x.p.name);

  const start = {
    rampByTurn: count(signals.cheapRamp) >= 8 ? 2 : null,
    commanderByTurn: commander && (role === 'engine' || role === 'threat') ? Math.max(3, Math.min(7, commander.mv - 1)) : null,
    keyCardByTurn: 5,
  };
  const evidence = [
    `${count(signals.creatures)} creatures (${count(signals.bigCreatures)} with mana value 6+)`,
    signals.tokenMakers.length && `${count(signals.tokenMakers)} cards that make tokens`,
    combos.length && `${combos.length} complete combos on Commander Spellbook`,
    signals.theft.length && `${count(signals.theft)} cards that use opponents' cards`,
    signals.equipment.length && `${count(signals.equipment)} equipment/auras`,
    signals.counters.length && `${count(signals.counters)} cards with +1/+1 counters`,
    `${count(signals.interaction)} interaction`,
    signals.drain.length && `${count(signals.drain)} drain/burn cards`,
    signals.altWin.length && `alternative win: ${list(signals.altWin)}`,
  ].filter(Boolean).join(', ');

  const answers = {
    answeredBy: 'proposal (step 1): not confirmed by the deck builder yet',
    winPlan: plan, commanderRole: role, keyCards, start, opponents: 3, playEarly: [],
    mulligan: { minLands: 3, maxLands: 5 }, turns: 7,
  };
  return { answers, plan, role, keyCards, start, evidence };
}

// the config from the step-1 answers (commander priority, key cards, start goals, mulligan,
// turns). The pilot reads commander, commanderByTurn, priority, keyCards, cards and mulligan; goals only steer the report.
export function startConfig(answers, commander) {
  const config = {
    answeredBy: answers.answeredBy, keyCards: answers.keyCards ?? [],
    commander: { engine: 'high', threat: 'high', payoff: 'low', colors: 'normal' }[answers.commanderRole] ?? 'normal',
    goals: [], cards: Object.fromEntries((answers.playEarly ?? []).map(n => [n, 'priority'])),
    mulligan: answers.mulligan, engine: { opponents: answers.opponents ?? 3 }, turns: answers.turns ?? 7, archetypes: [],
  };
  const s = answers.start ?? {};
  // optional answers that steer the pilot (absent in older answers.json: their config stays as it was)
  //   commanderPlay 'on-time': the commander comes first from turn start.commanderByTurn on; 'when-it-fits': it is cast
  //   when nothing better is left (a low priority) · priority 'ramp' | 'board' | 'cards': what the mana goes to first
  if (answers.commanderPlay === 'on-time' && s.commanderByTurn) config.commanderByTurn = s.commanderByTurn;
  if (answers.commanderPlay === 'when-it-fits') config.commander = 'low';
  if (['ramp', 'board', 'cards'].includes(answers.priority)) config.priority = answers.priority;
  if (s.rampByTurn) config.goals.push({ name: `Ramp by turn ${s.rampByTurn}`, byTurn: s.rampByTurn, when: 'rampPlayed' });
  // a ramp chain ("ramp on turns 2, 3 and 4"): with a land each turn, mana on turn t+1 is t+1 plus the ramps so far
  for (const [i, t] of (s.rampTurns ?? []).slice().sort((a, b) => a - b).entries()) {
    const n = t + 1 + i + 1;
    config.goals.push({ name: `${n}+ mana on turn ${t + 1} (ramped ${i + 1}×)`, byTurn: t + 1, when: { manaAtLeast: n } });
  }
  if (s.commanderByTurn && commander) config.goals.push({ name: 'Commander cast', byTurn: s.commanderByTurn, when: 'commanderCast' });
  if (s.keyCardByTurn && config.keyCards.length) config.goals.push({ name: 'Key card played', byTurn: s.keyCardByTurn, when: 'keyCard' });
  return config;
}

// the plan's own goals (combo, damage, development), added to config; returns the questions they asked (unused since the
// command-line question round was retired; the app keeps the goals)
export function planGoals(config, answers, { commander, combos = [], profiles }) {
  const plan = answers.winPlan ?? [];
  const PLANS_TEXT = PLANS;
  const s = answers.start ?? {};
  const questions = [];
  if (plan.includes('combo')) {
    questions.push({ id: 'combo', question: `Which combo do you go for, and by which turn would you like to have it together?${combos.length ? ` Commander Spellbook finds: ${combos.slice(0, 3).map(v => [...v.cards, ...v.requires].join(' + ')).join('; ')}.` : ''}`,
      why: 'The pieces become key cards, and "all pieces in hand or on the battlefield" becomes a goal.',
      proposal: combos.length ? `${[...combos[0].cards].join(' + ')} by turn 7.` : 'Please name the pieces.' });
    if (combos.length) {
      config.goals.push({ name: 'Combo assembled', byTurn: Math.min(7, config.turns), when: { inHandOrBattlefield: combos[0].cards } });
      config.keyCards = [...new Set([...config.keyCards, ...combos[0].cards])];
    }
  }
  // combat, commander damage and drains are measured (the goldfish combat step has no blockers: an upper bound)
  const damagePlans = ['drain', 'combat-big', 'combat-wide', 'commander-damage'].filter(k => plan.includes(k));
  if (damagePlans.length) {
    const by = Math.min(8, config.turns);
    questions.push({ id: 'damage', question: `The simulation counts the life the opponents lose (${damagePlans.map(k => PLANS_TEXT[k]).join(', ')}; the goal counts goldfish games without blockers, an upper bound: the report also shows it with opposition). By which turn should the three opponents together have lost how much life?`,
      why: 'A damage goal shows how fast the plan gets going; without blockers it is the best case.',
      proposal: `40+ life in total by turn ${by}.` });
    config.goals.push({ name: `Opponents lost 40+ life by turn ${by}`, byTurn: by, when: { damageAtLeast: 40 } });
  }
  const needsOpponents = ['theft', 'control'].filter(k => plan.includes(k));
  if (needsOpponents.length && goldfishCoverage(profiles).actsShare < 0.75) {
    questions.push({ id: 'development', question: `A goldfish game can't measure ${needsOpponents.map(k => PLANS_TEXT[k]).join(' or ')}. Which development goals tell you the deck is on plan instead?`,
      why: 'Without opponents the useful numbers are about getting set up: mana, the commander, key cards on the battlefield.',
      proposal: `Commander on the battlefield at the end of turn ${s.commanderByTurn ?? 5}${config.keyCards.length ? '; 2 key cards on the battlefield by turn 7' : ''}.` });
    // (only for a commander that should be out early: an engine or a threat, not a late payoff or a color source)
    if (commander && ['engine', 'threat'].includes(answers.commanderRole)) config.goals.push({ name: 'Commander on the battlefield', byTurn: s.commanderByTurn ?? 5, when: 'commanderOnBattlefield' });
    if (config.keyCards.length) config.goals.push({ name: '2 key cards on the battlefield', byTurn: Math.min(7, config.turns), when: { keyCardsAtLeast: 2 } });
  }
  return questions;
}
