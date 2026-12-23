// Turns a card profile into a short description for the review table.
import { costToString } from './cost.js';
import { describeCopyMods } from './copy.js';
import { NOT_APPLICABLE } from './understanding.js';

const COLOR_WORD = { W: 'white', U: 'blue', B: 'black', R: 'red', G: 'green' };
const WHEN = {
  youCombatDamageEach: 'Each time a creature of yours deals combat damage to a player: ', youExploit: 'When a creature of yours exploits a creature: ',
  resolve: '', cast: 'On cast: ', etb: 'On ETB: ', dies: 'On death: ', upkeep: 'Each upkeep: ',
  activated: 'Activate', static: '', landTapped: 'When enchanted land is tapped: ', landfall: 'Landfall: ', drawStep: 'Each draw step: ', mainPhase: 'Each main phase: ', endStep: 'Each end step: ', combat: 'At beginning of each combat: ', cycle: 'On cycling: ', monstrous: 'When it becomes monstrous: ',
  damagesCreature: 'When it deals combat damage to a creature: ', dealtDamage: 'When it is dealt damage: ', equippedAttack: 'When the creature it is attached to attacks: ',
  attachedDies: 'When the creature it is attached to dies: ', attachedLeaves: 'When the creature it is attached to dies or is exiled: ',
  attachedCombatDamage: 'When the creature it is attached to deals combat damage to a player: ',
  attachedAnyCombatDamage: 'When the creature it is attached to deals combat damage: ', unattached: 'When it becomes unattached: ', attachedBlocked: 'When the creature it is attached to becomes blocked: ',
  turnedFaceUp: 'When turned face up: ', blocks: 'When it blocks: ', becomesBlocked: 'When it becomes blocked: ', attacksYou: 'When you are attacked: ',
  opponentUpkeep: "Each opponent's upkeep: ", opponentDraw: 'When an opponent draws: ', opponentCast: 'When an opponent casts: ',
  youCreateToken: 'When you create a token: ', youCreateTokens: 'When you create tokens: ', youCommitCrime: 'When you commit a crime: ', youRoll: 'When you roll a die: ', youRollDice: 'When you roll dice: ',
  youPlayLand: 'When you play a land: ', opponentPermanentEnters: 'When an opponent\'s permanent enters: ',
  opponentDiscard: 'When an opponent discards: ', opponentCreatureDies: "When an opponent's creature dies: ", opponentEndStep: "Each opponent's end step: ", opponentDrawStep: "Each opponent's draw step: ", opponentLosesLife: 'When an opponent loses life: ', opponentLandEnters: 'When an opponent plays a land: ', opponentUntap: "Each other player's untap step: ",
};
const whenLabel = w => WHEN[w] ?? (w.startsWith('saga:') ? `Saga chapter ${w.slice(5).toUpperCase()}: ` : `${w}: `);
const ENTRY = {
  untapped: 'untapped', tapped: 'always tapped', battle: 'tapped unless you control 2+ basic lands',
  slow: 'tapped unless you control 2+ other lands', fast: 'tapped unless you control 2 or fewer other lands', shock: 'untapped (costs life)',
};
const colors = arr => (arr || []).join('/') || '—';
const cond = e => (e.condition?.castFromGraveyard ? ' (only if cast from graveyard)' : '');

function filterText(f = {}) {
  const bits = [];
  if (f.nonlegendary) bits.push('nonlegendary');
  if (f.legendary) bits.push('legendary');
  if (f.not) bits.push(`non-${f.not[0].toUpperCase() + f.not.slice(1)}`);
  bits.push(f.type || (f.subtypes ? f.subtypes.join(' or ') : 'card'));
  if (f.maxMv !== undefined) bits.push(`with MV ≤ ${f.maxMv}`);
  if (f.maxPower !== undefined) bits.push(`with power ≤ ${f.maxPower}`);
  return bits.join(' ');
}

const FROM = { own: 'your graveyard', any: 'any graveyard', opponent: "an opponent's graveyard" };
const TO = { hand: 'hand', graveyard: 'graveyard', top: 'top of library', battlefield: 'battlefield', 'hand+graveyard': '1 to hand + 1 to graveyard' };

// a count from src/profile/amounts.js, in words
function countText(n) {
  // ("plus one", "twice ...": around the count)
  if (n.add || n.mult) return countText({ ...n, add: 0, mult: 0 }).replace(/^X \((.*)\)$/, `X (${n.mult ? `${n.mult} × ` : ''}$1${n.add ? ` ${n.add > 0 ? '+' : '-'} ${Math.abs(n.add)}` : ''})`);
  // (several types or subtypes: any of them, as matchesEvent reads them)
  const on = n.on ? [n.on.tapped ? 'tapped' : n.on.untapped ? 'untapped' : '', n.on.attacking ? 'attacking' : '', n.on.basic ? 'basic' : '', n.on.legendary ? 'legendary' : '', (n.on.types ?? []).join(n.on.allTypes ? ' ' : ' or '), (n.on.subtypes ?? []).join(' or ')].filter(Boolean).join(' ') || 'permanent' : '';
  switch (n.count) {
    case 'permanents': return `X (${n.on?.keyword ? n.on.keyword + ' ' : ''}${on}s ${n.opponents ? (n.best ? 'one opponent controls' : 'your opponents control') : n.all ? 'on the battlefield' : 'you control'}${n.withCounter ? ` with a ${n.withCounter} counter` : ''})`;
    case 'graveyard': return `X (${n.type ? n.type + ' ' : n.on ? on + ' ' : ''}cards in graveyard)`;
    case 'allGraveyards': return `X (${n.type ? n.type + ' ' : ''}cards in all graveyards)`;
    case 'moved': return `X (${n.on ? on + 's' : 'cards'} moved this way)`;
    case 'eventsThisTurn': return `X (${n.when === 'youDiscard' ? 'cards discarded' : `${n.on ? on + 's' : 'permanents'} entered`} this turn)`;
    case 'power': return `X (${n.of === 'self' ? 'its own' : n.of === 'target' ? "the target's" : n.of === 'sacrificed' ? "the sacrificed one's" : 'that'} power)`;
    case 'counters': return `X (${n.kind ?? 'all'} counters)`;
    case 'attached': return `X (${n.subtypes.join('s and ').toLowerCase()}s attached to it)`;
    case 'eventAmount': return 'that much';
    case 'x': return `X${n.halved ? ` (half, rounded ${n.halved})` : ''}`;
    case 'roll': return 'X (the result of the roll)';
    case 'loyalty': return 'X (its loyalty)';
    case 'devotion': return `X (devotion to ${(n.colors ?? []).join('')})`;
    case 'graveyardManaValues': return 'X (mana values among cards in graveyard)';
    case 'graveyardTypes': return `X (${n.permanent ? 'permanent' : 'card'} types among cards in graveyard)`;
    case 'differentPowers': return 'X (different powers among your creatures)';
    default: return { opponents: 'X (opponents)', players: 'X (players)', hand: 'X (cards in hand)', greatestPower: 'X (greatest power)', greatestToughness: 'X (greatest toughness)', spellsThisTurn: 'X (spells cast this turn)',
      attackers: 'X (attacking creatures)', toughness: 'X (toughness)', mv: n.of === 'sacrificed' ? "X (the sacrificed one's mana value)" : 'X (mana value)',
      life: 'X (your life total)', lifeGainedThisTurn: 'X (life gained this turn)', tokensThisTurn: 'X (tokens created this turn)', party: 'X (creatures in your party)',
      namedLands: 'X (differently named lands)', sharedType: 'X (most creatures sharing a type)', colors: 'X (colors among permanents)', basicLandTypes: 'X (basic land types)' }[n.count] ?? 'X';
  }
}

// conditions said after the effect ("(if you gained life this turn)")
const SAID_IF = new Set(['notEscaped', 'countAtMost', 'commanderOnBattlefield', 'monarch', 'opponentMonarch', 'noMonarch', 'thatMonarch', 'wasMonarch', 'initiative', 'dungeonCompleted', 'selfTapped', 'handAtMost', 'handAtLeast', 'lifeAtMost', 'lifeGainedAtLeast',
  'permanentLeft', 'tokenThisTurn', 'descended', 'lastTurnSpellsAtMost', 'lastTurnSpellsAtLeast', 'mainPhase', 'beforeAttackers', 'upkeep', 'enteredUntapped',
  'attackedWithAtLeast', 'opponentMoreLands', 'opponentLandsAtLeast', 'selfMonstrous', 'selfModified', 'selfEnteredThisTurn', 'selfAttackedThisTurn', 'selfAttacking',
  'enteredThisTurn', 'castThisTurn', 'attackPowerAtLeast', 'eventThisTurn', 'lifeVsOpponent', 'oppLifeAtMost', 'resolvedNth', 'resolvedAtMost', 'not', 'thatControlsMore', 'opponentControlsMore', 'rolled']);
