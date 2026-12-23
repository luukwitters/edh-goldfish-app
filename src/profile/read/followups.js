// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { num, grantedKeywords, allSimulated, SAC_TYPES, OR_INSTEAD } from './shared.js';

// follow-ups on what the ability just did ("it gains haste", "they gain ..."), conditions that upgrade an earlier effect, sacrifices
export function readFollowUps(sent) {
  const { go } = sent;
  // haste for what the ability just put onto the battlefield: "create two 1/1 tokens. They gain haste until end of turn",
  // "return target creature card ... to the battlefield. It gains haste" (applyEffects; nothing to attach to: combat)
  go(/^(?:it|they|that creature|the creature|those creatures|that token|the token|those tokens) gains? haste(?: until (?:end of turn|your next turn))?$/g, m => ({ upgrade: 'haste', text: m[0] }));
  // "... gains haste and becomes a Pirate in addition to its other types": the type is no play value, the haste is the same upgrade
  go(/^(?:until end of turn, )?(?:it|that creature) gains haste and becomes an? [a-z]+ in addition to its other types$/g, m => ({ upgrade: 'haste', text: m[0] }));
  // keywords for what the ability just put counters on: "put a +1/+1 counter on target creature. It gains trample until end
  // of turn", "... on each legendary creature you control. They gain vigilance until end of turn" (applyEffects: the same
  // creatures; after "put a counter on ~", the source itself). Nothing to attach to: combat, out of scope.
  go(/^(?:then )?(?:it|they|that creature|those creatures) gains? ([a-z][a-z, ]*?) until end of turn$/g, m => {
    const list = m[1].replace(/, and /g, ', ');
    const each = list.split(/,? and |, /).map(k => k.trim());
    if (!allSimulated(list) || each.every(k => k === 'haste')) return null;
    return { upgrade: 'gains', ...grantedKeywords(list), haste: each.includes('haste'), protective: each.every(k => /^(?:hexproof|shroud|indestructible|protection from [a-z]+)$/.test(k)), text: m[0] };
  });
  // ("put a +1/+1 counter on each creature you control and they gain vigilance until end of turn": in the same sentence)
  go(/(?<=\bcounters? on [^.,"]*?) and (?:it|they|that creature|those creatures) gains? ([a-z][a-z, ]*?) until end of turn(?=$|\.)/g, m => {
    const list = m[1].replace(/, and /g, ', ');
    return allSimulated(list) ? { upgrade: 'gains', ...grantedKeywords(list), haste: /\bhaste\b/.test(list), text: m[0].replace(/^ and /, '') } : null;
  });
  go(/if this spell was cast from a graveyard,?/g, () => ({ upgrade: 'castFromGraveyard' }));
  go(/if you control (\w+) or more permanents you don't own,? (?:you may )?/g, m => ({ upgrade: 'notOwned', n: num(m[1]) }));
  go(/if an opponent controls more lands than you,? (?:you may )?/g, () => ({ upgrade: 'opponentMoreLands' }));
  go(/^if ([^,]+), instead (?=search|draw|add|create|put|return|mill)/g, m => ({ upgrade: 'instead', condition: m[1] }));
  go(/if you control (\w+) or more (lands|plains|islands|swamps|mountains|forests|artifacts|creatures|enchantments), (?:you may )?/g, m =>
    ({ upgrade: 'controls', n: num(m[1]), type: m[2] === 'plains' ? 'Plains' : m[2][0].toUpperCase() + m[2].slice(1, -1) }));

  go(new RegExp(`(?<!this spell, |unless you )(?:you may )?sacrifice (a|an|another) ((?:land|creature|artifact|enchantment|nonland permanent)(?:(?:,|,? or) (?:an? )?${SAC_TYPES})*)(?! you don't control)${OR_INSTEAD}`, 'g'),
    m => ({ do: 'sacrifice', what: m[2].replace(/ or an? /g, ' or '), ...(m[1] === 'another' ? { another: true } : {}), ...(m[3] ? { orInstead: m[3] } : {}) }));
  go(/(?:you may )?sacrifice (?:it|~)(?! at the beginning| unless)(?=\.|$)/g, () => ({ do: 'sacrificeSelf' }));
}
