// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';
import { countSpec } from '../amounts.js';
import { takeAmount, takeCondition } from '../clause.js';

// whose spells a cost change is about: "spells you cast", "spells your opponents cast", "spells a player casts" or none
// named ("noncreature spells cost {1} more"): every player's
const WHOSE = [[/ you cast\b/, 'you'], [/ your opponents cast\b/, 'opponents'], [/ (?:a player|each player) casts?\b/, 'each']];
// where the spell is cast from: "from anywhere other than your hand", "from your graveyard (or from exile)", "from exile"
const FROM = [[/ from anywhere other than your hand\b/, 'notHand'], [/ from your graveyard or from exile\b/, 'graveyardOrExile'], [/ from your graveyard\b/, 'graveyard'],
  [/ from graveyards or from exile\b/, 'graveyardOrExile'], [/ from (?:a |their )?graveyards?\b/, 'graveyard'], [/ from exile\b/, 'exile']];
const NTH = { first: 1, second: 2, third: 3 };
const TIMING = { 'your turn': { yourTurn: true }, 'turns other than yours': { not: { yourTurn: true } } };

// "<which spells> cost {N} less / more to cast (for each ...)" → { do: 'costReduction', n, pips, on, whose, more, nth,
// from, spec, condition }, or null for a subject it can't read (the spell itself, "those spells", "that target ...")
function spellCostChange(m) {
  const [, lead, subject, amount, dir, tail] = m;
  let t = ` ${subject} `;
  if (/^ (?:~|this spell|it|that spell|those spells|they|each of them)\b/.test(t)) return null;
  const e = { do: 'costReduction' };
  t = t.replace(/^ the (first|second|third) (.+) each turn $/, (_, w, rest) => { e.nth = NTH[w]; return ` ${rest} `; }).replace(/^ each /, ' ');
  let whose = 'each';
  for (const [re, w] of WHOSE) if (re.test(t)) { whose = w; t = t.replace(re, ' '); break; }
  for (const [re, f] of FROM) if (re.test(t)) { e.from = f; t = t.replace(re, ' '); break; }
  // "each spell you cast that's red or green", "... that's a demon, horror, or nightmare"
  t = t.replace(/^ (spells?)\s+that's (?:an? )?(.+?) $/, (_, s, k) => ` ${k} ${s} `);
  if (!/\bspells?\b/.test(t) || /\b(?:target|that|which|named|with the same|share)\b/.test(t)) return null;
  const kind = t.replace(/\bspells?\b/g, ' ').replace(/\bother\b/, ' ').replace(/\band\/or\b|\band\b/g, 'or').replace(/\s+/g, ' ').trim();
  const on = kind ? parseSubject(kind) : {};
  if (!on || on.yours || on.nth) return null;
  e.on = on;
  if (whose !== 'you') e.whose = whose;
  if (dir === 'more') e.more = true;
  for (const [, k] of amount.matchAll(/\{(\d+|[wubrgcx])\}/g)) {
    if (k === 'x') { if (!tail?.startsWith('where x is')) return null; e.n = 1; e.spec = countSpec(tail); if (!e.spec) return null; }
    else if (/\d/.test(k)) e.n = (e.n ?? 0) + +k;
    else (e.pips ??= {})[k.toUpperCase()] = (e.pips?.[k.toUpperCase()] ?? 0) + 1;
  }
  // ("each spell costs {3} more to cast except during its controller's turn": about the caster's turn, not ours)
  if (tail === "except during its controller's turn") e.notCasterTurn = true;
  else if (lead || (tail && !/^(?:for each|where x is)/.test(tail))) e.condition = TIMING[(lead ?? tail).replace(/^during /, '')];
  if (tail?.startsWith('for each')) {
    const a = takeAmount(tail);
    if (!a || a.rest) return null;
    e.spec = a.value;
  }
  return e;
}

// cost reductions
export function readCosts(sent) {
  const { go } = sent;
  // --- cost reductions: "artifact spells you cast cost {1} less to cast", "spells you cast cost {1} less to cast"
  // "this spell costs {X} less to cast, where X is the total power of creatures you control" (a count)
  go(/^(?:~|this spell) costs \{x\} less to cast, where x is ([^.]+)$/g, m => { const spec = countSpec(m[1]); return spec ? { do: 'selfCostReduction', spec } : null; });
  // a cost change for a kind of spells (rule 601.2f), along its axes: direction (less / more), whose spells (yours,
  // your opponents', every player's), which spells (a kind, a quality, the first or second of a kind each turn, cast from
  // a zone), by how much (generic or colored mana, per counted thing) and a condition ("during your turn")
  // (rule 601.2f: a colored reduction lowers only that color's part, which is how the engine applies it)
  go(/^this effect reduces only the amount of colored mana you pay$/g, () => true);
  // the same for this turn, made by a spell or ability: "historic spells you cast this turn cost {2} less to cast", "the
  // next instant or sorcery spell you cast this turn costs {x} less to cast, where x is ~'s power as this ability resolves"
  // (next: only the next one; fixed: the amount counted as it resolves)
  go(/^(.+? this turn(?: that are .+?)?) costs? ((?:\{(?:\d+|[wubrgcx])\})+) less to cast(?:,? (for each .+|where x is .+?))?$/g, m => {
    if (!(sent.ctx?.activated || (sent.ctx?.when && sent.ctx.when !== 'static'))) return null;
    let next = false;
    const subject = m[1].replace(/ this turn\b/, '').replace(/ that are /, " that's ").replace(/^the next /, () => { next = true; return ''; });
    const fixed = / as this ability resolves$/.test(m[3] ?? '');
    const e = spellCostChange([m[0], null, subject, m[2], 'less', m[3]?.replace(/ as this ability resolves$/, '')]);
    return e && !e.nth ? { ...e, until: 'endOfTurn', ...(next ? { next: true } : {}), ...(fixed ? { fixed: true } : {}) } : null;
  });
  // a tax on the other players' spells aimed at this permanent: "spells your opponents cast that target ~ cost {2} more to
  // cast", "... cost an additional 3 life to cast" (at a table read like ward: a target the others pick only when clearly best)
  go(/^spells your opponents cast that target ~ cost (?:\{(\d+)\} more|an additional (\d+) life) to cast$/g, m =>
    (sent.ctx?.when === 'static' ? { do: 'targetTax', ...(m[1] ? { n: +m[1] } : { life: +m[2] }) } : null));
  go(/^(?:during (your turn|turns other than yours), )?(.+?) costs? ((?:\{(?:\d+|[wubrgcx])\})+) (less|more) to cast(?:,? (for each .+|where x is .+|during your turn|during turns other than yours|except during its controller's turn))?$/g,
    m => (sent.ctx?.activated || (sent.ctx?.when && sent.ctx.when !== 'static') ? null : spellCostChange(m)));
  // "this spell costs {1} less to cast for each artifact you control", "... for each creature on the battlefield",
  // "... for each creature card in your graveyard": the count through the amount reader (n per counted thing)
  go(/^(?:~|this spell) costs \{(\d+)\} less to cast (for each .+)$/g, m => {
    const amount = takeAmount(m[2]);
    return amount && !amount.rest ? { do: 'selfCostReduction', n: +m[1], spec: amount.value } : null;
  });
  // "this spell costs {2} less to cast if you control three or more artifacts", "... during your turn", "during your turn, this spell
  // costs {3} less to cast": the condition through the condition reader (one it can't read leaves the text unread;
  // one about the spell's targets is not a condition it reads)
  // ("this spell costs {2}{U}{U} less to cast during your turn": colored pips too)
  go(/^(?:(?:if|as long as) [^,]+, |during your turn, )?(?:~|this spell) costs ((?:\{(?:\d+|[wubrgc])\})+) less to cast(?: (?:if|as long as) [^,]+| during your turn)?$/g, m => {
    const cond = takeCondition(m[0]);
    if (!cond || !/^(?:~|this spell) costs (?:\{(?:\d+|[wubrgc])\})+ less to cast$/.test(cond.rest)) return null;
    const e = { do: 'selfCostReduction', n: 0, condition: cond.value };
    for (const [, k] of m[1].matchAll(/\{(\d+|[wubrgc])\}/g)) {
      if (/\d/.test(k)) e.n += +k;
      else (e.pips ??= {})[k.toUpperCase()] = (e.pips?.[k.toUpperCase()] ?? 0) + 1;
    }
    return e;
  });
  // the same on an activated ability, about that ability only (self): "this ability costs {1} less to activate for each
  // legendary creature you control", "this ability costs {x} less to activate, where x is ...", "... if <condition>"
  if (sent.ctx?.activated) {
    go(/^this ability costs \{(\d+|x)\} less to activate,? ((?:for each|where x is) .+)$/g, m => {
      const amount = takeAmount(m[2]);
      if (!amount || amount.rest || (m[1] === 'x') !== m[2].startsWith('where')) return null;
      return { do: 'abilityCostReduction', self: true, ...(m[1] === 'x' ? {} : { n: +m[1] }), spec: amount.value };
    });
    go(/^(?:(?:if|as long as) [^,]+, |during your turn, )?this ability costs \{(\d+)\} less to activate(?: (?:if|as long as) [^,]+| during your turn)?$/g, m => {
      const cond = takeCondition(m[0]);
      if (!cond || !/^this ability costs \{\d+\} less to activate$/.test(cond.rest)) return null;
      return { do: 'abilityCostReduction', self: true, n: +m[1], condition: cond.value };
    });
  }
  readCastRestrictions(sent);
}

// Restrictions on casting (rule 101.2: a "can't" beats a "can"): who can't cast which spells, when and from where
// → { do: 'cantCast', who, on, limit, from, condition, until, abilities }. who: 'opponents' | 'each' | 'you' | 'target' (one
// opponent the effect picks); limit: "can't cast more than one spell each turn"; abilities: "... or activate abilities of
// artifacts, creatures, or enchantments" (on: the kind of permanent); sorcery: "can cast spells only any time they could
// cast a sorcery" / "only during their own turns". Restrictions on other players are played at a table.
const CANT_WHO = { 'your opponents': 'opponents', 'each opponent': 'opponents', players: 'each', 'each player': 'each', you: 'you',
  'target player': 'target', 'target opponent': 'target', 'defending player': 'target', 'its controller': 'target', 'that player': 'target' };
const CANT_WHEN = { 'during your turn': { condition: { yourTurn: true } }, 'during combat': { condition: { duringCombat: true } }, 'this turn': { until: 'endOfTurn' },
  'until end of turn': { until: 'endOfTurn' }, 'until your next turn': { until: 'yourNextTurn' } };
const WHO_RE = Object.keys(CANT_WHO).join('|');
// "from graveyards (or libraries / or exile)": the zones a spell may not be cast from
const CANT_FROM = { graveyards: 'graveyard', libraries: 'library', exile: 'exile' };
export function readCastRestrictions(sent) {
  const { go, ctx } = sent;
  const lasting = !!ctx?.activated || (!!ctx?.when && ctx.when !== 'static');
  const timing = (lead, tail) => {
    const t = [lead, tail].filter(Boolean);
    if (t.length > 1) return null;
    const w = t.length ? CANT_WHEN[t[0]] : {};
    // (a lasting effect needs a duration, a static none)
    return w && (lasting ? !!w.until : !w.until) ? w : null;
  };
  go(new RegExp(`^(?:(during your turn|during combat|until your next turn|until end of turn), )?(${WHO_RE}) can't cast (more than one )?(.*?)spells?( with mana value \\d+ or (?:less|greater))?`
    + '( from anywhere other than (?:their|your) hands?| from graveyards(?: or (?:libraries|exile))?)?( or activate abilities of artifacts, creatures, or enchantments)?'
    + '(?: (during your turn|during combat|this turn|until your next turn))?( each turn)?$', 'g'), m => {
    const [, lead, whoText, more, kindText, mv, fromText, abil, tail, each] = m;
    const who = CANT_WHO[whoText];
    if (!!more !== !!each || (who === 'target' && !lasting)) return null;
    const w = timing(lead, tail);
    const on = `${kindText}${mv ?? ''}`.trim() ? parseSubject(`${kindText.trim().replace(/\band\b/g, 'or')}${mv ?? ''}`) : {};
    if (!w || !on || on.yours) return null;
    const from = !fromText ? null : /hand/.test(fromText) ? 'notHand' : [...fromText.matchAll(/graveyards|libraries|exile/g)].map(z => CANT_FROM[z[0]]);
    return { do: 'cantCast', who, on, ...(more ? { limit: 1 } : {}), ...(from ? { from } : {}),
      ...(abil ? { abilities: ['artifact', 'creature', 'enchantment'] } : {}), ...w };
  });
  // "each player who has cast a nonartifact spell this turn can't cast additional nonartifact spells": one of that kind a turn
  go(/^each player who has cast an? (.+?) spell this turn can't cast additional (.+?) spells$/g, m => {
    const on = m[1] === m[2] && !lasting ? parseSubject(m[1]) : null;
    return on ? { do: 'cantCast', who: 'each', on, limit: 1 } : null;
  });
  // "you can cast spells only during your turn and you can cast no more than two spells each turn"
  go(/^you can cast spells only during your turn and you can cast no more than (one|two|three) spells each turn$/g, m =>
    (lasting ? null : [{ do: 'cantCast', who: 'you', on: {}, ownTurn: true }, { do: 'cantCast', who: 'you', on: {}, limit: { one: 1, two: 2, three: 3 }[m[1]] }]));
  // "each opponent can cast spells only any time they could cast a sorcery", "players can cast spells only during their own turns"
  go(/^(each opponent|your opponents|players|each player) can cast spells only (any time (?:they|he or she) could cast a sorcery|during their own turns?)$/g, m =>
    (lasting ? null : { do: 'cantCast', who: CANT_WHO[m[1]], on: {}, [/sorcery/.test(m[2]) ? 'sorcery' : 'ownTurn']: true }));
}
