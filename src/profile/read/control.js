// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { num } from './shared.js';
import { subtypeOf } from '../subtypes.js';

// how long a control change lasts (rule 613.1b, 611.2b): the wordings and their effect fields
export const STEAL_DURATION = "until end of turn|until the end of your next turn|for as long as you control ~(?: and ~ remains tapped)?|for as long as ~ remains (?:on the battlefield|tapped)";
export function durationOf(text) {
  if (!text) return {};
  if (text === 'until end of turn') return { until: 'eot' };
  if (text === 'until the end of your next turn') return { until: 'nextTurn' };
  return { while: /remains tapped$/.test(text) ? 'tapped' : 'source' };
}
// the permanent a control change takes, as an effect filter: "creature", "creature or planeswalker", "noncreature
// artifact", "legendary permanent", "nonland permanent", "creature with power 2 or less", "vampire", "artifact, creature,
// or land"; who controls it now ("an opponent controls", "that player controls") says nothing more. null: not read.
const STEAL_TYPES = ['creature', 'artifact', 'enchantment', 'planeswalker', 'land', 'battle'];
export function stealFilter(noun, plural = false) {
  let t = noun.replace(/ (?:an opponent controls|you don't control|that player controls|defending player controls|target opponent controls)$/, '');
  const f = {};
  let m;
  if ((m = t.match(/ with mana value (\d+|x)$/))) { f.minMv = f.maxMv = m[1] === 'x' ? 'X' : +m[1]; t = t.slice(0, m.index); }
  if ((m = t.match(/ with (mana value|power) (\d+|x) or less$/))) { f[m[1] === 'power' ? 'maxPower' : 'maxMv'] = m[2] === 'x' ? (m[1] === 'power' ? null : 'X') : +m[2]; if (f.maxPower === null) return null; t = t.slice(0, m.index); }
  if ((m = t.match(/ with power (\d+) or greater$/))) { f.minPower = +m[1]; t = t.slice(0, m.index); }
  if (/ tokens?$/.test(t)) { f.token = true; t = t.replace(/ tokens?$/, ''); }
  const words = t.split(/,? and\/or |,? or |,? and |, | /).filter(Boolean).map(w => (plural ? w.replace(/s$/, '') : w));
  for (;;) {
    const w = words[0];
    if (w === 'legendary') f.legendary = true;
    else if (w === 'nonlegendary') f.nonlegendary = true;
    else if (/^non(?:land|creature|artifact|enchantment)$/.test(w ?? '')) (f.nonTypes ??= []).push(w.slice(3));
    else if (w === 'nontoken') f.nontoken = true;
    else if (/^non(?:white|blue|black|red|green)$/.test(w ?? '')) (f.nonColors ??= []).push(w.slice(3));
    else break;
    words.shift();
  }
  if (!words.length) return null;
  if (words.length === 1 && words[0] === 'permanent') return f;
  if (words.every(w => STEAL_TYPES.includes(w))) return { type: words.join(' or '), ...f };
  if (words.length === 2 && words[0] === 'creature' && words[1] === 'vehicle') return { type: 'creature', ...f };
  const sub = words.length === 1 && subtypeOf(words[0]);
  return sub && !STEAL_TYPES.includes(sub) ? { subtypes: [sub.charAt(0).toUpperCase() + sub.slice(1)], ...f } : null;
}

// other players' cards: control changes, their libraries and graveyards, the card exiling itself
export function readControl(sent) {
  const { ctx, go } = sent;
  // --- other players' cards
  // a control change until end of turn ("gain control of target creature until end of turn", "untap target creature and
  // gain control of it until end of turn"): `until: 'eot'`, it goes back to its controller in the cleanup; "untap that
  // creature" and "it gains haste" that follow are upgrades (applyEffects: untap, haste)
  go(/^(?:(untap) target (creature|artifact|permanent|nonland permanent|artifact or creature) and gain control of it|gain control of (?:up to one )?target (creature|artifact|enchantment|nonland permanent|permanent|artifact or creature|creature or vehicle)( with mana value (\w+) or less)?(?: an opponent controls| you don't control)?) until end of turn$/g, m => {
    const kind = m[2] ?? m[3];
    const type = kind === 'creature or vehicle' ? 'creature' : ['creature', 'artifact', 'enchantment', 'artifact or creature'].includes(kind) ? kind : null;
    return { do: 'gainControl', until: 'eot', ...(m[1] ? { untap: true } : {}), filter: { ...(type ? { type } : {}), ...(m[5] ? { maxMv: m[5] === 'x' ? 'X' : num(m[5]) } : {}) } };
  });
  go(/^untap (?:that creature|that permanent|it|those creatures)$/g, m => ({ upgrade: 'untapTaken', text: m[0] }));
  // a control change of one or more targets with its duration (rule 613.1b): "gain control of target creature for as long
  // as you control ~" / "... as long as ~ remains on the battlefield" (while: 'source', it goes back when the source
  // leaves), "... as long as ~ remains tapped" (while: 'tapped', back when the source untaps), "until the end of your
  // next turn" (until: 'nextTurn'), "until end of turn, untap that creature, and it gains haste until end of turn";
  // without a duration it is for good. "up to two target creatures", "x target creatures": n targets.
  go(new RegExp(`gain control of (?:(up to (?:one|two|three)|one|two|three|x) )?target ([a-z0-9 ,'/-]+?)(?: (${STEAL_DURATION}))?(, untap (?:that creature|it), and it gains haste until end of turn)?$`, 'g'), m => {
    if (sent.covered[m.index]) return null;
    const filter = stealFilter(m[2], !!m[1] && m[1] !== 'up to one' && m[1] !== 'one');
    if (!filter) return null;
    const n = m[1] ? (m[1] === 'x' ? 'X' : num(m[1].replace('up to ', ''))) : 1;
    return { do: 'gainControl', ...durationOf(m[3]), ...(m[4] ? { untap: true, haste: true } : {}), ...(n !== 1 ? { n } : {}), filter };
  });
  // every permanent the filter allows: "gain control of all artifacts that player controls" / "... target opponent
  // controls" (all: 'one'), "gain control of all creatures until end of turn", "... your opponents control" (all: 'each'),
  // "gain control of all dragons, then untap all dragons" (untap)
  go(new RegExp(`^(?:you )?gain control of (?:all|each) ([a-z0-9 ,'/-]+?)(?: (target player|target opponent|that player) controls| your opponents control)?(?: (until end of turn))?(, then untap (?:all|them|those)[a-z ]*)?$`, 'g'), m => {
    if (sent.covered[m.index] || / (?:you|they) own$/.test(m[1])) return null;
    const filter = stealFilter(m[1], true);
    return filter ? { do: 'gainControl', all: m[2] ? 'one' : 'each', ...durationOf(m[3]), ...(m[4] ? { untap: true } : {}), filter } : null;
  });
  // giving a permanent away (rule 613.1b): "target opponent gains control of ~" (what: 'self'; also "an opponent",
  // "target player", "that player", "they", "you may have target opponent gain control of it"), "target player gains
  // control of target permanent you control" (filter: our least useful one; n for "up to three"), "... of all other
  // permanents you control" (what: 'allOther'). For good: it never comes back.
  const GIVER = "(?:(?:you may have )?(?:an opponent|target opponent|target player(?: other than ~'s owner)?|that player|they) (?:gains?|gain) control of )";
  go(new RegExp(`^${GIVER}(?:~|it)$`, 'g'), () => ({ do: 'giveControl', what: 'self' }));
  // to the player who has the most of something (to: { most: 'life' | 'creatures' | a creature type } or { least: 'life' }):
  // "if a player has more life than each other player, the player with the most life gains control of ~", "the player
  // with the lowest life total gains control of ~" (a tie: you choose one of them), "the player who controls the most
  // wizards gains control of ~"; nothing happens when that player is you
  go(/^(?:if a player (?:has more life|controls more ([a-z]+)) than each other player, )?the player (?:with the (most|lowest) life(?: total)?|who controls the most ([a-z]+)) gains control of ~$/g, m => {
    const what = m[2] === 'lowest' ? null : m[2] ? 'life' : m[3] === 'creatures' ? 'creatures' : subtypeOf(m[3]);
    if (m[2] !== 'lowest' && !what) return null;
    return { do: 'giveControl', what: 'self', to: m[2] === 'lowest' ? { least: 'life' } : { most: what === 'creatures' || what === 'life' ? what : what.charAt(0).toUpperCase() + what.slice(1) } };
  });
  go(/^if two or more players are tied for lowest life total, you choose one of them, and that player gains control of ~$/g, () => true);
  go(new RegExp(`^${GIVER}all other permanents you control$`, 'g'), () => ({ do: 'giveControl', what: 'allOther' }));
  go(new RegExp(`^${GIVER}(?:(up to (?:one|two|three)|one|two|three) )?(another )?target ([a-z0-9 ,'/-]+?) you control$`, 'g'), m => {
    const filter = stealFilter(m[3], !!m[1] && !/one$/.test(m[1]));
    return filter ? { do: 'giveControl', filter, ...(m[1] && !/one$/.test(m[1]) ? { n: num(m[1].replace('up to ', '')) } : {}), ...(m[1]?.startsWith('up to') ? { upTo: true } : {}), ...(m[2] ? { other: true } : {}) } : null;
  });
  // control goes back to the owners (rule 613.1b): "each player gains control of all creatures they own" (who: 'each':
  // what others took from us comes back and what we took goes back), "gain control of all permanents you own" (who:
  // 'you': only ours come back)
  go(/^each player gains control of (?:all|each) ([a-z ,-]+?) they own$/g, m => { const filter = stealFilter(m[1], true); return filter ? { do: 'ownersControl', who: 'each', filter } : null; });
  go(/^(?:you )?gain control of all ([a-z ,-]+?) you own$/g, m => { const filter = stealFilter(m[1], true); return filter ? { do: 'ownersControl', who: 'you', filter } : null; });
  // exchange of control (rule 701.12b): one permanent of ours for one of another player's, both for good; when one of
  // them is gone nothing is exchanged. "exchange control of ~ and target creature an opponent controls" (give: 'self'),
  // "... of target artifact or creature you control and target creature an opponent controls with power 3 or less"
  // (give: our least useful one the filter allows), "... of two target creatures" (ours for theirs, the same filter;
  // share: "that share a card type"). upTo: "up to one target"; may: "you may exchange" (only when it gains us more).
  const NOUN = "([a-z0-9 ,'/-]+?)";
  go(new RegExp(`^(you may )?exchange control of ~ and (up to one )?target ${NOUN}$`, 'g'), m => {
    const filter = stealFilter(m[3]);
    return filter ? { do: 'exchangeControl', give: 'self', filter, ...(m[2] ? { upTo: true } : {}), ...(m[1] ? { may: true } : {}) } : null;
  });
  go(new RegExp(`^(you may )?exchange control of target ${NOUN} you control and target ${NOUN}(?: an opponent controls| you don't control)?(?: with (?:mana value|power) [^,]*)?$`, 'g'), m => {
    const give = stealFilter(m[2]);
    const tail = m[0].match(/ with (mana value|power) (\d+) or less$/);
    const filter = stealFilter(m[3] + (tail ? ` with ${tail[1]} ${tail[2]} or less` : ''));
    if (/ with /.test(m[0]) && !tail) return null;
    return give && filter ? { do: 'exchangeControl', give: { filter: give }, filter, ...(m[1] ? { may: true } : {}) } : null;
  });
  go(new RegExp(`^(you may )?exchange control of two target ${NOUN}(?: that share a (?:card|permanent) type| controlled by different players)?$`, 'g'), m => {
    const share = /share a (?:card|permanent) type$/.test(m[0]);
    const filter = stealFilter(m[2], true);
    return filter ? { do: 'exchangeControl', give: { filter }, filter, ...(share ? { share: true } : {}), ...(m[1] ? { may: true } : {}) } : null;
  });
  go(/gain control of (?:up to one )?target (creature|artifact|enchantment|nonland permanent|permanent|artifact or creature)( with mana value (\w+) or less)?(?: an opponent controls| you don't control)?(?![^.]*until end of turn)/g, m => (sent.covered[m.index] ? null : {
    do: 'gainControl', filter: { ...(['creature', 'artifact', 'enchantment', 'artifact or creature'].includes(m[1]) ? { type: m[1] } : {}), ...(m[3] ? { maxMv: m[3] === 'x' ? 'X' : num(m[3]) } : {}) } }));
  go(/search target opponent's library for (?:a|an) (creature|artifact|enchantment|land|) ?card and put (?:that card|it) onto the battlefield under your control/g, m => ({
    do: 'opponentLibraryToBattlefield', filter: m[1] ? { type: m[1] } : {} }));
  go(/(?:you may )?cast target (instant or sorcery|instant|sorcery) card from an opponent's graveyard without paying its mana cost/g, m => ({
    do: 'opponentCards', zone: 'graveyard', who: 'target', filter: { type: m[1] }, keep: 1, free: true, until: 'now' }));

  go(/^exile ~$/g, () => ctx.isSpell ? true : { do: 'blinkSelf' });
  go(/return (?:it|~) to the battlefield (?:tapped )?under its owner's control at the beginning of the next end step/g, () => true);

}
