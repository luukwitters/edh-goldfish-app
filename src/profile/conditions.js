// Conditions in card text (F11): "if you control three or more artifacts", "as long as there are four or more card
// types among cards in your graveyard", "if you have the city's blessing". Returns a condition object for
// conditionMet() (src/engine/effects.js), or null when the condition isn't one the engine can check.
import { parseSubject } from './events.js';
import { countSpec } from './amounts.js';

const NUM = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 };
const n = w => NUM[w] ?? (/^\d+$/.test(w) ? +w : null);

// "untapped lands", "tapped creatures": the subject with its tapped state (matchesEvent reads on.tapped / on.untapped)
function controlled(text) {
  const st = text.match(/^(un)?tapped (.+)$/);
  const on = parseSubject(`${st ? st[2] : text} you control`);
  return on && st ? { ...on, [st[1] ? 'untapped' : 'tapped']: true } : on;
}

export function parseCondition(text) {
  // ("at least five" is "five or more"; "three or more land cards are in your graveyard" is "there are ...")
  const t = text.trim().replace(/^(?:then )?(?:if|as long as|only if|activate only if)\s+/, '').replace(/[,.]$/, '').trim()
    .replace(/\bat least (\w+) (?!life\b)/, '$1 or more ').replace(/^(\w+ or more .+?) (?:are|is) in your graveyard$/, 'there are $1 in your graveyard');
  let m;
  // (read/freecast.js: "if you don't cast it this way, ..." after a free cast it read)
  if (/^you have a full party$/.test(t)) return { countAtLeast: { spec: { count: 'party' }, n: 4 } };
  if (/^the free cast was(?:n't)? made$/.test(t)) return { freeCast: !/n't/.test(t) };
  if (/^you have the city's blessing$/.test(t)) return { blessing: true };
  if (/^(?:~|it|this spell) was kicked$/.test(t)) return { kicked: true };
  // "it's your first, second, or third turn of the game"
  if ((m = t.match(/^it's your first(?:, second,? or third| or second)? turn of the game$/))) return { turnAtMost: /third/.test(t) ? 3 : /second/.test(t) ? 2 : 1 };
  if (/^you attacked (?:this turn|with a creature this turn)$/.test(t)) return { attackedThisTurn: true };      // raid
  if (/^an opponent lost life this turn$/.test(t)) return { oppLostLife: true };
  if ((m = t.match(/^an opponent was dealt (\w+) or more damage this turn$/)) && n(m[1])) return { oppDamagedAtLeast: n(m[1]) };
  if (/^(?:a|another) creature died this turn$/.test(t)) return { creatureDied: true };
  if (/^a permanent left the battlefield this turn$/.test(t)) return { permanentLeft: true };
  if (/^(?:you cast (?:it|this spell|~) from your hand)$/.test(t)) return { castFromHand: true };
  if ((m = t.match(/^x is (\w+) or (?:more|greater)$/))) return n(m[1]) ? { xAtLeast: n(m[1]) } : null;    // X as paid
  if ((m = t.match(/^you have (\w+) or more life$/))) return n(m[1]) ? { lifeAtLeast: n(m[1]) } : null;
  // the hand of the player an opponent's event is about ("at the beginning of each opponent's upkeep, if that player has
  // two or fewer cards in hand, ..."): checked against that player (ctx.opp); the profiler keeps it to those moments
  if (/^that player has no cards in hand$/.test(t)) return { thatHandAtMost: 0 };
  if ((m = t.match(/^that player has (\w+) or (fewer|more) cards in hand$/)) && n(m[1]) !== null) return m[2] === 'fewer' ? { thatHandAtMost: n(m[1]) } : { thatHandAtLeast: n(m[1]) };
  if ((m = t.match(/^(that player|an opponent) controls more (creatures|lands|artifacts|enchantments) than you$/)) && !(m[1] === 'an opponent' && m[2] === 'lands')) return { [m[1] === 'that player' ? 'thatControlsMore' : 'opponentControlsMore']: m[2][0].toUpperCase() + m[2].slice(1, -1) };
  if ((m = t.match(/^any of those results was (\d+) or higher$/))) return { rolled: [+m[1], 999] };      // (youRollDice: its amount is the highest die)
  if (/^this is the first or second time this ability has resolved this turn$/.test(t)) return { resolvedAtMost: 2 };
  if ((m = t.match(/^(?:you rolled|the result is) an? ?(\d+)( or higher)?$|^you rolled (\d+) or higher$/))) return { rolled: [+(m[1] ?? m[3]), m[2] || m[3] ? 999 : +m[1]] };
  if (/^(?:this spell|~|it) was cast from (?:a|your) graveyard$/.test(t)) return { castFromGraveyard: true };
  // counters on itself: "~ has three or more +1/+1 counters on it", "it has a divinity counter on it", "there are two or
  // more counters on ~" (kind 'any': of all kinds together)
  if ((m = t.match(/^(?:~|it|this \w+) has no ([a-z+\/0-9-]+) counters on it$|^there are no ([a-z+\/0-9-]+) counters on (?:~|it|this \w+)$/))) return { noCounters: m[1] ?? m[2] };
  if ((m = t.match(/^(?:~|it|this creature) has (\w+)(?: or more)? (?:([a-z+\/0-9-]+) )?counters? on it$/))
    || (m = t.match(/^there (?:is|are) (\w+)(?: or more)? (?:([a-z+\/0-9-]+) )?counters? on (?:~|it|this creature)$/))) return n(m[1]) ? { counters: { kind: m[2] ?? 'any', n: n(m[1]) } } : null;
  // the event's own spell or permanent (auto.js conditionFits: only in a trigger on such an event): "that spell's mana value
  // is 5 or greater", "that spell's power is 4 or greater", "it had a +1/+1 counter on it" (a permanent that left)
  if ((m = t.match(/^(?:that spell's (mana value|power) is|that spell has (mana value|power)) (\w+) or (greater|less)$/)) && n(m[3]) !== null) return { subjectIs: { [`${m[4] === 'greater' ? 'min' : 'max'}${(m[1] ?? m[2]) === 'power' ? 'Power' : 'Mv'}`]: n(m[3]) } };
  if ((m = t.match(/^it had (?:(?:an?|one or more) )?(?:(?!no )([a-z+\/0-9-]+) )?counters? on it$/))) return { counters: { kind: m[1] ?? 'any', n: 1, of: 'subject' } };
  if (/^(?:during your turn|it's your turn)$/.test(t)) return { yourTurn: true };
  if (/^(?:~|it|this creature) is untapped$|^it's untapped$/.test(t)) return { selfUntapped: true };
  if ((m = t.match(/^(?:there are )?(\w+) or more creature cards (?:are )?in your graveyard$/))) return n(m[1]) ? { creaturesInGraveyardAtLeast: n(m[1]) } : null;
  if ((m = t.match(/^you've drawn (\w+) or more cards this turn$/))) return n(m[1]) ? { drawsThisTurnAtLeast: n(m[1]) } : null;
  if ((m = t.match(/^you've cast (\w+) or more (noncreature )?spells this turn$/))) return n(m[1]) ? { spellsThisTurnAtLeast: n(m[1]), ...(m[2] ? { noncreature: true } : {}) } : null;
  // "you control another wizard": one more than itself
  if ((m = t.match(/^you control another (.+)$/)) && !/\bown\b|opponent|commander/.test(m[1])) {
    const on = parseSubject(`another ${m[1]} you control`);
    return on?.another ? { countAtLeast: { spec: { count: 'permanents', on }, n: 1 } } : null;
  }
  if ((m = t.match(/^there are (\w+) or more card types among cards in your graveyard$/))) return n(m[1]) ? { cardTypesInGraveyard: n(m[1]) } : null;
  if ((m = t.match(/^(?:there are |you have )?(\w+) or more cards (?:are )?in your graveyard$/))) return n(m[1]) ? { graveyardAtLeast: n(m[1]) } : null;
  // lands: "you control a basic land", "you control two or more basic lands"
  if ((m = t.match(/^you control (an?|\w+)(?: or more)? basic lands?$/))) return n(m[1]) ? { basicLandsAtLeast: n(m[1]) } : null;
  // "the number of attacking creatures is greater than the number of quest counters on ~": two counts compared
  if ((m = t.match(/^(the number of .+?) is (greater|less) than (the number of .+)$/))) {
    const a = countSpec(m[1]), b = countSpec(m[3]);
    return a && b ? { countMore: m[2] === 'greater' ? [a, b] : [b, a] } : null;
  }
  if ((m = t.match(/^a player has (\w+) or less life$/))) return n(m[1]) ? { anyLifeAtMost: n(m[1]) } : null;
  if (((m = t.match(/^you control (\w+) or more (.+)$/)) || (m = t.match(/^you control (an?) (.+)$/))) && !/\bown\b|opponent|commander/.test(m[2])) {
    const on = controlled(m[2]);
    // ("five other mountains" in a trigger: other than the one it is about too, excludeSubject)
    if (n(m[1]) && on) return { countAtLeast: { spec: { count: 'permanents', on, ...(on.another ? { excludeSubject: true } : {}) }, n: n(m[1]) } };
    const spec = n(m[1]) && countSpec(m[2]);
    return spec ? { countAtLeast: { spec, n: n(m[1]) } } : null;
  }
  // "you control no snakes", "you control no untapped lands", "you don't control an ogre"
  if (((m = t.match(/^you control no (.+)$/)) || (m = t.match(/^you don't control (?:an?|any) (.+)$/))) && !/\bown\b|opponent|commander/.test(m[1])) {
    const on = controlled(m[1]);
    return on ? { countAtMost: { spec: { count: 'permanents', on }, n: 0 } } : null;
  }
  // "creatures you control have total power 8 or greater"
  if ((m = t.match(/^creatures you control have total power (\w+) or greater$/)) && n(m[1])) return { countAtLeast: { spec: { count: 'totalPower' }, n: n(m[1]) } };
  // its own power: "~'s power is 3 or greater"
  if ((m = t.match(/^~'s power is (\w+) or greater$/)) && n(m[1])) return { countAtLeast: { spec: { count: 'power', of: 'self' }, n: n(m[1]) } };
  if ((m = t.match(/^(\w+) or more creatures died this turn$/)) && n(m[1])) return { countAtLeast: { spec: { count: 'diedThisTurn' }, n: n(m[1]) } };
  if ((m = t.match(/^you attacked with (\w+) or more creatures this turn$/)) && n(m[1])) return { attackedWithAtLeast: n(m[1]) };
  if (/^you control your commander$/.test(t)) return { commanderOnBattlefield: true };
  // the monarch (rule 724): who holds it
  if (/^you're the monarch$/.test(t)) return { monarch: true };
  if (/^you're not the monarch$/.test(t)) return { not: { monarch: true } };
  if (/^an opponent is the monarch$/.test(t)) return { opponentMonarch: true };
  if (/^there is no monarch$/.test(t)) return { noMonarch: true };
  if (/^(?:that|defending) player is the monarch$/.test(t)) return { thatMonarch: true };
  if (/^you were the monarch as the turn began$/.test(t)) return { wasMonarch: true };
  // the initiative (rule 725) and dungeons (rule 309)
  if (/^you have the initiative$/.test(t)) return { initiative: true };
  if (/^you've completed a dungeon$/.test(t)) return { dungeonCompleted: true };
  // its own state: "if ~ is tapped"
  if (/^(?:~|this creature|this artifact) is tapped$/.test(t)) return { selfTapped: true };
  // the hand: "you have no cards in hand", "you have two or fewer cards in hand", "you have seven or more cards in hand"
  if (/^you have no cards in hand$/.test(t)) return { handAtMost: 0 };
  if ((m = t.match(/^you have (\w+) or (fewer|more) cards in (?:your )?hand$/)) && n(m[1]) !== null) return m[2] === 'fewer' ? { handAtMost: n(m[1]) } : { handAtLeast: n(m[1]) };
  if ((m = t.match(/^you have fewer than (\w+) cards in hand$/)) && n(m[1])) return { handAtMost: n(m[1]) - 1 };
  if ((m = t.match(/^you have (\w+) or less life$/)) && n(m[1])) return { lifeAtMost: n(m[1]) };
  // what happened this turn: life gained, a permanent of ours that left, a token made, a permanent card put into our
  // graveyard (descend)
  if (/^you(?:'ve)? gained life this turn$/.test(t)) return { lifeGainedAtLeast: 1 };
  if ((m = t.match(/^you(?:'ve)? gained (\w+) or more life this turn$/)) && n(m[1])) return { lifeGainedAtLeast: n(m[1]) };
  if (/^a permanent (?:left the battlefield under your control|you controlled left the battlefield) this turn$/.test(t)) return { permanentLeft: true };
  if (/^you(?:'ve)? created a token this turn$/.test(t)) return { tokenThisTurn: true };
  if (/^you descended this turn$/.test(t)) return { descended: true };
  if (/^you've cast a noncreature spell this turn$/.test(t)) return { spellsThisTurnAtLeast: 1, noncreature: true };
  // the turn before this one: "if no spells were cast last turn" (spells cast in the turn before, as day and night count them)
  if (/^no spells were cast last turn$/.test(t)) return { lastTurnSpellsAtMost: 0 };
  if (/^a player cast two or more spells last turn$/.test(t)) return { lastTurnSpellsAtLeast: 2 };
  // timing: "if it's your main phase", "activate only during your turn, before attackers are declared"
  if (/^it's your main phase$|^you cast (?:it|this spell) during your main phase$/.test(t)) return { mainPhase: true };
  if (/^during your turn, before attackers are declared$/.test(t)) return { beforeAttackers: true };
  if (/^during your upkeep$/.test(t)) return { upkeep: true };
  // the other players' lands (without simulated opponents: one land a turn, Game.conditionMet)
  if (/^an opponent controls more lands than you$/.test(t)) return { opponentMoreLands: true };
  if ((m = t.match(/^an opponent controls (\w+) or more lands$/)) && n(m[1])) return { opponentLandsAtLeast: n(m[1]) };      // (activated in the upkeep: Game.upkeepActions)
  // its own state: attached Equipment or Auras, monstrous, modified (counters, Equipment or Auras), this turn's arrival,
  // attacking ("as long as ~ is attacking": attacking this combat, Game.anthemsOn's reading)
  if (/^(?:~|it|this creature) is equipped$|^it's equipped$/.test(t)) return { countAtLeast: { spec: { count: 'attached', subtypes: ['Equipment'] }, n: 1 } };
  if (/^(?:~|it|this creature) is enchanted$|^it's enchanted$/.test(t)) return { countAtLeast: { spec: { count: 'attached', subtypes: ['Aura'] }, n: 1 } };
  if (/^(?:~|it|this creature) is monstrous$|^it's monstrous$/.test(t)) return { selfMonstrous: true };
  if (/^(?:~|it|this creature) is modified$|^it's modified$/.test(t)) return { selfModified: true };
  if (/^(?:~|it|this creature) entered (?:the battlefield )?this turn$/.test(t)) return { selfEnteredThisTurn: true };
  if (/^(?:~|it|this creature) attacked this turn$/.test(t)) return { selfAttackedThisTurn: true };
  if (/^(?:~|it|this creature) is attacking$|^it's attacking$/.test(t)) return { selfAttacking: true };
  // permanents that entered under your control this turn: "an artifact entered the battlefield under your control this
  // turn", "two or more nonland permanents entered ...", "another human entered ..." (counted on the battlefield: one
  // that came and went again is missed, never taken as met)
  if ((m = t.match(/^(an?|another|\w+)(?: or more)? (.+?) (?:entered|have entered) the battlefield under your control this turn$/))) {
    const another = m[1] === 'another';
    const on = parseSubject(`${another ? 'another ' : ''}${m[2]} you control`);
    const k = another ? 1 : n(m[1]);
    return on && k ? { enteredThisTurn: { on, n: k } } : null;
  }
  if (/^a creature (?:died under your control|you controlled died) this turn$/.test(t)) return { creatureDied: true };
  // "you had another creature enter the battlefield under your control this turn" (as "... entered ...")
  if ((m = t.match(/^you had (an?|another|\w+)(?: or more)? (.+?) enter the battlefield under your control this turn$/))) return parseCondition(`${m[1]}${/^(?:an?|another)$/.test(m[1]) ? '' : ' or more'} ${m[2]} entered the battlefield under your control this turn`);
  // our own events this turn: discards, sacrifices, counters put on a creature
  if ((m = t.match(/^you(?:'ve)? (discarded|sacrificed) (an?|\w+)(?: or more)? (.+?) this turn$/)) && n(m[2])) {
    const what = m[3].replace(/^cards?$/, 'card').replace(/ cards?$/, '');
    const on = what === 'card' ? {} : parseSubject(what);
    return on ? { eventThisTurn: { when: m[1] === 'discarded' ? 'youDiscard' : 'youSacrifice', on, n: n(m[2]) } } : null;
  }
  if (/^you(?:'ve)? put a counter on a creature this turn$/.test(t)) return { eventThisTurn: { when: 'countersPut', on: { types: ['creature'] }, n: 1 } };
  // "if this is the second time this ability has resolved this turn" ("if it's the third time": the same ability)
  if ((m = t.match(/^(?:this|it)(?:'s| is) the (first|second|third|fourth|fifth) time(?: this ability has resolved this turn)?$/))) return { resolvedNth: ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(m[1]) + 1 };
  if (/^you have more life than an opponent$/.test(t)) return { lifeVsOpponent: 'more' };
  if (/^an opponent has more life than you$/.test(t)) return { lifeVsOpponent: 'less' };
  // spells of a kind cast this turn: "you've cast an instant or sorcery spell this turn", "you've cast two or more
  // artifact spells this turn"
  // ("you've cast another spell this turn": about a spell's own cost, so the spells before it)
  if (/^you've cast another spell this turn$/.test(t)) return { spellsThisTurnAtLeast: 1 };
  if ((m = t.match(/^you've cast another (.+?) spell this turn$/))) { const on = parseSubject(m[1]); return on ? { castThisTurn: { on, n: 1 } } : null; }
  if ((m = t.match(/^you(?:'ve)? cast (an?|\w+)(?: or more)? (.+?) spells? this turn$/)) && n(m[1])) {
    const on = parseSubject(m[2]);
    return on ? { castThisTurn: { on, n: n(m[1]) } } : null;
  }
  // "you attacked with creatures with total power 6 or greater this combat"
  if ((m = t.match(/^you attacked with creatures with total power (\w+) or greater this (?:combat|turn)$/)) && n(m[1])) return { attackPowerAtLeast: n(m[1]) };
  // "you control exactly one creature", "no creatures are on the battlefield" (every player's)
  if ((m = t.match(/^you control exactly (\w+) (.+)$/)) && n(m[1]) !== null) {
    const on = controlled(m[2].replace(/s$/, ''));
    return on ? { countAtLeast: { spec: { count: 'permanents', on }, n: n(m[1]) }, countAtMost: { spec: { count: 'permanents', on }, n: n(m[1]) } } : null;
  }
  if ((m = t.match(/^no (.+?) (?:are|is) on the battlefield$/))) {
    const spec = countSpec(`${m[1]} on the battlefield`);
    return spec ? { countAtMost: { spec, n: 0 } } : null;
  }
  // the opponents' life: "an opponent has 10 or less life"
  if ((m = t.match(/^an opponent has (\w+) or less life$/)) && n(m[1])) return { oppLifeAtMost: n(m[1]) };
  // a count the count reader reads (src/profile/amounts.js): "there are four or more instant and/or sorcery cards in your
  // graveyard", "you have five or more mana values among cards in your graveyard", "there's a lesson card in your
  // graveyard", "you control three or more creatures with different powers"
  if ((m = t.match(/^(?:there (?:are|is) |you have )?(\w+) or more (.+)$/)) && n(m[1])) {
    const spec = countSpec(m[2]);
    if (spec) return { countAtLeast: { spec, n: n(m[1]) } };
  }
  if ((m = t.match(/^(?:there's|there is) (?:an?|one) (.+? card) in your graveyard$|^(?:an?) (.+? card) is in your graveyard$/))) {
    const spec = countSpec(`${m[1] ?? m[2]}s in your graveyard`);
    if (spec) return { countAtLeast: { spec, n: 1 } };
  }
  return null;
}
