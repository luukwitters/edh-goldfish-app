// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { subtypeOf } from '../subtypes.js';
import { num, LAND_TYPES, cap } from './shared.js';

// tutors and land fetching
export function readSearch(sent) {
  const { s, go, found } = sent;
  // --- tutors and land fetching
  // (words in "search your library for a ... card" that aren't subtypes)
  const TUTOR_WORDS = ['a', 'an', 'card', 'cards', 'white', 'blue', 'black', 'red', 'green', 'colorless', 'multicolored', 'monocolored',
    'legendary', 'nonlegendary', 'basic', 'snow', 'nonland', 'noncreature', 'permanent', 'any', 'number', 'of', 'one', 'two', 'three'];
  // (a list of land types may contain commas: "a Plains, Island, Swamp, or Mountain card")
  go(/search your library(?: and\/or graveyard)? for (?:up to )?(\w+) ((?:[^,.]|, (?:or )?(?=plains|island|swamp|mountain|forest))+?) cards?\b(?:[^.]*?)(?:onto the battlefield(?: tapped)?|into your (?:hand|graveyard)|on top of your library|put (?:that|the) card on top|put one onto the battlefield tapped and the other into your hand)/g, m => {
    const n = num(m[1]) ?? 1, what = m[2], rest = m[0];
    const filter = {};
    const landTypes = LAND_TYPES.filter(t => new RegExp(`\\b${t}\\b`).test(what)).map(cap);
    if (/basic land/.test(what)) filter.type = 'basic land';
    else if (/\bland\b/.test(what) || landTypes.length) filter.type = 'land';
    else {
      const found = ['creature', 'artifact', 'enchantment', 'planeswalker', 'instant', 'sorcery'].filter(t => new RegExp(`(?<!non)\\b${t}\\b`).test(what));
      if (found.length) filter.type = found.join(' or ');
    }
    if (landTypes.length) filter.landTypes = landTypes;
    if (/nonlegendary/.test(what)) filter.nonlegendary = true;
    else if (/\blegendary\b/.test(what)) filter.legendary = true;
    if (!filter.type) {
      const sub = what.split(/,? or |, | and |\s+/).filter(w => w && !TUTOR_WORDS.includes(w));
      if (sub.some(w => !subtypeOf(w))) return null;            // a word that is no subtype: not understood
      if (sub.length) filter.subtypes = sub.map(w => cap(subtypeOf(w)));
    }
    const mv = rest.match(/with mana value (\w+) or less/);
    if (mv) filter.maxMv = mv[1] === 'x' ? 'X' : num(mv[1]);
    const pow = rest.match(/with power (\w+) or less/);
    if (pow) filter.maxPower = num(pow[1]);
    const extra = { ...(landTypes.length ? { landTypes } : {}), ...(filter.type === 'basic land' ? {} : landTypes.length ? { anyLandWithType: true } : {}),
      ...(/share a land type/.test(rest) ? { sameType: true } : {}) };
    if (/put one onto the battlefield tapped and the other into your hand/.test(rest)) return { do: 'fetchBasic', n, tapped: true, toHand: 1, ...extra };
    const to = /onto the battlefield/.test(rest) ? 'battlefield' : /into your graveyard/.test(rest) ? 'graveyard' : /into your hand/.test(rest) ? 'hand' : 'top';
    if (filter.type?.includes('land') && to === 'battlefield') return { do: 'fetchBasic', n, tapped: /tapped/.test(rest), toHand: 0, ...extra };
    return { do: 'tutor', to, n, filter };
  });
  go(/search your library for a card, put (?:that card|it) (into your hand|into your graveyard|on top of your library)/g, m =>
    ({ do: 'tutor', n: 1, to: m[1].includes('hand') ? 'hand' : m[1].includes('graveyard') ? 'graveyard' : 'top', filter: {} }));
  go(/search your library for a card, then shuffle and put that card on top/g, () => ({ do: 'tutor', n: 1, to: 'top', filter: {} }));
  go(/search your library for (\w+) cards\. put one into your hand and the other into your graveyard/g, () => ({ do: 'tutor', n: 2, to: 'hand+graveyard', filter: {} }));

}
