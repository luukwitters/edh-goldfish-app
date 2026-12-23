// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { grantedKeywords, allSimulated, SUBJECT_WHENS } from './shared.js';
import { readCopyExcept, readCopyObject, takeUnread } from '../copy.js';

// layers (rule 613): a permanent that becomes a creature, base power and toughness, copies of a permanent
export function readLayers(sent) {
  const { s, go, found, oos } = sent;
  // layers (rule 613): "until end of turn, ~ becomes a 3/3 red and green Elemental creature with flying. It's still a
  // land", "target land you control becomes a 0/0 Elemental creature with haste", "target token you control becomes a
  // green Bear creature with base power and toughness 4/4", "target creature has base power and toughness 1/1 until end
  // of turn": types (layer 4), keywords (6), base power and toughness (7b)
  const layerOf = (who, pt, words, kws, eot) => {
    const w = (words ?? '').replace(/\b(?:white|blue|black|red|green|colorless|and|legendary)\b/g, ' ').trim().split(/\s+/).filter(Boolean);
    const types = w.filter(x => ['artifact', 'enchantment', 'land'].includes(x)).map(x => x[0].toUpperCase() + x.slice(1));
    const subtypes = w.filter(x => !['artifact', 'enchantment', 'land'].includes(x)).map(x => x[0].toUpperCase() + x.slice(1));
    const k = (kws ?? '').replace(/, and /g, ', ');
    const allTypes = /all creature types/.test(k);
    const keywords = allTypes ? ['changeling'] : [...(grantedKeywords(k).keywords ?? []), ...(/\bhaste\b/.test(k) ? ['haste'] : [])];
    if (k && !allTypes && !allSimulated(k)) return null;
    const target = /target/.test(who);
    return { do: 'layer', who: target ? 'target' : 'self', ...(target ? { ...(/token/.test(who) ? { tokenOnly: true } : {}), filter: { type: /land/.test(who) ? 'land' : /token/.test(who) ? 'permanent' : /artifact/.test(who) ? 'artifact' : 'creature' }, theirs: /opponent controls/.test(who) } : {}),
      creature: true, types, subtypes, keywords, ...(pt ? { power: +pt[0], toughness: +pt[1] } : {}), ...(eot ? { eot: true } : {}) };
  };
  const WHO = '(~|target (?:land|creature|token|artifact|noncreature artifact)(?: you control| an opponent controls)?)';
  // (an ability in quotes - 'with "whenever this creature attacks, ..."' - is not given: it stays out of scope)
  go(new RegExp(`^(until end of turn, )?${WHO} becomes an? (\\d+)\\/(\\d+) ([a-z ,]*?)creature(?: with ([a-z ,]+?|"[^"]*"?))?( until end of turn)?(?:\.? it's still a land)?$`, 'g'), m => {
    const quoted = m[6]?.startsWith('"');
    if (quoted) {
      oos.push({ scope: 'combat', text: m[6].replace(/"/g, '') });
      // (effects other patterns found inside the quotes belong to the granted ability, not to this one)
      const from = m.index + m[0].indexOf('"'), to = from + m[6].length;
      for (let k = found.length - 1; k >= 0; k--) if (found[k].i >= from && found[k].i < to) found.splice(k, 1);
    }
    return layerOf(m[2], [m[3], m[4]], m[5], quoted ? null : m[6], m[1] || m[7]);
  });
  go(new RegExp(`^(until end of turn, )?${WHO} becomes an? ([a-z ,]*?)creature with base power and toughness (\\d+)\\/(\\d+)(?: in addition to its other (?:colors and )?types)?( until end of turn)?$`, 'g'), m =>
    layerOf(m[2], [m[4], m[5]], m[3], null, m[1] || m[6]));
  go(new RegExp(`^(until end of turn, )?${WHO} has base power and toughness (\\d+)\\/(\\d+)( until end of turn)?$`, 'g'), m => {
    const e = layerOf(m[2], [m[3], m[4]], '', null, m[1] || m[5]);
    return e && { ...e, creature: false };
  });
  go(/^it's still a land$/g, () => true);
  // copy effects (layer 1, rule 707): "~ becomes a copy of target creature (until end of turn)", "target creature you
  // control becomes a copy of another target creature", "~ becomes a copy of target artifact or creature card in your
  // graveyard", with the effect's exceptions ("except it has this ability", src/profile/copy.js)
  go(/^(until end of turn, )?(?:you may have )?(~|target creature you control) becomes? a copy of (.+?)( until end of turn)?(,? except .+)?$/g, m => {
    // "becomes a copy of that creature" in a trigger about a creature (one that entered, or died: as it last existed):
    // the subject; elsewhere "that creature" refers to something this reader can't see, and stays unread
    const subject = /^that (?:creature|permanent)$/.test(m[3]) && (SUBJECT_WHENS.includes(sent.ctx?.when) || sent.ctx?.when === 'creatureDies');
    const what = subject ? { of: 'subject', filter: {} } : readCopyObject(m[3]);
    const mods = m[5] ? readCopyExcept(m[5]) : {};
    if (!what) return null;
    if (!mods) oos.push({ scope: 'other', text: m[5].replace(/^[,\s]+/, '') });    // exceptions not read: copied without them
    for (const u of takeUnread(mods)) oos.push({ scope: 'other', text: u });
    return { do: 'copyOf', who: m[2] === '~' ? 'self' : 'target', ...what, ...(what.filter.nonlegendary ? { nonlegendary: true } : {}), ...(m[1] || m[4] ? { eot: true } : {}),
      ...(mods && Object.keys(mods).length ? { mods } : {}) };
  });
}