// haste given by the same ability ("they gain haste") applies to whatever it put onto the battlefield
function effectText(e) {
  let t = baseEffectText(e);
  if (e.condition?.kicked) t += ' (if kicked)';
  if (e.condition?.notKicked) t += ' (if not kicked)';
  // (an anthem or a cost change says its condition itself: "while ...")
  if (!['anthem', 'costReduction', 'selfCostReduction', 'abilityCostReduction'].includes(e.do) && Object.keys(e.condition ?? {}).some(k => SAID_IF.has(k))) t += `${e.replacesPrevious ? ' instead' : ''} (if ${conditionText(e.condition)})`;
  // counters the same ability puts on what it put onto the battlefield, or on the creature it pumped
  if (e.counters) t += `, ${counterText(e.counters)} on it`;
  if (e.payCost?.counters) t += ` (paid by removing ${e.payCost.counters.n} ${e.payCost.counters.kind} counter${e.payCost.counters.n === 1 ? '' : 's'}${e.payCost.counters.among ? ` among your ${e.payCost.counters.among}` : ' from it'})`;
  if (e.on?.atLeast) t += ` (with ${e.on.atLeast}+ attackers)`;
  if (e.attach) t += e.attach === 'chosen' ? ', then attach an Equipment of yours to it' : ', then attach this to it';
  // "unless that player pays {1}" (an opponent's moment)
  if (e.tax === 'tapIt') t += ' unless that player taps it';
  else if (e.tax !== undefined) t += ` unless that player pays ${typeof e.tax === 'number' ? `{${e.tax}}` : countText(e.tax)}`;
  if (e.on?.nth && e.when?.startsWith('opponent')) t += ` (their ${['', 'first', 'second', 'third'][e.on.nth]} each turn)`;
  return e.haste ? `${t}, with haste` : t;
}
const counterText = c => (typeof c.n === 'object' ? `${countText(c.n)} ${c.kind} counters` : `${c.n} ${c.kind} counter${c.n === 1 ? '' : 's'}`);

// a zone move by another player or by several (effects.js move, who): "each opponent mills 3", "target player draws 1"
const WHO_TEXT = { each: 'each player', opponents: 'each opponent', opponent: 'target opponent', target: 'target player', that: 'that player', defender: 'defending player' };
const MOVE_VERB = { draw: 'draws', discard: 'discards', mill: 'mills', putBack: 'puts back' };
const ZONE_TEXT = { hand: 'hand', battlefield: 'the battlefield', libraryTop: 'the top of the library', libraryBottom: 'the bottom of the library', library: 'the library (shuffled)', graveyard: 'the graveyard', exile: 'exile' };
// amounts that depend on the player (effects.js move)
const PLAYER_N = { thatMany: e => `that many${e.plus ? ` ${e.plus > 0 ? '+' : '-'} ${Math.abs(e.plus)}` : ''}`, mostDiscarded: () => 'the most discarded', discarded: () => 'as many as they discarded' };
function moveText(e) {
  const who = WHO_TEXT[e.who] ?? 'you';
  if (MOVE_VERB[e.do]) return `${who} ${MOVE_VERB[e.do]} ${e.n === 'hand' ? 'their hand' : PLAYER_N[e.n] ? PLAYER_N[e.n](e) : e.n}${e.random ? ' at random' : ''}`;
  const what = e.n === 'all' ? `all ${filterText(e.what)} cards` : `${e.n ?? 1} ${filterText(e.what)}`;
  return `${who}: ${what} from ${e.from === 'graveyard' ? 'their graveyard' : e.from === 'library' ? 'their library' : e.from === 'hand' ? 'their hand' : e.from} to ${ZONE_TEXT[e.to] ?? e.to}`;
}

