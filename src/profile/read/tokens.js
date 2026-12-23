// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseToken, TOKEN_COUNT } from '../tokens.js';
import { readCopyExcept, readCopyObject } from '../copy.js';

const NUMS = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5 };

// token making: counted tokens, tokens with a quoted ability, token copies
export function readTokens(sent) {
  const { s, go, oos } = sent;
  // "create a number of 1/1 soldier tokens equal to the number of +1/+1 counters on it" is a variable amount too
  go(new RegExp(`create (?:a number of|${TOKEN_COUNT}) (?:tapped )?(?:\\d+\\/\\d+ [a-z ,'-]+? (?:artifact |enchantment )?creature tokens?(?:(?: with| that's| that are| named)[^".]*)?(?:"[^"]+")?|(?:[a-z]+ ){1,3}?(?:artifact )?land tokens?(?: named [^"]*?(?= with "|[.,]|$))?(?: with "[^"]+")?|(?:food|blood|gold|powerstone|junk|lander|map|shard|incubator) tokens?)( for each [^.,]+| equal to [^.,]+|,? where x is [^.]+)?`, 'g'), m => {
    // (the count after "that's tapped and attacking" is in the token's own clause: "... attacking for each experience counter you have")
    const count = m[1] ?? (/ '/.test(m[0]) ? '' : m[0]).match(/(?<= tokens?\b(?:(?! ')[^,"])*) for each [^.,"]+$/)?.[0];
    const t = parseToken(m[0].replace(/( for each [^.,]+| equal to [^.,]+|,? where x is [^.]+)$/, '').replace(/^create a number of /, 'create that many '));
    const n = count || (t?.n === 'x' && /where x is/.test(s)) ? 'variable' : t?.n === 'x' ? 'X' : t?.n === 'that many' ? 'variable' : t?.n;
    // a token whose own (quoted) ability the profiler can't play is not a token we can build: the sentence stays unread
    // (an out-of-scope part of its abilities, such as "each opponent ...", is the card's out-of-scope text too)
    // (only the card's own quoted text: a predefined token's rules text and a keyword-only token stay as before)
    if (t?.colors && t.profile.tokenText && (t.profile.modeled !== 'full' || t.profile.dropped?.some(d => d.kind === 'condition'))) return null;
    if (t) oos.push(...t.profile.outOfScope.filter(o => !(o.scope === 'interaction' && t.profile.effects.some(e => e.do === 'interaction'))).map(o => ({ scope: o.scope, text: o.text })));
    return t ? { do: 'createToken', n, ...(t.tapped ? { tapped: true } : {}), ...(t.attacking ? { attacking: true } : {}), token: t.profile } : null;
  });
  // a named token: "create <name>, a legendary 20/20 black Avatar creature token with flying and indestructible"
  go(/create [a-z][a-z' -]*?, a (?:legendary )?\d+\/\d+ [a-z ,'-]+? (?:artifact |enchantment )?creature token(?: with [^".]*)?/g, m => {
    const t = parseToken(m[0]);
    return t ? { do: 'createToken', n: 1, token: t.profile } : null;
  });
  go(/^(?:it has|they have|those tokens have|that token has) "([^"]+)"/g, m => ({ upgrade: 'tokenAbility', text: m[1] }));
  // the exceptions of a copy effect (rule 707.9), on the copy effect before them: "..., except it has haste"
  go(/(?<=\bcop(?:y|ies) of [^"]*?),? except (?:that )?.+$/g, m => { const mods = readCopyExcept(m[0]); return mods ? { upgrade: 'copyExcept', mods, text: m[0].replace(/^[,\s]+/, '') } : null; });
  // a token copy of each permanent of a group: "for each creature token you control, create a token that's a copy of that
  // creature", "for each creature target player controls, ...", "... you control of the chosen type, ..."
  go(/\bfor each (nontoken |other )?(creature token|token|creature|artifact|artifact token|enchantment|permanent|land)( you control| target player controls| target opponent controls| an opponent controls)?( of the chosen type)?, (?:you may )?create a (tapped )?token that's a copy of (?:that|it) (?:creature|permanent|token|artifact|enchantment|land)\b/g, m => {
    const kind = m[2].replace(/ ?token$/, '') || 'permanent';
    const filter = { type: kind, ...(/token/.test(m[2]) ? { token: true } : {}), ...(m[1] === 'nontoken ' ? { nontoken: true } : {}), ...(m[4] ? { chosenType: true } : {}) };
    const whose = !m[3] || m[3] === ' you control' ? 'you' : 'opponent';
    return { do: 'createTokenCopy', of: 'each', filter, whose, ...(m[5] ? { tapped: true } : {}) };
  });
  // token copies (rule 707): "create a token that's a copy of ~ / target artifact or creature you control / enchanted
  // creature", "create two tapped tokens that are copies of another target creature you control", "x tokens"
  go(new RegExp(`\\b(?:you )?create (a|one|two|three|four|five|x) (tapped )?tokens? that(?:'s| are) (?:a )?cop(?:y|ies) of (~|enchanted creature|equipped creature|(?:another |up to one (?:other )?)?target [^.,]*?)(?= except|,|$)`, 'g'), m => {
    if (/card in/.test(m[3])) return null;
    const n = m[1] === 'x' ? 'X' : (NUMS[m[1]] ?? 1);
    const base = { do: 'createTokenCopy', ...(n !== 1 ? { n } : {}), ...(m[2] ? { tapped: true } : {}) };
    if (m[3] === '~') return { ...base, of: 'self', filter: {} };
    if (/^(?:enchanted|equipped) /.test(m[3])) return { ...base, of: 'attached', filter: {} };
    // "target token you control": a token only
    if (/\btokens?\b/.test(m[3])) return { ...base, of: 'bestToken', filter: { type: /creature/.test(m[3]) ? 'creature' : 'permanent' } };
    const what = readCopyObject(m[3]);
    return what && { ...base, of: 'best', ...what };
  });
  go(/\bpopulate\b/g, () => ({ do: 'createTokenCopy', of: 'bestToken', filter: { type: 'creature' } }));
  go(/create a token that's a copy of (?:target|a|up to one target) creature card in (your|a) graveyard/g, m =>
    ({ do: 'reanimateCopy', from: m[1] === 'your' ? 'own' : 'any', sticks: true, filter: { type: 'creature' } }));
  go(/exile (?:up to one )?target creature card from (your|a) graveyard/g, m => ({ do: 'exileForCopy', from: m[1] === 'your' ? 'own' : 'any' }));
  // a copy of what this ability refers to: the card it exiled, or the permanent that triggered it ("whenever a nontoken
  // creature you control enters, create a token that's a copy of that creature")
  go(/(?<!\bfor each [^.]*?, (?:you may )?)\b(?:you may |you )?create (a|one|two|three) (tapped )?tokens? that(?:'s| are) (?:a )?cop(?:y|ies) of (it|that card|that creature|that artifact|that permanent|that token|the exiled card)(?=$|,)/g, m =>
    ({ upgrade: 'copyOfExiled', text: m[0].trim(), ...(NUMS[m[1]] > 1 ? { n: NUMS[m[1]] } : {}), ...(m[2] ? { tapped: true } : {}), ...(/^(?:it|that card)$/.test(m[3]) ? {} : { named: true }) }));
  go(/(?:sacrifice|exile) (?:it|that creature|the creature|them|that token|those tokens|all tokens created this way) at the beginning of the next (?:end step|cleanup step)/g, () => ({ upgrade: 'temporary' }));
  // a token made for one combat: "exile that token at end of combat" (gone at the end step, a little late)
  go(/(?:sacrifice|exile) (?:that token|those tokens) at end of combat/g, () => ({ upgrade: 'temporary' }));
}
