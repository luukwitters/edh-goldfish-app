// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { num } from './shared.js';

// reanimation and returning cards from a graveyard
export function readRecursion(sent) {
  const { s, go } = sent;
  // --- reanimation
  go(/(?:return|put) (?:up to one )?target (non-?\w+ )?creature card (?:with mana value (\w+) or less )?from (your|a|an opponent's) graveyard (?:to|onto) the battlefield(?: under your control)?(?: tapped)?/g, m => ({
    do: 'reanimate', from: m[3] === 'your' ? 'own' : m[3] === 'a' ? 'any' : 'opponent', sticks: true,
    filter: { type: 'creature', ...(m[1] === 'nonlegendary ' ? { nonlegendary: true } : m[1] ? { not: m[1].trim().replace(/^non-?/, '') } : {}), ...(m[2] ? { maxMv: num(m[2]) } : {}) },
  }));
  go(/(?:return|put) (?:up to one )?target (artifact or creature|legendary creature) card from (your|a) graveyard (?:to|onto) the battlefield(?: under your control)?/g, m => ({
    do: 'reanimate', from: m[2] === 'your' ? 'own' : 'any', sticks: true,
    filter: { type: m[1] === 'legendary creature' ? 'creature' : 'artifact or creature', ...(m[1] === 'legendary creature' ? { legendary: true } : {}) },
  }));
  go(/(?:if x is (\d+) or more, )?return a creature card (?:with mana value (\w+) or less )?from your graveyard to the battlefield(?: tapped)?/g, m =>
    ({ do: 'reanimate', from: 'own', sticks: true, filter: { type: 'creature', ...(m[2] ? { maxMv: num(m[2]) } : {}) }, ...(m[1] ? { condition: { xAtLeast: +m[1] } } : {}) }));
  go(/(?:you )?put a creature card from a graveyard onto the battlefield under your control/g, () => ({ do: 'reanimate', from: 'any', sticks: true, filter: { type: 'creature' } }));
  go(/(?:return|put) enchanted creature card (?:to|onto) the battlefield(?: under your control)?(?: tapped)?/g, () => ({ do: 'reanimate', from: 'any', sticks: true, aura: true, filter: { type: 'creature' } }));
  go(/each player puts a creature card from their graveyard onto the battlefield/g, () => ({ do: 'reanimate', from: 'own', sticks: true, symmetric: true, filter: { type: 'creature' } }));
  go(/puts? all (?:creature )?cards (?:they exiled this way|from all graveyards) onto the battlefield(?: under your control)?|put all creature cards from all graveyards onto the battlefield under your control/g,
    () => ({ do: 'reanimate', from: 'own', all: true, sticks: true, symmetric: /they exiled/.test(s), filter: { type: 'creature' } }));
  go(/return (?:up to one target|target|an?) (?:(creature or planeswalker|creature|artifact|enchantment|land|instant or sorcery|instant|sorcery|artifact or creature|artifact or enchantment|creature or enchantment|permanent) )?card from your graveyard to your hand/g, m =>
    ({ do: 'regrow', filter: m[1] ? { type: m[1] } : {} }));
  go(/return (?:that|the) card from your graveyard to the battlefield instead if there are (\w+) or more cards in your graveyard/g, m => ({ upgrade: 'threshold', n: num(m[1]) }));
}