function baseEffectText(e) {
  if (e.n && typeof e.n === 'object') e = { ...e, n: countText(e.n) };
  if (e.who && WHO_TEXT[e.who] && (MOVE_VERB[e.do] || (e.do === 'move' && !e.self && !e.of)) && !(e.do === 'mill' && e.who === 'each')) return moveText(e) + cond(e);
  switch (e.do) {
    case 'draw': return `draw ${e.n}${cond(e)}`;
    case 'gainLife': return e.who && WHO_TEXT[e.who] ? `${WHO_TEXT[e.who]} gains ${e.n ?? 1} life` : `gain ${e.n ?? 1} life`;
    case 'loseLife': return `lose ${e.n ?? 1} life${cond(e)}`;
    case 'sacrificeSubject': return 'sacrifice the creature it left';
    case 'equipGrant': return `your Equipment have equip ${e.subtype ? e.subtype + ' ' : ''}${costToString(e.cost)}`;
    case 'removeCounter': return `remove ${e.n === 'all' ? 'all' : e.n} ${e.kind} counter${e.n === 1 ? '' : 's'} from it${e.orSacrifice ? ' (none: sacrifice it)' : ''}`;
    case 'timeCounters': {
      const n = typeof e.n === 'object' ? 'that many' : e.n;
      const where = e.scope === 'each' ? 'each permanent and suspended card' : e.scope === 'own' ? 'a suspended card of yours' : 'a permanent or suspended card';
      return `${e.op} ${n} time counter${n === 1 ? '' : 's'} ${e.op === 'remove' ? 'from' : 'on'} ${where}`;
    }
    case 'timeTravel': return `time travel${e.n > 1 ? ` ×${e.n}` : ''}`;
    case 'addCounter': return e.to === 'subject' ? `put ${counterText({ kind: e.kind, n: e.n })} on that permanent` : e.to === 'attached' ? `put ${counterText({ kind: e.kind, n: e.n })} on the creature it is attached to` : 'addCounter';
    case 'pump': {
      const what = [e.power || e.toughness ? `+${e.power}/${(e.toughness ?? 0) < 0 ? '' : '+'}${e.toughness ?? 0}${e.per ? ` per ${countText(e.per)}` : ''}` : '', e.keywords?.length ? e.keywords.join(', ') : ''].filter(Boolean).join(' and ');
      const t = e.team, team = t ? `your ${t.another ? 'other ' : ''}${t.attacking ? 'attacking ' : ''}${[...(t.notSubtypes ?? []).map(s => `non-${s}`), ...(t.subtypes ?? []), ...(t.types ?? [])].join(' ').replace(/f$/, 've').replace(/(?<=.)$/, 's') || 'creatures'}` : 'your creatures';
      const w = e.which, one = w ? [w.legendary ? 'legendary' : '', w.multicolored ? 'multicolored' : '', w.colorless ? 'colorless' : '', w.nontoken ? 'nontoken' : '',
        (w.colors ?? []).map(c => COLOR_WORD[c]).join(' or '), ...(w.notSubtypes ?? []).map(s => `non-${s}`), (w.subtypes ?? []).join(' or '), (w.types ?? []).join(' ')].filter(Boolean).join(' ') : 'creature';
      return `${what} this turn (${e.who === 'self' ? 'itself' : e.who === 'all' ? team : e.who === 'subject' ? 'that creature' : e.count > 1 ? `${e.count > 9 ? 'any number of' : `up to ${e.count}`} ${one}s` : `one ${e.another ? 'other ' : ''}${one}`})`;
    }
    case 'anthem': return `${[e.power || e.toughness ? `+${e.power}/+${e.toughness ?? e.power}${e.per ? ` per ${countText(e.per)}` : ''}` : '', e.keywords?.length ? e.keywords.map(k => (k === 'unblockable' ? "can't be blocked" : k)).join(', ') : ''].filter(Boolean).join(' and ')} for ${e.on?.self ? 'itself' : `${e.on?.everyone ? 'all ' : ''}${e.on?.another ? 'other ' : ''}${e.on?.attacking ? 'attacking ' : ''}${e.on?.tapped ? 'tapped ' : ''}${e.on?.untapped ? 'untapped ' : ''}${[e.on?.token ? 'token' : '', ...(e.on?.colors ?? []).map(c => COLOR_WORD[c]), ...(e.on?.notSubtypes ?? []).map(s => `non-${s}`), e.on?.legendary ? 'legendary' : '', e.on?.commander ? 'commander' : '', ...(e.on?.subtypes ?? []), ...(e.on?.types ?? [])].filter(Boolean).join(' ') || 'creatures'}${e.on?.everyone ? '' : e.on?.theirs ? ' your opponents control' : ' you control'}${e.on?.chosenType ? ' of the chosen type' : ''}${e.on?.chosenColor ? ' of the chosen color' : ''}${e.on?.keyword ? ` with ${e.on.keyword}` : ''}${e.on?.counter ? ` with ${e.on.counter === 'any' ? 'counters' : `a ${e.on.counter} counter`} on them` : ''}`}${e.condition ? ` while ${conditionText(e.condition)}` : ''}`;
    case 'lifeMod': return e.factor ? `life gained ×${e.factor}` : `life gained +${e.plus}`;
    case 'damageMod': return `damage ${e.factor ? `×${e.factor}` : `+${e.plus}`} (${e.by === 'yours' ? 'your sources' : 'any source'}${e.to === 'opponents' ? ', to opponents' : ''})`;
    case 'graveyardReplace': return `cards that would go to ${e.who === 'opponents' ? "an opponent's" : 'a'} graveyard: exiled instead`;
    case 'preventDamage': return `prevent ${e.n === 'all' ? 'all' : `the next ${e.n}`} damage to ${{ self: 'itself', you: 'you', any: 'any target', creature: 'a creature', creatures: 'your creatures' }[e.to]} this turn`;
    case 'preventNext': return `prevent the next damage from a ${e.colors ? `${e.colors[0]} ` : ''}source to you`;
    case 'preventGain': return 'gain the life prevented';
    case 'exploit': return 'exploit';
    case 'evolve': return 'evolve';
    case 'mentor': return 'mentor';
    case 'training': return 'training';
    case 'riot': return 'riot';
    case 'returnTransformed': return 'returns transformed';
    case 'returnFront': return 'leaves and returns front face up';
    case 'manifest': return e.dread ? 'manifest dread' : 'manifest';
    case 'copyOf': return `${e.who === 'self' ? 'it' : 'a creature'} becomes a copy of ${e.of === 'subject' ? 'that permanent' : `the best ${filterText(e.filter ?? { type: 'creature' })}`}${e.from === 'graveyard' ? ' card in a graveyard' : ''}${e.eot ? ' until end of turn' : ''}${describeCopyMods(e.mods)}`;
    case 'returnWithCounter': return e.kind === '-1/-1' ? 'persist' : 'undying';
    case 'moveCounters': return e.filter?.type === 'artifact' ? 'modular: counters to an artifact creature' : `move ${e.remove ? `${e.n} ${e.kind} counter${e.n === 1 ? '' : 's'}` : 'its counters'} onto your best creature`;
    case 'doubleCounters': return `double ${e.kind ? `the ${e.kind} counters` : 'each kind of counter'} on ${e.target === 'self' ? 'it' : e.target === 'best' ? (e.count > 1 ? `your best ${e.count > 9 ? '' : `${e.count} `}permanents` : 'your best permanent') : 'each creature you control'}`;
    case 'playerCounter': return `you get ${counterText(e)}`;
    case 'countersOrTokens': return `${counterText({ kind: '+1/+1', n: e.n })} on ${e.to === 'subject' ? 'that creature' : 'it'}, or ${e.tokens ? `a ${e.n}/${e.n}` : e.n} ${e.token.name}${e.tokens || e.n === 1 ? '' : 's'}`;
    case 'putCounters': {
      const o = e.which ?? {};
      const state = `${e.attacking ? 'attacking ' : ''}`, since = e.entered ? ' that entered this turn' : '';
      const what = e.which ? [o.another ? 'other' : '', o.legendary ? 'legendary' : '', o.colorless ? 'colorless' : '', o.token ? 'token' : '', o.nontoken ? 'nontoken' : '',
        ...(o.colors ?? []), ...(o.subtypes ?? []), (o.types ?? []).join(o.allTypes ? ' ' : ' or ')].filter(Boolean).join(' ') || 'permanent' : e.filter?.type ?? 'permanent';
      return `${typeof e.n === 'object' ? countText(e.n) : e.n} ${e.kind} counter${e.n === 1 ? '' : 's'} ${e.distribute ? 'divided among' : 'on'} ${e.target === 'each' ? `each ${state}${what}` : e.target === 'least' ? `your ${what} with the least toughness` : e.count || e.distribute ? `your best ${!e.count || e.count > 9 ? '' : `${typeof e.count === 'object' ? countText(e.count) : e.count} `}${state}${what}s` : `your best ${state}${what}`}${since}`
        + (e.untap ? ', untapped' : '') + (e.gains?.length || e.haste ? `; ${e.target === 'each' || e.count ? 'they gain' : 'it gains'} ${[...(e.gains ?? []), ...(e.haste ? ['haste'] : [])].join(', ')} until end of turn` : '');
    }
    case 'amass': return `amass ${e.n}`;
    case 'explore': return 'explore';
    case 'adapt': return `adapt ${e.n}`;
    case 'monstrosity': return `monstrosity ${e.n}`;
    case 'layer': return `${e.who === 'self' ? 'it' : `target ${e.filter?.type ?? 'permanent'}`} becomes ${e.power !== undefined ? `a ${e.power}/${e.toughness} ` : ''}${[...e.subtypes, e.creature ? 'creature' : ''].filter(Boolean).join(' ')}${e.keywords.length ? ` with ${e.keywords.join(', ')}` : ''}${e.gives ? `, and when it attacks: ${e.gives.map(effectText).join(', ')}` : ''}${e.eot ? ' until end of turn' : ''}`;
    case 'dieReplace': return `${e.who === 'self' ? 'it' : e.who === 'opponents' ? "opponents' creatures" : 'creatures'} would die: exiled instead${e.then ? ' (and more)' : ''}`;
    case 'shield': return `${e.grants.join(' and ')} until end of turn for ${e.scope === 'enchanted' ? 'the enchanted creature' : e.scope === 'all' ? `your ${e.filter.type}s` : `${e.another ? 'another ' : ''}${e.filter.type} you control`} (in response to removal)`;
    case 'regenerate': return `regeneration shield (${e.who === 'self' ? 'itself' : 'one creature'})`;
    case 'fog': return 'prevent combat damage this turn';
    // "white spells you cast cost {1} less", "noncreature spells (every player's) cost {1} more", "the first creature spell
    // you cast each turn costs {2} less", "... {1} less per +1/+1 counter on it"
    case 'costReduction': {
      const o = e.on ?? {};
      const kind = [o.legendary ? 'legendary' : '', o.historic ? 'historic' : '', o.multicolored ? 'multicolored' : '', o.colorless ? 'colorless' : '',
        (o.colors ?? []).map(c => COLOR_WORD[c]).join(' or '), (o.not ?? []).map(t => `non${t}`).join(' '),
        [...(o.subtypes ?? []), ...(o.types ?? [])].join(o.allTypes ? ' ' : ' or ')].filter(Boolean).join(' ');
      const quality = [o.chosenType ? 'of the chosen type' : '', o.minMv !== undefined ? `with mana value ${o.minMv} or more` : '', o.maxMv !== undefined ? `with mana value ${o.maxMv} or less` : '',
        o.minPower !== undefined ? `with power ${o.minPower} or more` : '', o.keyword ? `with ${o.keyword}` : ''].filter(Boolean).join(' ');
      const whose = { you: 'you cast', opponents: 'your opponents cast', each: "(every player's)" }[e.whose ?? 'you'];
      const from = { notHand: 'from anywhere but your hand', graveyard: 'from your graveyard', exile: 'from exile', graveyardOrExile: 'from your graveyard or exile' }[e.from] ?? '';
      const one = e.nth || e.next;
      const what = `${e.next ? 'the next ' : e.nth ? `the ${['', 'first', 'second', 'third'][e.nth]} ` : ''}${kind ? `${kind} ` : ''}spell${one ? '' : 's'} ${whose}${quality ? ` ${quality}` : ''}${from ? ` ${from}` : ''}${e.nth ? ' each turn' : e.until ? ' this turn' : ''}`;
      const mana = `${e.n ? `{${e.n}}` : ''}${Object.entries(e.pips ?? {}).map(([c, k]) => `{${c}}`.repeat(k)).join('')}`;
      return `${what} cost${one ? 's' : ''} ${mana} ${e.more ? 'more' : 'less'}${e.spec ? ` per ${countText(e.spec)}` : ''}${e.condition ? ` while ${conditionText(e.condition)}` : ''}${e.notCasterTurn ? " except in its caster's turn" : ''}`;
    }
    // "your opponents can't cast spells during your turn", "each player can't cast more than one spell each turn"
    case 'targetTax': return `opponents' spells that target it cost ${e.n ? `{${e.n}}` : `${e.life} life`} more`;
    case 'cantCast': {
      const who = { opponents: 'your opponents', each: 'players', you: 'you', target: 'one opponent' }[e.who];
      const o = e.on ?? {};
      const kind = [(o.not ?? []).map(t => `non${t}`).join(' '), (o.colors ?? []).map(c => COLOR_WORD[c]).join(' or '), [...(o.subtypes ?? []), ...(o.types ?? [])].join(' or ')].filter(Boolean).join(' ');
      const what = e.sorcery ? 'cast spells only as a sorcery' : e.ownTurn ? 'cast spells only in their own turn'
        : `can't cast ${e.limit ? 'more than one ' : ''}${kind ? `${kind} ` : ''}spell${e.limit ? ' each turn' : 's'}${e.from === 'notHand' ? ' from anywhere but their hand' : e.from ? ` from ${e.from.join(' or ')}` : ''}`
          + `${e.abilities ? ` or activate abilities of ${e.abilities.map(t => `${t}s`).join(', ').replace(/, (?=[^,]+$)/, ', or ')}` : ''}`;
      return `${who} ${what}${e.condition ? ` while ${conditionText(e.condition)}` : ''}${e.until === 'endOfTurn' ? ' this turn' : e.until === 'yourNextTurn' ? ' until your next turn' : ''}`;
    }
    // its own cost: "{1} less per X (creatures on the battlefield)", or "{X} less" for a count with no n
    case 'selfCostReduction': return e.condition ? `costs ${e.n ? `{${e.n}}` : ''}${Object.entries(e.pips ?? {}).map(([c, k]) => `{${c}}`.repeat(k)).join('')} less to cast while ${conditionText(e.condition)}`
      : `costs ${e.n ? `{${e.n}} less per ${countText(e.spec)}` : `${countText(e.spec)} less`} to cast`;
    case 'abilityCostReduction': {
      if (e.self) return `this ability costs ${e.condition ? `{${e.n}} less while ${conditionText(e.condition)}` : e.n ? `{${e.n}} less per ${countText(e.spec)}` : `${countText(e.spec)} less`}`;
      const of = [...(e.on?.subtypes ?? []), ...(e.on?.types ?? [])].join(' or ');
      return `activated abilities${of ? ` of ${of}s you control` : ''} cost {${e.n}} less to activate`;
    }
    case 'attackTax': return `attack tax {${e.n}} per creature${e.untapped ? ' (while untapped)' : ''}`;
    case 'drain': return `${typeof e.n === 'number' ? e.n : e.n && typeof e.n === 'object' ? countText(e.n) : e.n ?? 1} damage/life loss to ${e.who === 'each' ? 'each opponent' : e.who === 'others' ? 'each other opponent' : e.who === 'that' ? 'that opponent' : e.who === 'defender' ? 'the player attacked' : e.orCreature ? 'any target (an opponent or a creature)' : 'an opponent'}${cond(e)}${e.condition?.thatHandAtMost !== undefined || e.condition?.thatHandAtLeast !== undefined ? ` if ${conditionText(e.condition)}` : ''}`;
    case 'discard': return (e.n === 'hand' ? 'discard your hand' : e.asCost ? `discard ${e.n} (as cost)` : `discard ${e.n}`) + cond(e);
    case 'mill': return e.who === 'each' ? `each player mills ${e.n}` : `mill ${e.n}`;
    case 'surveil': return `surveil ${e.n}`;
    case 'scry': return `scry ${e.n}`;
    case 'rollDie': return `roll ${e.dice ?? 'a'} d${e.sides}`;
    case 'tokenReplace': return `${e.creatures ? 'creature ' : ''}tokens you would create are ${e.token.name} ${e.token.power}/${e.token.toughness} instead`;
    case 'grantAbility': return `${onText(e.on)}s you control have "${[...new Set(e.gives.map(f => f.when))].join(', ')}: ${e.gives.map(effectText).join(', ')}"`;
    case 'treasure': return e.n === 'variable' ? 'treasures (variable amount)' : `${e.n}${e.tapped ? ' tapped' : ''} treasure${e.n > 1 ? 's' : ''}`;
    case 'blinkSelf': return 'exiles itself and returns at the next end step';
    case 'copySelf': return `becomes a copy of a ${filterText(e.filter)} in a graveyard${e.until ? ' until your next turn' : ''}`;
    case 'prepared': return `when prepared: cast a copy of ${e.spell} for ${costToString(e.cost)}`;
    case 'untapLands': return `untap ${e.n} lands`;
    case 'untapYours': return e.on?.self ? 'untap it' : 'untap your matching permanents';
    case 'landManaBonus': return `enchanted land makes +${e.amount} ${colors(e.produces)}`;
    case 'none': return 'effect not simulated';
    case 'investigate': return `investigate ${e.n} (Clue: {2}, sacrifice: draw)`;
    case 'dig': {
      const look = typeof e.look === 'object' ? 'X (a count)' : e.look;
      const pick = k => `${k.optional ? 'may take' : 'take'} ${k.take === 'half' ? 'a pile (about half)' : k.take}${k.filter?.type ? ` ${k.filter.type}` : ''}${k.filter?.subtypes ? ` ${k.filter.subtypes.join('/')}` : ''}${k.filter?.chosenType ? ' of the chosen type' : ''} → ${k.to ?? 'hand'}${k.tapped ? ' tapped' : ''}`;
      return `look at top ${e.n ?? look}, ${[e, ...(e.also ?? [])].map(pick).join(', ')}, rest → ${e.rest ?? 'bottom'}`;
    }
    case 'digLand': return `look at top ${e.look}, may put a land onto the battlefield${e.tapped ? ' (tapped)' : ''}`;
    case 'impulse': return `exile top ${e.n}, may ${e.castOnly ? 'cast' : 'play'}${e.what ? ` (${[...(e.what.not ?? []).map(t => `non${t}`), ...(e.what.subtypes ?? []), ...(e.what.types ?? [])].join(' ')})` : ''}${e.free ? ' free' : ''} ${e.until === 'nextTurn' ? 'until end of next turn' : 'this turn'}`;
    case 'opponentCards': {
      const whose = e.who === 'each' ? "each opponent's" : e.who === 'that' ? "that player's" : e.who === 'all' ? "each player's" : e.who === 'any' ? (e.zone === 'exile' ? "the opponents' cards in" : 'any') : "an opponent's";
      const zone = e.zone ?? 'library';
      const what = zone !== 'library' ? `from ${whose} ${zone}` : e.revealUntil ? `from ${whose} library until ${/^[aeiou]/.test(e.filter?.type ?? '') ? 'an' : 'a'} ${e.filter?.type ?? 'nonland'} card`
        : e.total ? `from ${whose} library until mana value ${e.total}` : `top ${e.look ?? 1} of ${whose} library`;
      const card = e.filter && Object.keys(e.filter).length ? filterText(e.filter) : 'card';
      if (e.to === 'battlefield') return `put ${e.keep === 'all' ? 'all' : e.keep ?? 1} ${card} ${what} onto the battlefield${e.chooser === 'they' ? ' (they choose)' : ''}`;
      if (zone === 'hand' && e.chooser && !e.keep) {
        const n = e.pick ?? 1;
        const by = e.chooser === 'you' ? 'you choose' : e.chooser === 'they' ? 'they choose' : 'at random';
        const card = `${n === 1 ? '' : `${n} `}${e.filter && Object.keys(e.filter).length ? filterText(e.filter) : 'card'}${n === 1 ? '' : 's'}`;
        const to = { graveyard: 'that player discards', exile: 'exiled', bottom: 'to the bottom of their library', top: 'on top of their library', library: 'shuffled into their library' }[e.to];
        return `${card} ${what} (${by}): ${to}${e.redraw ? ', then they draw' : ''}`;
      }
      if (e.keep === 0) return `exile ${what}`;
      const until = { now: 'now', thisTurn: 'this turn', nextTurn: 'until end of next turn', always: 'while exiled' }[e.until] ?? 'while exiled';
      const among = zone === 'hand' && e.chooser === 'they' ? ` (of ${e.pick ?? 1} they choose)` : '';
      const theirs = zone === 'hand' && e.chooser === 'they' && e.to === 'exile' ? ' (the card they exile)' : '';
      return `take ${e.keep === 'all' ? 'all' : e.keep ?? 1} ${['library', 'hand'].includes(zone) ? '' : `${card} `}${what}${among}${theirs}, may ${e.play ? 'play' : 'cast'} ${until}${e.free ? ' free' : ''}${e.maxMv !== undefined ? ` (mana value ${e.maxMv} or less)` : ''}${e.anyMana ? ' (any mana)' : ''}${e.exileAfter ? ', then exiled' : ''}${e.redraw ? ', they draw as many' : ''}`;
    }
    case 'notOwnedMana': return `+${e.amount} mana only for spells you don't own`;
    case 'freeCast': case 'copyCast': case 'freeSpells': case 'exileSaved': case 'turnTrigger': return freeCastText(e);
    case 'freeCastExiled': return 'cast one of the cards exiled with it free this turn';
    case 'castFromGraveyard': return `cast a ${filterText(e.filter)} from your graveyard${e.oncePerTurn ? ' (once per turn)' : ''}`;
    case 'sacrifice': return `sacrifice a ${e.what}${e.asCost ? ' (as cost)' : ''}`;
    case 'addMana': {
      if (e.special === 'opponentsTappedLands') return "R for each tapped land your opponents control";
      const thr = e.condition?.graveyardAtLeast ? ` instead with ${e.condition.graveyardAtLeast}+ cards in graveyard` : '';
      return `+${e.amount} mana (${colors(e.produces)})${thr}`;
    }
    case 'fetchBasic': {
      const what = e.landTypes ? `${e.anyLandWithType ? 'land' : 'basic'} with type ${e.landTypes.join('/')}` : 'basic land';
      if (e.toHand) return `${e.n}× ${what}: 1 onto the battlefield (tapped), 1 to hand`;
      return `${e.n}× ${what} onto the battlefield${e.tapped ? ' (tapped)' : ' (untapped)'}`;
    }
    case 'putBack': return `put ${e.n} cards from hand on top of library`;
    case 'extraLand': return `${e.n} extra land drop each turn`;
    case 'noMaxHandSize': return 'no maximum hand size';
    case 'monarch': return e.who === 'opponent' ? 'an opponent becomes the monarch' : 'you become the monarch';
    case 'noMonarchThisTurn': return "you can't become the monarch this turn";
    case 'initiative': return 'take the initiative (venture into Undercity)';
    case 'venture': return 'venture into the dungeon';
    case 'tutor': return `search ${e.n} ${filterText(e.filter)} → ${TO[e.to] ?? e.to}`;
    case 'createToken': return `create ${e.n} ${e.token.name.replace(/ Token$/, '')}${e.size ? ` with size ${typeof e.size === 'object' ? countText(e.size) : e.size}` : e.token.power !== undefined ? ` ${e.token.power}/${e.token.toughness}` : ''} token${e.n === 1 ? '' : 's'}${e.who === 'each' ? ' for each player' : ''}${e.attacking ? ' (tapped and attacking)' : e.tapped ? ' (tapped)' : ''}`;
    case 'createTokenCopy': return `${e.n && e.n !== 1 ? `${e.n} ` : ''}${e.tapped ? 'tapped ' : ''}token cop${e.n && e.n !== 1 ? 'ies' : 'y'} of ${{ self: 'itself', card: 'itself', subject: 'that permanent', bestToken: 'your best token', attached: 'the creature it is attached to' }[e.of] ?? (e.of === 'each' ? `each ${filterText(e.filter)}${e.filter.token ? ' token' : ''}${e.whose === 'opponent' ? ' one opponent controls' : ' you control'}` : null) ?? `the best ${filterText(e.filter)}${e.whose === 'opponent' ? ' an opponent controls' : e.whose === 'you' ? ' you control' : ''}`}${describeCopyMods(e.mods)}${e.sticks === false ? ', temporary' : ''}`;
    case 'reanimate': {
      let t = e.all ? 'return all creatures from graveyards' : `reanimate ${filterText(e.filter)} from ${FROM[e.from] ?? e.from}`;
      if (e.condition?.graveyardAtLeast) t += ` (only with ${e.condition.graveyardAtLeast}+ cards in graveyard, otherwise to hand)`;
      if (e.sticks === false) t += ', temporary';
      if (e.symmetric) t += ', symmetric';
      if (e.aura) t += ' (aura)';
      return t;
    }
    case 'reanimateCopy': return `token copy of ${filterText(e.filter)} from ${FROM[e.from] ?? e.from}${describeCopyMods(e.mods)}${e.sticks === false ? ', temporary' : ''}`;
    case 'attach': {
      const what = e.what === 'self' ? 'attach it' : e.what === 'subject' ? 'attach that Equipment' : e.n === 'all' ? `attach any number of your ${e.equipment?.subtypes?.includes('aura') ? 'Auras and Equipment' : 'Equipment'}` : 'attach an Equipment of yours';
      const to = e.to === 'self' ? 'to itself' : e.to === 'subject' ? 'to that creature' : `to ${e.which?.legendary ? 'a legendary creature' : e.which?.subtypes ? `a ${e.which.subtypes.join('/')}` : 'a creature'} of yours`;
      return `${what} ${to}${e.upTo ? ' (if better)' : ''}`;
    }
    case 'grantHaste': return e.self ? 'haste for itself' : e.subject ? 'it gains haste' : `haste for ${e.one ? 'one creature' : e.on?.subtypes ? `${e.on.subtypes.join('/')}s you control` : e.filter?.subtypes ? `${e.filter.subtypes.join('/')} creatures` : 'creatures'}`;
    case 'gainControl': return `gain control of ${e.all === 'one' ? 'every one of an' : e.all === 'each' ? 'every one of each' : e.n === 'X' ? 'X of' : e.n > 1 ? `up to ${e.n} of` : 'an'} opponent's ${filterText({ type: 'permanent', ...e.filter })}${e.until === 'eot' ? ' until end of turn' : e.until === 'nextTurn' ? ' until the end of your next turn' : e.while === 'source' ? ' while you keep this' : e.while === 'tapped' ? ' while this stays tapped' : e.sticks === false ? ', sacrificed at the next end step' : ''}${e.untap ? ', untapped' : ''}`;
    case 'exchangeControl': return `exchange control of ${e.give === 'self' ? 'this' : `your least useful ${filterText({ type: 'permanent', ...e.give.filter })}`} and an opponent's best ${filterText({ type: 'permanent', ...e.filter })}${e.share ? ' of the same type' : ''}`;
    case 'giveControl': return e.what === 'self' ? 'an opponent gains control of it' : e.what === 'allOther' ? 'an opponent gains control of all your other permanents' : `an opponent gains control of ${e.upTo ? 'up to ' : ''}${e.n > 1 ? e.n : 'one'} of your ${filterText({ type: 'permanent', ...e.filter })}`;
    case 'ownersControl': return `${e.who === 'each' ? 'each player gains' : 'gain'} control of all ${filterText({ type: 'permanent', ...e.filter })}s ${e.who === 'each' ? 'they' : 'you'} own`;
    case 'regrow': return `${filterText(e.filter)} back to hand`;
    case 'enterAsCopy': return `enters as a copy of the best ${filterText(e.filter)}${e.from === 'graveyard' ? ' card in a graveyard' : e.whose === 'you' ? ' you control' : e.whose === 'opponent' ? ' an opponent controls' : ''}${describeCopyMods(e.mods)}`;
    case 'copySpell': return `copy that spell${e.n === 'spellsBefore' ? ' for each spell cast before it this turn' : typeof e.n === 'number' && e.n > 1 ? ` ${e.n} times` : ''}${describeCopyMods(e.mods)}`;
    case 'copyTarget': return `copy one of your ${(e.on ?? ['instant', 'sorcery']).join(' or ').toLowerCase()} spells${e.n > 1 ? ' twice' : ''}`;
    case 'interaction': return e.interact ? `at the table: ${interactText(e.interact, e.when)} (not counted in goldfish)` : e.what === 'wipe' ? 'board wipe (not counted in goldfish)' : 'removal/interaction (not counted in goldfish)';
    case 'playFromGraveyard': case 'graveyardPermission': return graveyardText(e);
    case 'graveyardExileTurn': return 'cards that would go to your graveyard this turn are exiled';
    case 'move':
      if (e.self && e.from === 'graveyard') return `return it from your graveyard to ${e.to === 'hand' ? 'your hand' : 'the battlefield'}${e.counters ? ` with ${e.counters.n} ${e.counters.kind} counter${e.counters.n > 1 ? 's' : ''}` : ''}${e.payCost ? ` (pay ${costToString(e.payCost)})` : ''}`;
      return e.of === 'attached' ? `return the creature it was attached to ${e.to === 'battlefield' ? 'to the battlefield' : `to ${e.to}`}` : e.do;
    default: return e.do;
  }
}

