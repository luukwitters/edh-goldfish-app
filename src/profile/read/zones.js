// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';
import { num, COLOR_LETTER, SUBJECT_WHENS } from './shared.js';

// other zones: the top of the library, playing from the library or the graveyard, spell copies, blinks, extra turns and wins
export function readZones(sent) {
  const { ctx, go } = sent;
  // --- the permanent itself goes back on top of the library ("then put ~ on top of its owner's library")
  go(/(?:then )?put ~ on top of its owner's library/g, () => ({ do: 'selfToLibraryTop' }));
  // --- "look at the top N cards of your library, then put them back in any order": reordering, nothing leaves the top
  go(/look at the top (\w+) cards of your library,? (?:then )?put them back in any order/g, m => ({ do: 'reorder', n: num(m[1]) ?? 1 }));

  // --- hand and graveyard back into the library ("each player shuffles their hand and graveyard into their library")
  // ("shuffle your hand and graveyard into your library": you, said as an instruction)
  go(/(?:(each player|you) shuffles?|(?<![\w'])shuffle) (?:their|your) hand and graveyard into (?:their|your) library/g, m => ({ do: 'shuffleHandGraveyard', ...(m[1] === 'each player' ? { symmetric: true } : {}) }));
  // --- other zones (F7): the top of the library, the graveyard
  go(/^(?:play with the top card of your library revealed|you may look at the top card of your library any time)$/g, () => true);
  go(/^you may (play lands and cast spells|play lands|cast spells|cast ([a-z ,]+?) spells(?: and ([a-z ]+?) spells)?) from the top of your library$/g, m => {
    const lands = /play lands/.test(m[1]);
    if (!m[2]) return { do: 'playFromTop', lands, spells: /cast spells/.test(m[1]) ? [{}] : [] };
    const spells = [m[2], m[3]].filter(Boolean).flatMap(t => t.split(/,? or |, | and /)).map(t => parseSubject(t));
    return spells.every(Boolean) ? { do: 'playFromTop', lands, spells } : null;
  });
  go(/^if you cast a spell this way, pay life equal to its mana value rather than pay its mana cost$/g, () => ({ upgrade: 'payLife' }));
  // (playing lands and casting spells from your graveyard: src/profile/read/graveyard.js)
  go(/^during each of your turns, you may play a land and cast a permanent spell of each permanent type from your graveyard$/g, () =>
    ({ do: 'playFromGraveyard', lands: true, spells: [{ types: ['creature', 'artifact', 'enchantment', 'planeswalker', 'battle'] }], perType: true }));
  // copies of spells: "copy that spell" (in a "whenever you cast" trigger), "copy it for each other instant and sorcery spell you've cast before it this turn"
  go(/^copy (?:that spell|it)(?: for each other [a-z ]+ spells? you've cast before it this turn)?$/g, m => ({ do: 'copySpell', ...(/for each other/.test(m[0]) ? { n: 'spellsBefore' } : {}) }));
  // "copy target instant or sorcery spell (you control) (with mana value 4 or less)": a copier, cast or activated while one
  // of our spells is on the stack (copyTarget: on = the spell types it takes, maxMv, n = 2 for "twice"); a whole sentence only:
  // as a clause ("copy target ..., then return it to its owner's hand") the sentence stays interaction
  go(/^copy target (instant or sorcery spell|instant spell|sorcery spell|spell)(?: you control)?(?: with mana value (\d+) or less)?(?:, except that the copy is [a-z]+)?( twice)?$/g, m => ctx.noGrammar ? null : ({
    do: 'copyTarget', ...(m[1] === 'spell' ? {} : { on: m[1] === 'instant spell' ? ['Instant'] : m[1] === 'sorcery spell' ? ['Sorcery'] : ['Instant', 'Sorcery'] }),
    ...(m[2] ? { maxMv: +m[2] } : {}), ...(m[3] ? { n: 2 } : {}) }));
  go(/^you may choose new targets for the cop(?:y|ies)$/g, () => true);
  go(/^untap ~$|(?<=\bcounters? on ~) and untap (?:it|~)$/g, () => ({ do: 'untapSelf' }));
  go(/(?:you may )?\btransform ~$/g, () => ({ do: 'transform' }));
  // "exile ~ (it, him, her), then return it to the battlefield transformed": a new object, its back face up
  go(/^(?:you may )?exile (?:~|it|him|her), then return (?:it|~|him|her) to the battlefield transformed(?: under (?:your|(?:its|his|her) owner's) control)?$/g, () => ({ do: 'returnTransformed' }));
  // without "transformed" (the reminder text "(front face up)" is already gone): a new object, its front face up
  go(/^(?:you may )?exile (?:~|it), then return (?:it|~) to the battlefield(?: under (?:your|its owner's) control)?$/g, m => (/ it, then/.test(m[0]) && SUBJECT_WHENS.includes(sent.ctx?.when) ? null : { do: 'returnFront' }));
  // blink: "exile target creature you control, then return it to the battlefield under its owner's control"
  go(/^exile (?:another |up to one )?target (creature|artifact or creature|nonland permanent|permanent) you control, then return (?:it|that card) to the battlefield under (?:its owner's|your) control$/g,
    m => ({ do: 'blink', filter: { type: m[1] === 'nonland permanent' ? 'permanent' : m[1] } }));
  // extra turns and wins (F8)
  go(/^(?:you |target player )?takes? an extra turn after this one$/g, () => ({ do: 'extraTurn', n: 1 }));
  go(/^(?:then )?if your library has no cards in it, you win the game$/g, () => ({ do: 'win', condition: { libraryAtMost: 0 } }));
  go(/^you win the game$/g, () => ({ do: 'win' }));            // (its condition is the trigger's intervening "if")
  go(/^if your devotion to (white|blue|black|red|green) is greater than or equal to the number of cards in your library, you win the game$/g, m =>
    ({ do: 'win', condition: { libraryAtMost: { count: 'devotion', colors: [COLOR_LETTER[m[1]]] } } }));
  go(/^look at the top x cards of your library, where x is your devotion to (?:white|blue|black|red|green)$/g, () => ({ do: 'none' }));
  go(/^put up to one of them on top of your library and the rest on the bottom of your library in a random order$/g, () => ({ do: 'none' }));
  go(/^there is an additional beginning phase after this phase$/g, () => ({ do: 'extraBeginningPhase' }));
  go(/\bdiscover (\d+|x)\b/g, m => ({ do: 'discover', n: m[1] === 'x' ? 'X' : +m[1] }));
}
