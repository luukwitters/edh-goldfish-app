// How much of a card a full game (the table: four players, combat, the stack) plays, per piece of text.
//
// understanding(p) → { status, fragments: [{ text, status, reason }] } for a profile from autoProfile():
//   fragment status: played    out-of-scope text the table reads (p.interact, removal in activated abilities, and what
//                              modifies them)
//                    n/a       text that changes nothing in a simulation ("then shuffle"), with the reason
//                    excluded  a rule left out on purpose (docs/archive/rules-coverage.md), with the reason
//                    unplayed  out-of-scope text nothing reads: recognised, but not played (reason: its scope)
//                    missing   text the profiler doesn't recognise ("Not modeled: «...»")
//   card status:     full (nothing unplayed or missing, nothing excluded), excluded (only excluded text left),
//                    partial (something is played or modeled), none
// The goldfish status (p.modeled) counts all out-of-scope text as fine; this one doesn't.
import { tableInteraction, activatedInteraction, TABLE_MODIFIERS, UNCOUNTERABLE_GRANT } from './auto.js';

// Rules left out on purpose, with the reason from docs/archive/rules-coverage.md. First match wins.
export const EXCLUDED = [
  [/\bmutate\b/, 'mutate: a mechanic of its own on few cards'],
  [/the ring tempts you|ring-bearer/, 'the Ring tempts you: a mechanic of its own on few cards'],
  [/switch (?:its|that creature's|target creature's|each creature's)? ?power and toughness/, 'switching power and toughness: one card in the pool'],
  [/\bvotes?\b|will of the council|council's dilemma/, 'voting and politics: left out on purpose'],
];

const excludedReason = text => EXCLUDED.find(([re]) => re.test(text))?.[1] ?? null;

// Text that changes nothing in a simulation, so there is nothing to play. First match wins.
export const NOT_APPLICABLE = [
  [/^(?:then )?shuffle(?: (?:your|their) library)?\.?$|^(?:that player|its owner|its controller|they) shuffles?\.?$/, 'shuffling: libraries are in random order already'],
  [/^choose (?:one|two|three|up to one|up to two|one or more|any number)(?: or both)?\s*—?$/, 'a modal header: the modes are measured one by one'],
  [/^if you search your library this way, shuffle$|^(?:then )?each player who searched (?:their library )?this way shuffles$/, 'shuffling: libraries are in random order already'],
  [/^(?:then )?(?:put|shuffle) the rest (?:on|into) the bottom of (?:your|their) library in (?:a )?random order$/, 'the rest of a look goes to the bottom: the engine does that already'],
  [/^(?:you may )?look at (?:target (?:player|opponent)|each opponent|that player|an opponent|defending player)'s hand$|^(?:target (?:player|opponent)|each opponent|that player|they) reveals? (?:their|his or her) hand$/,
    'looking at a hand: no player keeps hidden information in mind'],
  [/^reveal (?:it|them|that card|those cards)\.?$/, 'revealing: no player keeps hidden information in mind'],
  [/^enchant (?:creature|land|permanent|artifact|player|planeswalker|enchantment|creature you control|creature or vehicle|land you control|[a-z ]+?)$/, "an Aura's target: its other lines are measured"],
];
const notApplicable = text => NOT_APPLICABLE.find(([re]) => re.test(text))?.[1] ?? null;

export function understanding(p) {
  const fragments = [];
  for (const o of p.outOfScope ?? []) {
    const reason = excludedReason(o.text);
    if (o.played || tableInteraction(o, p) || (o.when === 'activated' && activatedInteraction(o)) || TABLE_MODIFIERS.test(o.text)
      || (p.uncounterableSpells && UNCOUNTERABLE_GRANT.test(o.text))) fragments.push({ text: o.text, status: 'played', reason: o.scope });
    else if (notApplicable(o.text)) fragments.push({ text: o.text, status: 'n/a', reason: notApplicable(o.text) });
    else if (reason) fragments.push({ text: o.text, status: 'excluded', reason });
    else fragments.push({ text: o.text, status: 'unplayed', reason: o.scope });
  }
  for (const n of p.notes ?? []) {
    if (!n.startsWith('Not modeled: «')) continue;
    const text = n.slice(14, -1);
    const reason = excludedReason(text);
    fragments.push(reason ? { text, status: 'excluded', reason } : { text, status: 'missing', reason: 'not recognised' });
  }
  // dropped text (after the others: tools pair the first fragments with p.outOfScope by index)
  for (const d of p.dropped ?? []) fragments.push({ text: d.text, status: 'unplayed', reason: `dropped ${d.kind}` });
  const has = s => fragments.some(f => f.status === s);
  // (an Equipment or Aura whose boost is read acts too, even without an effect of its own)
  const acts = p.effects?.length || p.mana || p.land || has('played') || p.types?.includes('Creature') || p.equipBoost || p.auraBoost || p.equip || p.crew;
  const status = has('missing') || has('unplayed') ? (acts ? 'partial' : 'none') : has('excluded') ? 'excluded' : 'full';
  return { status, fragments };
}