// a condition object (conditions.js) in words, for the land entry rules
// a removal read from rules text (an activated, loyalty or triggered ability's interaction): what it does to which permanents
const VERB = { destroy: 'destroy', exile: 'exile', bounce: 'return to hand', damage: 'damage', tap: 'tap', sacrifice: 'sacrifice', tuck: 'put into library', noBlock: 'keep from blocking', fight: 'fight', minus: '-N/-N on' };
// (when: the trigger's moment - filter.defending is the player dealt damage after combat damage, the opponent whose
// upkeep it is in an opponent's upkeep trigger, the opponent the ability's damage hit (hitPlayer), else the player attacked)
function interactText(i, when) {
  if (i.kind === 'graveyard') return graveText(i);
  if (i.ref === 'subject') return i.kind === 'damage' ? `${typeof i.n === 'object' ? countText(i.n) : i.n} damage to that creature` : `${VERB[i.kind] ?? i.kind} that creature`;
  if (i.orPlayer) return `${typeof i.n === 'object' ? countText(i.n) : i.n} damage to any target (a creature or an opponent)`;
  const f = i.filter ?? {};
  const LIMITS = [['minPower', 'power ≥'], ['maxPower', 'power ≤'], ['minToughness', 'toughness ≥'], ['maxToughness', 'toughness ≤'], ['minMv', 'MV ≥'], ['maxMv', 'MV ≤']];
  const limits = LIMITS.filter(([k]) => f[k] !== undefined && !(k === 'minMv' && f.maxMv === f.minMv)).map(([k, t]) => (k === 'maxMv' && f.minMv === f.maxMv ? `MV = ${f[k]}` : `${t} ${f[k]}`));
  const kind = [f.tapped ? 'tapped' : '', { attacking: 'attacking', blocking: 'blocking', either: 'attacking or blocking' }[f.combat] ?? '', f.legendary ? 'legendary' : '', f.nontoken ? 'nontoken' : '', f.nonland ? 'nonland' : '', ...(f.nonColors ?? []).map(c => `non${c}`), ...(f.nonTypes ?? []).map(c => `non${c}`), ...(f.nonSubtypes ?? []).map(c => `non-${c}`), ...(f.colors?.length === 5 ? ['colored'] : f.colors ?? []),
    (f.types ?? ['permanent']).join(' or ')].filter(Boolean).join(' ') + (limits.length ? ` with ${limits.join(', ')}` : '');
  const who = i.hitPlayer ? 'that opponent' : when === 'combatDamage' ? 'the player dealt damage' : when === 'opponentUpkeep' ? 'that opponent' : 'the player attacked';
  if (i.scope === 'edict' && f.defending) return `${who} sacrifices a ${kind}`;
  if (i.scope?.startsWith('edict')) return `${{ edict: 'one opponent', 'edict-each': 'each opponent', 'edict-all': 'each player' }[i.scope]} sacrifices a ${kind}`;
  const verb = i.kind === 'damage' ? `${typeof i.n === 'object' ? countText(i.n) : i.n ?? 'some'} damage to` : i.kind === 'minus' && i.n ? (typeof i.n === 'object' ? `-X/-X (X: ${countText(i.n)}) on` : `-${i.n}/-${i.n} on`)
    : i.bite ? 'your creature deals damage equal to its power to' : VERB[i.kind] ?? i.kind;
  const many = i.scope === 'all' ? `each ${kind}` : i.scope === 'theirs' ? `each ${kind} ${f.defending ? `${who} controls` : 'the other players control'}` : i.scope === 'player' ? `each ${kind} one player controls`
    : `${i.count > 1 ? `up to ${i.count}` : 'one'} ${kind}${i.count > 1 ? 's' : ''}${f.defending ? ` of ${who}` : ''}`;
  return `${verb} ${many}${i.noCombat ? ' (may; then it deals no combat damage)' : ''}`;
}
// graveyard hate: which cards leave which graveyards
function graveText(i) {
  const cards = i.cards ? [...(i.cards.nonTypes ?? []).map(t => `non${t}`), (i.cards.types ?? []).join(' or ')].filter(Boolean).join(' ') + ' cards' : 'cards';
  const what = i.scope === 'card' ? `${i.count > 1 ? `up to ${i.count}` : 'one'} ${i.count > 1 ? cards : cards.replace(/s$/, '')} from ${i.single ? "one opponent's graveyard" : "the other players' graveyards"}`
    : `all ${cards} in ${i.scope === 'player' ? "one opponent's graveyard" : i.scope === 'theirs' ? "the other players' graveyards" : 'every graveyard (yours too)'}`;
  return `${i.to === 'bottom' ? 'put on the bottom of the library' : 'exile'} ${what}`;
}

