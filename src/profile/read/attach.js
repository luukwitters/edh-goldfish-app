// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';

// what a permanent can be attached to: a creature, or a kind of creature ("target legendary creature you control",
// "target knight you control"); null for anything else (a land, a player, an opponent's creature)
function creatureOfYours(text) {
  const on = parseSubject(text);
  if (!on?.yours) return null;
  if (!(on.types?.includes('creature') || (on.subtypes?.length && !on.types))) return null;
  return on;
}

// what an effect may attach our Equipment or Aura to: a creature of ours as above, or a creature or permanent with no
// controller named ("target creature", "target attacking creature", "target permanent or player"): the pilot picks one of ours
function attachTarget(text) {
  if (/^(?:creature|attacking creature|permanent or player|permanent)$/.test(text)) return { types: ['creature'], ...(/attacking/.test(text) ? { attacking: true } : {}) };
  return creatureOfYours(text);
}

// attach (rule 701.3): an Equipment or Aura of ours put on a creature of ours by an effect, not by its equip cost.
// { do: 'attach', what, to, which?, equipment?, upTo? }
//   what: 'self' (the Equipment or Aura whose ability it is: "attach ~ to target creature you control"),
//         'subject' (the one that triggered it: "whenever ~ or another Equipment you control enters, attach that
//         Equipment to ..."), 'chosen' (one of ours the pilot picks, `equipment` a subject: "attach target Equipment
//         you control to ...")
//   to:   'target' (the creature of ours the pilot picks, `which` a subject), 'subject' (the creature that triggered it),
//         'self' (the creature whose ability it is)
// "attach ~ to it" after an effect that put a creature onto the battlefield is an upgrade (applyEffects: attachRef)
export function readAttach(sent) {
  const { s, ctx, go } = sent;
  const SELF = '(?:~|it|this (?:equipment|aura))';
  // the card itself onto a creature the pilot picks
  if (ctx?.attacher) go(new RegExp(`(?:^|,? then |^then )(?:you may )?attach ${SELF} to (up to one )?target ([a-z' -]+?)$`, 'g'), m => {
    const which = creatureOfYours(m[2]);
    return which ? { do: 'attach', what: 'self', to: 'target', which, ...(m[1] || /you may attach/.test(m[0]) ? { upTo: true } : {}) } : null;
  });
  // the card itself onto what entered or triggered ("create a 1/1 token, then attach ~ to it", "whenever a creature you
  // control enters, you may attach ~ to it")
  if (ctx?.attacher) go(new RegExp(`(?:^|,? (?:and |then )|^then )(?:you may )?attach ${SELF} to (?:it|that creature|that token)$`, 'g'), m => ({ upgrade: 'attachRef', what: 'self', ...(/you may/.test(m[0]) ? { upTo: true } : {}), text: m[0].replace(/^,? /, '') }));
  // the Equipment or Aura that triggered it onto a creature the pilot picks
  go(/^(?:you may )?attach that (?:equipment|aura) to (up to one )?target ([a-z' -]+?)$/g, m => {
    const which = creatureOfYours(m[2]);
    return which ? { do: 'attach', what: 'subject', to: 'target', which, upTo: true } : null;
  });
  // an Equipment or Aura of ours the pilot picks, onto a creature of ours ("attach target Equipment you control to target
  // creature you control", "attach target Aura or Equipment you control to ...") or onto this creature ("attach up to one
  // target Equipment you control to ~"); n 'all': "attach any number of Auras and Equipment you control to ...", "attach
  // all Equipment you control to ~" (control of an Equipment doesn't change, 701.3: only ours are moved here)
  go(/^(?:you may )?attach (up to one target|target|an|any number of(?: target)?|all) (equipment|auras?|auras? (?:or|and|and\/or) equipment)(?: you control)? to (?:(up to one )?target ([a-z' -]+?)|~|it|that creature)$/g, m => {
    const equipment = { yours: true, subtypes: /aura/.test(m[2]) ? (/equipment/.test(m[2]) ? ['aura', 'equipment'] : ['aura']) : ['equipment'] };
    const all = /^(?:any number|all)/.test(m[1]) ? { n: 'all' } : {};
    if (m[4]) { const which = attachTarget(m[4]); return which ? { do: 'attach', what: 'chosen', equipment, to: 'target', which, upTo: true, ...all } : null; }
    // ("to that creature": the creature that entered; "to it" when ~ itself enters, with nothing made before it)
    if (/ that creature$/.test(m[0])) return ctx?.when === 'permanentEnters' ? { do: 'attach', what: 'chosen', equipment, to: 'subject', upTo: true, ...all } : null;
    if (/ ~$/.test(m[0]) || ctx?.when === 'attack' || ctx?.activated || (ctx?.when === 'etb' && !/\bcreate\b|onto the battlefield/.test(s))) return ctx?.isSpell ? null : { do: 'attach', what: 'chosen', equipment, to: 'self', upTo: true, ...all };
    return Object.keys(all).length ? null : { upgrade: 'attachRef', what: 'chosen', text: m[0] };
  });
}