// casts without paying the mana cost (src/profile/read/freecast.js)
function freeCastText(e) {
  const n = v => (v && typeof v === 'object' ? countText(v) : v);
  const o = e.what ?? {}, kind = [...(o.not ?? []).map(t => `non${t}`), ...(o.colors ?? []).map(c => COLOR_WORD[c]), [...(o.subtypes ?? []), ...(o.types ?? [])].join(' or ')].filter(Boolean).join(' ') || 'nonland';
  const mv = !e.mv ? '' : e.mv.total !== undefined ? ` with total MV ≤ ${n(e.mv.total)}` : e.mv.odd ? ' with an odd MV' : e.mv.max !== undefined ? ` with MV ${e.mv.below ? '<' : '≤'} ${n(e.mv.max)}` : e.mv.min !== undefined ? ` with MV ≥ ${n(e.mv.min)}` : ` with MV = ${n(e.mv.exact)}`;
  if (e.do === 'exileSaved') return `exile a ${kind} card from your graveyard (the exiled card)`;
  if (e.do === 'turnTrigger') return 'this turn, whenever a creature of yours deals combat damage to a player: cast a copy of the exiled card free';
  if (e.do === 'freeSpells') return `cast ${kind} spells${mv} free${e.from ? ` from ${e.from.join(' or ')}` : ''}${e.oncePerTurn ? ', one in each of your turns' : ''}`;
  const from = { hand: 'your hand', library: 'your library', graveyard: 'your graveyard', command: 'the command zone', discarded: 'the discard just made', any: 'any graveyard', opponent: "an opponent's graveyard", each: "each player's graveyard", randomPlayer: "a random player's graveyard", linked: 'the cards exiled with it', saved: 'the exiled card' };
  const where = [e.from].flat().map(f => from[f] ?? f).join(' or ');
  if (e.do === 'copyCast') return `cast ${e.copies > 1 ? `${e.copies} copies` : 'a copy'} of a ${kind} card${mv} free (from ${where}${e.random ? ', at random' : ''})`;
  const look = e.look !== undefined ? `the top ${n(e.look)} of ` : e.until ? 'the top cards (until one fits) of ' : '';
  return `cast ${e.casts === 'all' ? 'any number of' : e.casts > 1 ? `up to ${e.casts}` : 'one'} ${kind} card${e.casts === 'all' || e.casts > 1 ? 's' : ''}${mv} free from ${look}${where}${e.rest ? `; the rest: ${e.rest}` : ''}`;
}

// the costs besides mana of a card cast from the graveyard, and what happens to it afterwards
const extraText = ({ exile, discard, sacrifice, life } = {}) => [exile && `exile ${exile.n} other card${exile.n > 1 ? 's' : ''}${exile.on ? ` (${onText(exile.on)})` : ''} from your graveyard`,
  discard && `discard ${discard.n} ${discard.land ? 'land ' : ''}card${discard.n > 1 ? 's' : ''}`, sacrifice && `sacrifice ${sacrifice.n} ${sacrifice.what}${sacrifice.n > 1 ? 's' : ''}`, life && `pay ${life} life`].filter(Boolean);
const afterText = w => (w.after === 'exile' ? ', then exile it' : '') + (w.counters ? `, with ${w.counters.n} ${w.counters.kind} counter${w.counters.n > 1 ? 's' : ''}` : '');
function graveyardText(e) {
  const what = [e.lands && (e.landsOn ? `${onText(e.landsOn)}s` : 'lands'), e.spells.length && (e.spells.map(on => (Object.keys(on).length ? onText(on) + (on.maxMv !== undefined ? ` (mana value ${on.maxMv} or less)` : '') : 'any')).join(' or ') + ' spells')].filter(Boolean).join(' and ');
  const cost = [e.cost && costToString(e.cost), ...extraText(e.extra)].filter(Boolean);
  return `play ${what} from your graveyard${cost.length ? ` (${cost.join(', ')})` : ''}${afterText(e)}${e.one ? ', one card' : e.oncePerTurn ? ', once each turn' : e.perType ? ', one of each type' : ''}${e.emblem ? ' (emblem)' : e.do === 'graveyardPermission' ? ', this turn' : ''}`;
}
const onText = on => [on.another && 'other', on.tapped && 'tapped', on.untapped && 'untapped', on.legendary && 'legendary', ...(on.subtypes ?? []), ...(on.types ?? [])].filter(Boolean).join(' ') || 'permanent';
function conditionText(c = {}) {
  if (c.not) return `not: ${conditionText(c.not)}`;
  if (c.countAtLeast?.spec.count === 'totalPower') return `creatures you control have total power ${c.countAtLeast.n}+`;
  if (c.countAtLeast?.spec.count === 'power') return `its power is ${c.countAtLeast.n}+`;
  if (c.countAtLeast?.spec.count === 'diedThisTurn') return `${c.countAtLeast.n}+ creatures died this turn`;
  if (c.countAtLeast && c.countAtMost) return `you control exactly ${c.countAtLeast.n} ${onText(c.countAtLeast.spec.on ?? {})}`;
  if (c.countMore) return `${countText(c.countMore[0])} > ${countText(c.countMore[1])}`;
  if (c.countAtMost) return c.countAtMost.spec.all ? `no ${onText(c.countAtMost.spec.on ?? {})} is on the battlefield` : `you control no ${onText(c.countAtMost.spec.on ?? {})}`;
  if (c.notEscaped) return "it didn't escape";
  if (c.selfMonstrous) return 'it is monstrous';
  if (c.selfModified) return 'it is modified';
  if (c.selfEnteredThisTurn) return 'it entered this turn';
  if (c.selfAttackedThisTurn) return 'it attacked this turn';
  if (c.selfAttacking) return 'it is attacking';
  if (c.enteredThisTurn) return `${c.enteredThisTurn.n === 1 ? 'a' : c.enteredThisTurn.n + '+'} ${onText(c.enteredThisTurn.on)} entered under your control this turn`;
  if (c.castThisTurn) return `you cast ${c.castThisTurn.n === 1 ? 'a' : c.castThisTurn.n + '+'} ${onText(c.castThisTurn.on)} spell this turn`;
  if (c.attackPowerAtLeast) return `you attacked with total power ${c.attackPowerAtLeast}+ this combat`;
  if (c.eventThisTurn) return `you ${{ youDiscard: 'discarded', youSacrifice: 'sacrificed', countersPut: 'put a counter on' }[c.eventThisTurn.when] ?? c.eventThisTurn.when} ${c.eventThisTurn.n === 1 ? 'a' : c.eventThisTurn.n + '+'} ${Object.keys(c.eventThisTurn.on).length ? onText(c.eventThisTurn.on) : 'card'} this turn`;
  if (c.lifeVsOpponent) return c.lifeVsOpponent === 'more' ? 'you have more life than an opponent' : 'an opponent has more life than you';
  if (c.oppLifeAtMost) return `an opponent has ${c.oppLifeAtMost} or less life`;
  if (c.resolvedAtMost) return `it is one of the first ${c.resolvedAtMost} times this ability resolved this turn`;
  if (c.resolvedNth) return `it is the ${['first', 'second', 'third', 'fourth', 'fifth'][c.resolvedNth - 1]} time this ability resolved this turn`;
  if (c.countAtLeast && c.countAtLeast.spec.count !== 'permanents') return `${countText(c.countAtLeast.spec).replace(/^X ((.*))$/, '$1')} ≥ ${c.countAtLeast.n}`;
  if (c.commanderOnBattlefield) return 'you control your commander';
  if (c.monarch) return "you're the monarch";
  if (c.opponentMonarch) return 'an opponent is the monarch';
  if (c.noMonarch) return 'there is no monarch';
  if (c.thatMonarch) return 'that player is the monarch';
  if (c.wasMonarch) return 'you were the monarch as the turn began';
  if (c.initiative) return 'you have the initiative';
  if (c.dungeonCompleted) return "you've completed a dungeon";
  if (c.selfTapped) return 'it is tapped';
  if (c.handAtMost !== undefined) return c.handAtMost === 0 ? 'you have no cards in hand' : `you have ${c.handAtMost} or fewer cards in hand`;
  if (c.handAtLeast !== undefined) return `you have ${c.handAtLeast}+ cards in hand`;
  if (c.lifeAtMost) return `you have ${c.lifeAtMost} or less life`;
  if (c.lifeGainedAtLeast) return c.lifeGainedAtLeast === 1 ? 'you gained life this turn' : `you gained ${c.lifeGainedAtLeast}+ life this turn`;
  if (c.permanentLeft) return 'a permanent of yours left the battlefield this turn';
  if (c.tokenThisTurn) return 'you created a token this turn';
  if (c.descended) return 'you descended this turn';
  if (c.lastTurnSpellsAtMost !== undefined) return 'no spells were cast last turn';
  if (c.lastTurnSpellsAtLeast !== undefined) return `${c.lastTurnSpellsAtLeast}+ spells were cast last turn`;
  if (c.mainPhase) return 'it is your main phase';
  if (c.beforeAttackers) return 'it is your turn, before attackers';
  if (c.upkeep) return 'it is your upkeep';
  if (c.enteredUntapped) return 'it entered untapped';
  if (c.attackedWithAtLeast) return `you attacked with ${c.attackedWithAtLeast}+ creatures this turn`;
  if (c.thatControlsMore) return `that player controls more ${c.thatControlsMore.toLowerCase()}s than you`;
  if (c.opponentControlsMore) return `an opponent controls more ${c.opponentControlsMore.toLowerCase()}s than you`;
  if (c.rolled) return `you rolled ${c.rolled[0]}${c.rolled[1] > c.rolled[0] ? ' or higher' : ''}`;
  if (c.opponentMoreLands) return 'an opponent controls more lands than you';
  if (c.opponentLandsAtLeast) return `an opponent controls ${c.opponentLandsAtLeast}+ lands`;
  if (c.countAtLeast) {
    const on = c.countAtLeast.spec.on ?? {};
    const what = onText(on);
    const non = (on.not ?? []).map(k => `non${k}`).join(' ');
    if (c.countAtLeast.spec.all) return `${c.countAtLeast.n === 1 ? 'a' : c.countAtLeast.n + '+'} ${non ? non + ' ' : ''}${what} on the battlefield`;
    return `you control ${c.countAtLeast.n === 1 ? 'a' : c.countAtLeast.n + '+'} ${what}`;
  }
  if (c.basicLandsAtLeast) return `you control ${c.basicLandsAtLeast === 1 ? 'a' : c.basicLandsAtLeast + '+'} basic land`;
  if (c.anyLifeAtMost) return `a player has ${c.anyLifeAtMost} or less life`;
  if (c.yourTurn) return 'it is your turn';
  if (c.duringCombat) return 'in combat';
  if (c.selfUntapped) return 'it is untapped';
  if (c.attachedColor) return `the creature it is attached to is ${c.attachedColor}`;
  if (c.subjectIs) { const [[k, v]] = Object.entries(c.subjectIs); return `that spell's ${/Mv/.test(k) ? 'mana value' : 'power'} is ${v}${/^min/.test(k) ? '+' : ' or less'}`; }
  if (c.counters) return `it ${c.counters.of === 'subject' ? 'had' : 'has'} ${c.counters.n}+ ${c.counters.kind === 'any' ? '' : c.counters.kind + ' '}counter${c.counters.n > 1 ? 's' : ''}`;
  if (c.creaturesInGraveyardAtLeast) return `${c.creaturesInGraveyardAtLeast}+ creature cards are in your graveyard`;
  if (c.graveyardAtLeast) return `${c.graveyardAtLeast}+ cards are in your graveyard`;
  if (c.cardTypesInGraveyard) return `${c.cardTypesInGraveyard}+ card types are in your graveyard`;
  if (c.drawsThisTurnAtLeast) return `you drew ${c.drawsThisTurnAtLeast}+ cards this turn`;
  if (c.spellsThisTurnAtLeast) return `you cast ${c.spellsThisTurnAtLeast}+ ${c.noncreature ? 'noncreature ' : ''}spells this turn`;
  if (c.lifeAtLeast) return `you have ${c.lifeAtLeast}+ life`;
  if (c.thatHandAtMost !== undefined) return c.thatHandAtMost === 0 ? 'that opponent has no cards in hand' : `that opponent has ${c.thatHandAtMost} or fewer cards in hand`;
  if (c.thatHandAtLeast !== undefined) return `that opponent has ${c.thatHandAtLeast}+ cards in hand`;
  if (c.blessing) return "you have the city's blessing";
  if (c.attackedThisTurn) return 'you attacked this turn';
  if (c.kicked) return 'it was kicked';
  return 'a condition';
}

// "; costs 1 life for U/B": mana that costs life when the source is spent
const painText = pain => pain ? `; costs ${pain.n} life${pain.colors ? ` for ${pain.colors.join('/')}` : ''}` : '';

export function describe(p) {
  const parts = [];
  if (p.land) {
    let entry = ENTRY[p.land.entry];
    if (p.land.entry === 'check') entry = `tapped unless you control a ${p.land.needTypes.join(' or ')}`;
    if (p.land.entry === 'snarl') entry = `tapped unless you reveal a ${p.land.needTypes.join(' or ')} from hand`;
    if (p.land.entry === 'unless') entry = `tapped unless ${conditionText(p.land.unless)}`;
    if (p.land.entry === 'if') entry = `tapped if ${conditionText(p.land.tappedIf)}`;
    parts.push(`Makes ${p.land.amount > 1 ? p.land.amount + '× ' : ''}${colors(p.land.produces)}; ${entry}${p.land.condition ? '; only under a condition' : ''}${(p.land.conditional ?? []).map(k => `; ${colors(k.produces)} only while ${conditionText(k.condition)}`).join('')}${p.land.restricted ? `; ${colors(p.land.restricted.produces)} only for some spells` : ''}${p.land.bounce ? '; returns a land to hand' : ''}${painText(p.land.pain)}`);
  }
  if (p.backLand) parts.push(`Can be played as a land (${p.backLand.name}): makes ${colors(p.backLand.produces)}, ${ENTRY[p.backLand.entry]}`);
  if (p.mana) {
    const cost = p.mana.cost ? `${costToString(p.mana.cost)} + T` : 'T';
    const flags = [p.entersTapped && 'enters tapped', p.mana.noUntap && "doesn't untap", p.mana.sick && 'summoning sick', p.mana.oneShot && 'one-shot, sacrificed', p.mana.onlyCommander && 'commander only', p.mana.restricted && `${colors(p.mana.restricted.produces)} only for some spells`, p.mana.pain && painText(p.mana.pain).slice(2)].filter(Boolean);
    parts.push(`Mana: ${cost} → ${p.mana.perCount ? countText(p.mana.perCount) : p.mana.perCounter ? `X (${p.mana.perCounter} counters)` : p.mana.amount}× ${colors(p.mana.produces)}${flags.length ? ` (${flags.join(', ')})` : ''}`);
  }
  // group effects by trigger
  const groups = [];
  for (const e of p.effects) {
    // a Class: "Level 2 ({2}{U})" is the level-up; its abilities and "becomes level 2" trigger carry "(level 2)"
    if (e.do === 'levelUp') { groups.push({ key: `Level ${e.level} (${costToString(e.cost)})`, list: [], label: true }); continue; }
    // a prepare card's spell copy: shown once, under the spell's own name (otherFace below)
    if (e.requiresPrepared && p.otherFace && e.face === p.otherFace.name) continue;
    const key = (e.when === 'levelUp' ? 'on reaching it' : null) ?? (e.when === 'activated'
      ? `Activate (${[e.cost && costToString(e.cost), e.tap && 'T', e.sacrifice && 'sacrifice it', e.sacrificeOther && `sacrifice ${e.sacrificeOther}`,
        e.discardCost && `discard ${e.discardCost}`, e.lifeCost && `pay ${e.lifeCost} life`, e.fromHand && 'discard it from hand', e.stays ? 'from your graveyard' : e.fromGraveyard && 'exile it from graveyard', e.returnLands && `return ${e.returnLands} land${e.returnLands > 1 ? 's' : ''} to hand`,
        e.removeCounter && `remove ${e.removeCounter.n} ${e.removeCounter.kind} counter${e.removeCounter.n > 1 ? 's' : ''}`,
        e.tapOther && (e.tapOther.attached ? 'tap what it is attached to' : `tap ${e.tapOther.n} untapped ${filterText(e.tapOther.filter)}`)].filter(Boolean).join(', ')})`
      : e.when === 'inGraveyard' ? `In your graveyard, ${whenLabel(e.event).replace(/: $/, '').toLowerCase()}`
      : e.when === 'loyalty' ? `Loyalty ${e.loyalty}` : e.when) + (e.level ? ` (level ${e.level})` : '');
    let g = groups.find(x => x.key === key);
    if (!g) groups.push(g = { key, list: [] });
    const text = effectText(e);
    if (!g.list.includes(text)) g.list.push(text);
  }
  for (const g of groups) {
    if (g.label) { parts.push(g.key); continue; }
    const lv = g.key.match(/^(.*) \(level (\d+)\)$/);
    const k = lv ? lv[1] : g.key, suffix = lv ? ` [level ${lv[2]}]` : '';
    const label = k === 'on reaching it' ? 'On reaching it: ' : k.startsWith('Activate') || k.startsWith('Loyalty') ? k + ': ' : whenLabel(k);
    parts.push(label + g.list.join(', ') + suffix);
    continue;
    parts.push(label + g.list.join(', '));
  }
  for (const [k, c] of Object.entries(p.alt || {})) {
    if (k === 'minusCommanderMv') continue;
    if (k === 'dredge') { parts.push(`Dredge ${c}`); continue; }
    if (k === 'graveyardCast') {
      for (const w of c) parts.push(`Cast from your graveyard${w.name === 'graveyard' ? '' : ` (${w.name})`}: ${[w.cost ? costToString(w.cost) || (w.extra ? '' : '{0}') : 'its mana cost', ...extraText(w.extra), w.tapForPower && 'less by the power of a creature you tap'].filter(Boolean).join(', ')}${afterText(w)}${w.condition ? ` (if ${w.condition.selfDiscardedThisTurn ? 'discarded this turn' : conditionText(w.condition)})` : ''}`);
      continue;
    }
    if (k === 'echo') {
      const what = c.discard ? 'discard a card' : c.sacrifice ? `sacrifice ${c.n} ${c.sacrifice}${c.n > 1 ? 's' : ''}` : costToString(c) || '{0}';
      parts.push(`Echo: next upkeep pay ${what} or sacrifice it`);
      continue;
    }
    if (typeof c !== 'object') { parts.push(`${k[0].toUpperCase() + k.slice(1)}${c === true ? '' : ' ' + c}`); continue; }
    const extra = k === 'flashback' && p.alt.minusCommanderMv ? " minus your commander's MV" : '';
    parts.push(`${k[0].toUpperCase() + k.slice(1)} ${costToString(c)}${extra}`);
  }
  if (p.otherFace) {
    const own = p.effects.filter(e => e.face === p.otherFace.name).map(effectText);
    if (own.length) parts.push(`${p.otherFace.name} (${costToString(p.otherFace.cost)}): ${[...new Set(own)].join(', ')}`);
  }
  if (p.equipBoost) {
    const b = p.equipBoost;
    const boost = [b.power || b.toughness ? `${b.power >= 0 ? '+' : ''}${b.power}/${b.toughness >= 0 ? '+' : ''}${b.toughness}` : null, b.haste ? 'haste' : null, b.keywords?.length ? b.keywords.join(', ') : null, b.loses ? `loses ${b.loses.join(', ')}` : null].filter(Boolean);
    if (boost.length) parts.push(`${p.auraBoost ? 'Enchanted' : 'Equipped'} creature: ${boost.join(', ')}${b.per ? ` per ${countText(b.per)}` : ''}${p.equip ? ` (equip ${costToString(p.equip)})` : ''}${(p.equipFor ?? []).map(e => ` (equip ${e.legendary ? 'legendary creature' : e.commander ? 'commander' : e.subtype} ${costToString(e.cost)})`).join('')}`);
    // the parts that hold only sometimes: "if it's a white creature: +1/+1, lifelink", "while the condition holds: flying"
    for (const part of b.parts ?? []) {
      const got = [part.power || part.toughness ? `+${part.power}/+${part.toughness}` : null, part.haste ? 'haste' : null, part.keywords?.join(', ')].filter(Boolean);
      const is = part.is ? Object.entries(part.is).filter(([k]) => k !== 'types').map(([k, v]) => Array.isArray(v) ? v.join('/') : k).join(' ') : '';
      parts.push(`${p.auraBoost ? 'Enchanted' : 'Equipped'} creature${part.is ? `, if it's a ${is ? `${is} ` : ''}creature` : ''}${part.condition ? ', while its condition holds' : ''}: ${got.join(', ')}${part.per ? ` per ${countText(part.per)}` : ''}`);
    }
  }
  if (p.crew) parts.push(`Crew ${p.crew}: attacks when creatures crew it`);
  // an Aura that holds another player's permanent down: at the table, on their biggest threat
  if (p.auraHarm) parts.push(`At the table, enchants another player's biggest threat: ${[...(p.auraHarm.tap ? ['taps it'] : []), ...(p.auraHarm.lose ? ['it loses all abilities'] : []), ...p.auraHarm.keywords.map(k => `it ${k === "doesn't untap" ? "doesn't untap" : k === 'no activated abilities' ? "can't use activated abilities" : k}`)].join(', ')}`);
  // a removal or counterspell that gives the affected player something (a token, life, a land, cards): played at the table
  for (const i of (p.interact || []).filter(i => i.gift)) parts.push(`At the table, the ${i.kind === 'counter' ? 'countered spell' : 'removed permanent'}'s controller gets: ${i.gift.map(effectText).join(', ')}`);
  // tapping down an opponent's creatures before our attack (stun counters, "doesn't untap"): played at the table
  for (const i of (p.interact || []).filter(i => i.kind === 'tap')) parts.push(`At the table, taps ${i.scope === 'theirs' ? "every creature the other players control" : i.scope === 'player' ? "every creature of one player" : `${i.count > 1 ? `up to ${i.count}` : 'one'} of their ${i.filter?.types?.includes('permanent') ? 'permanents' : 'creatures'}`} before our attack${i.stun ? ` (${i.stun} stun counter${i.stun > 1 ? 's' : ''})` : ''}${i.frozen ? " (it doesn't untap next turn)" : ''}`);
  // "target creature can't block this turn": played at the table, before our attack or in it
  for (const i of (p.interact || []).filter(i => i.kind === 'noBlock')) parts.push(`At the table, ${i.scope === 'theirs' ? `every ${i.filter?.noKeyword ? `creature without ${i.filter.noKeyword}` : 'creature'} the other players control` : `${i.count > 1 ? `up to ${i.count}` : 'one'} of their creatures`} can't block this turn`);
  // graveyard hate: played at the table, worth as much as the other players' decks reuse their graveyards
  for (const i of (p.interact || []).filter(i => i.kind === 'graveyard')) parts.push(`At the table, ${graveText(i)}`);
  // "any target" on a spell: a creature at the table when one is worth it, else an opponent (in goldfish always)
  for (const i of (p.interact || []).filter(i => i.orPlayer)) parts.push(`${interactText(i)}: at the table a creature worth it or a kill${i.choose ? '' : ', in goldfish an opponent'}`);
  if (!parts.length) parts.push(p.types.includes('Creature') ? 'Creature with no effect that counts in goldfish' : 'No effect that counts in goldfish');
  const scopes = [...new Set((p.outOfScope || []).filter(o => o.played !== 'gift' && !NOT_APPLICABLE.some(([re]) => re.test(o.text)))   // n/a text changes nothing: not worth a line
   .map(o => o.scope))];
  return parts.join('. ') + '.' + (scopes.length ? ` Not simulated: ${scopes.join(', ')}.` : '');
}
