// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';
import { countSpec } from '../amounts.js';
import { grantedKeywords, allSimulated, SUBJECT_WHENS } from './shared.js';

// pumps and keywords until end of turn: one creature, the team, a kind, an attached creature, several targets; haste, extra combats
export function readPump(sent) {
  const { s, ctx, go, out } = sent;
  // one creature's keywords until end of turn: "target creature gains lifelink until end of turn", "~ gains indestructible
  // until end of turn" (a pump of +0/+0 with keywords; haste for one creature: grantHaste below)
  go(/^(?:up to one )?(target creature(?: you control)?|~|this creature) gains? ([a-z][a-z, ]*?) until end of turn$/g, m => {
    const list = m[2].replace(/, and /g, ', ');
    const k = grantedKeywords(list);
    // (protection for another creature - hexproof, shroud, indestructible - is interaction: src/profile/interaction.js)
    if (/target/.test(m[1]) && /hexproof|shroud|indestructible/.test(list)) return null;
    if (/\bhaste\b/.test(list) || !k.keywords || !allSimulated(list)) return null;
    return { do: 'pump', power: 0, ...k, who: /target/.test(m[1]) ? 'target' : 'self', ...(/target/.test(m[1]) ? { filter: { type: 'creature' } } : {}) };
  });
  // "target creature can't be blocked this turn": evasion for one creature until end of turn
  go(/^(?:up to one )?(target creature(?: you control)?|~|this creature) can't be blocked this turn$/g, m =>
    ({ do: 'pump', power: 0, keywords: ['unblockable'], who: /target/.test(m[1]) ? 'target' : 'self', ...(/target/.test(m[1]) ? { filter: { type: 'creature' } } : {}) }));
  // "all creatures gain trample and haste until end of turn": summoning-sick creatures can attack and tap now
  go(/^(?:all creatures|creatures you control|other creatures you control) gain (?:[a-z, ]+ and )?haste(?: and [a-z, ]+)? until end of turn$/g, () => ({ do: 'grantHaste', filter: { type: 'creature' } }));
  // a static haste for the team ("creatures you control have haste"): the engine's static grantHaste
  go(/^(?:other )?creatures you control have haste$/g, () => ({ do: 'grantHaste', filter: { type: 'creature' } }));
  // pumps: "~ gets +1/+0 until end of turn", "creatures you control get +2/+0 until end of turn", "target creature gets +3/+3
  // until end of turn": extra combat damage when it happens before combat (other granted keywords stay combat)
  const P = '\\+(\\d+|x)\\/[+-](?:\\d+|x)';
  const pumpOf = (m, who, extra) => {
    const tm = m[0].match(/\/([+-])(\d+|x)/), toughness = !tm ? 0 : tm[2] === 'x' ? 'X' : (tm[1] === '-' ? -1 : 1) * +tm[2];
    const given = grantedKeywords(m[0].match(/gains? ([a-z, ]+?) until end of turn/)?.[1]);
    if (m[1] === '0' && !(toughness > 0) && !given.keywords) return null;
    const e = { do: 'pump', power: m[1] === 'x' ? 'X' : +m[1], ...(toughness ? { toughness } : {}), ...given, who, ...(who !== 'self' ? { filter: { type: 'creature' } } : {}) };
    return /\bhaste\b/.test(extra ?? '') && who === 'all' ? [e, { do: 'grantHaste', filter: { type: 'creature' } }] : e;
  };
  // ("... until end of turn and can't be blocked this turn": evasion with it, the keyword unblockable)
  go(new RegExp(`^(?:if you do, )?(?:~|this creature|it) gets ${P}(?: and gains [a-z, ]+)? until end of turn( and can't be blocked this turn)?$`, 'g'), m => {
    const e = pumpOf(m, 'self');
    return e && m[2] ? { ...e, keywords: [...(e.keywords ?? []), 'unblockable'] } : e;
  });
  // another combat: "after this phase, there is an additional combat phase", with "untap all creatures you control"
  go(/(?:after this (?:main )?phase, )?there(?: is|'s) an additional combat phase(?: after this phase)?(?: followed by an additional main phase)?/g, () => ({ do: 'extraCombat' }));
  go(/untap (?:all|each) (?:other )?(?:attacking )?creatures?(?: you control| that attacked this turn)?/g, () => ({ do: 'untapCreatures' }));
  // haste for one creature: "target creature gains haste until end of turn" ("it gains haste" is not read here: "it" can
  // be a creature taken from an opponent)
  go(/^(?:up to one )?target creature(?: you control)? gains (?:[a-z, ]+ and )?haste(?: and [a-z, ]+)?(?: until end of turn)?$/g, () => ({ do: 'grantHaste', one: true, filter: { type: 'creature' } }));
  // "target creature becomes red and gains haste until end of turn": the colour change is no play value
  go(/^(?:up to one )?target creature becomes (?:white|blue|black|red|green|colorless) and gains haste(?: until end of turn)?$/g, () => ({ do: 'grantHaste', one: true, filter: { type: 'creature' } }));
  // haste for the permanent itself ("{B}: ~ gains haste until end of turn", a mode "this creature gains haste ..."): only that one
  go(/^(?:~|this creature) gains haste(?: until end of turn)?$/g, () => ({ do: 'grantHaste', self: true, filter: { type: 'creature' } }));
  // a pump for the team or one kind of creature, until end of turn: "creatures you control get +2/+0 until end of turn",
  // "non-human creatures you control get ...", "until end of turn, creatures you control gain trample and get +x/+x, where x is
  // the number of creatures you control" (a count: e.per, power and toughness per counted thing), "attacking creatures you
  // control get +1/+1 until end of turn for each ..." (on.attacking: only creatures in this combat). Riders the engine
  // doesn't play keep the line out of scope; "+x/+x" without a count is X as paid.
  // (after "if x is 10 or more, ": the bare condition is attached below, as for any effect)
  // Without "you control" ("attacking creatures get +2/+0 until end of turn", "white creatures get +2/+0 ...", "all creatures
  // get +1/+1 ...") it pumps every player's creatures of that kind; only ours fight here, so it is read the same way.
  go(new RegExp(`(?:^|(?<=^if [^,]+, ))(until end of turn, )?(?:all )?(other )?(attacking )?((?:[a-z-]+ )?creatures(?: you control)?|(?!creatures)[a-z]+s(?: you control)?)(?: gain ([a-z, ]+?) and)? get ${P}(?: and gain ([a-z, ]+?))?( until end of turn)?(?: for each ([^,]+?)|,? where x is ([^,]+?))?$`, 'g'), m => {
    if (!m[1] && !m[8]) return null;
    if (!/ you control$/.test(m[4]) && /^(?:those|these|blocking|tapped|untapped|target|enchanted|equipped) /.test(m[4])) return null;
    const on = parseSubject(m[4]);
    const rider = [m[5], m[7]].filter(Boolean).join(', ');
    if (!on || (rider && !allSimulated(rider))) return null;
    const count = m[9] ?? m[10];
    const per = count ? countSpec(count) : null;
    if (count && !per) return null;
    const pm = m[0].match(/\+(\d+|x)\/([+-])(\d+|x)/);
    if (!per && (pm[1] === 'x' ? !['x', '0'].includes(pm[3]) : pm[3] === 'x')) return null;      // "+x/+1" without a count: not read
    const sign = pm[2] === '-' ? -1 : 1;
    const power = pm[1] === 'x' ? (per ? 1 : 'X') : +pm[1];
    const toughness = pm[3] === 'x' ? (per ? sign : 'X') : sign * +pm[3];
    const e = { do: 'pump', power, ...(toughness ? { toughness } : {}), ...(per ? { per } : {}), ...grantedKeywords(rider || undefined), who: 'all', filter: { type: 'creature' } };
    if (power === 0 && !(toughness > 0) && !e.keywords) return null;
    const plain = on.yours && on.types?.join() === 'creature' && Object.keys(on).length === 2;     // all our creatures: the filter does it
    const scope = { ...(plain ? {} : on), ...(m[2] ? { another: true } : {}), ...(m[3] ? { attacking: true } : {}) };
    if (Object.keys(scope).length) e.team = scope;     // (not `on`: a trigger's own event filter lives there)
    return /\bhaste\b/.test(rider) ? [e, { do: 'grantHaste', filter: { type: 'creature' } }] : e;
  });
  // keywords for the team: "creatures you control gain flying, vigilance, and double strike until end of turn" (haste: above)
  go(/^(?:other )?creatures you control gain ([a-z][a-z, ]*?) until end of turn$/g, m => {
    if (/\bhaste\b/.test(m[1]) || !grantedKeywords(m[1]).keywords || !allSimulated(m[1])) return null;
    return { do: 'pump', power: 0, keywords: grantedKeywords(m[1]).keywords, who: 'all', filter: { type: 'creature' } };
  });
  // keywords for a kind of creature, or a part of the team, until end of turn: "zombies you control gain menace until end of
  // turn", "all zombies gain menace ...", "attacking creatures you control gain flying ..." (`team`, as the team pumps below),
  // "humans you control gain double strike and haste ..." (haste: grantHaste for that kind). Protection (hexproof, shroud,
  // indestructible) is interaction; plain "creatures you control" is the rule above.
  go(/^(?:all |each )?(other )?(attacking )?((?:[a-z-]+ )?creatures(?: you control)?|(?!creatures\b)[a-z]+s(?: you control)?) gain ([a-z][a-z, ]*?) until end of turn$/g, m => {
    if (!m[2] && /^creatures you control$/.test(m[3])) return null;
    if (/^(?:those|these|blocking|tapped|untapped|target|enchanted|equipped|attacking)\b/.test(m[3]) || /\b(?:you|they|them|it)\b(?! control$)/.test(m[3])) return null;
    const list = m[4].replace(/, and /g, ', ');
    if (/hexproof|shroud|indestructible/.test(list) || !allSimulated(list)) return null;
    const on = parseSubject(m[3]);
    // ("attacking creatures gain first strike": only the attackers, and only ours attack here, as the pumps above)
    if (!on || (!/ you control$/.test(m[3]) && !m[2] && !on.subtypes && !on.colors && !on.token && !on.types?.some(t => t !== 'creature'))) return null;
    const k = grantedKeywords(list);
    const plain = on.yours && on.types?.join() === 'creature' && Object.keys(on).length === 2;
    const scope = { ...(plain ? {} : on), ...(m[1] ? { another: true } : {}), ...(m[2] ? { attacking: true } : {}) };
    const out = [];
    if (k.keywords) out.push({ do: 'pump', power: 0, ...k, who: 'all', filter: { type: 'creature' }, ...(Object.keys(scope).length ? { team: scope } : {}) });
    if (/\bhaste\b/.test(list) && !m[2]) out.push({ do: 'grantHaste', filter: { type: 'creature' }, ...(plain ? {} : { on }) });
    return out.length ? out : null;
  });
  // keywords for one creature of a kind until end of turn: "target legendary creature gains first strike until end of
  // turn", "another target creature you control gains flying ...", "target dinosaur gains haste ..." (`which`: a kind the
  // target must be, `another`: not the source). Protection for it is interaction; plain "target creature" is the rule above.
  // ("target attacking creature (without flying) gains flying ...": as the pumps below, only an attacker of ours is ever
  // chosen; one that has the keyword already gains nothing, which the pilot's value sees)
  go(/^(?:up to one )?(another )?target ((?:[a-z-]+,? (?:or )?)*?(?:creature|[a-z-]+))(?: you control)?(?: without [a-z]+)? gains? ([a-z][a-z, ]*?) until end of turn$/g, m => {
    m = [m[0], m[1], m[2].replace(/^attacking /, ''), m[3]];
    if (!m[1] && m[2] === 'creature') return null;
    const list = m[3].replace(/, and /g, ', ');
    if (/hexproof|shroud|indestructible/.test(list) || !allSimulated(list)) return null;
    let which = null;
    if (m[2] !== 'creature') {
      which = parseSubject(m[2]);
      if (!which || which.yours || which.another || which.nth || which.fromHand || which.chosenType || which.token) return null;
      if (which.types && !(which.types.includes('creature') && (which.types.length === 1 || which.allTypes))) return null;
      if (!which.types) which.types = ['creature'];
    }
    const k = grantedKeywords(list);
    const out = [];
    if (k.keywords) out.push({ do: 'pump', power: 0, ...k, who: 'target', filter: { type: 'creature' }, ...(which ? { which } : {}), ...(m[1] ? { another: true } : {}) });
    if (/\bhaste\b/.test(list)) out.push({ do: 'grantHaste', one: true, filter: { type: 'creature' }, ...(which ? { on: which } : {}) });
    return out.length ? out : null;
  });
  // keywords for the creature an Aura or equipment is on, for this turn: "when this Aura enters, enchanted creature gains first
  // strike until end of turn", "{R}: enchanted creature gains ...": a pump of +0/+0 on that creature (who 'enchanted');
  // protection (hexproof, shroud, indestructible) is a `shield` on it (the engine's protection of src/engine/stack.js)
  const PROTECTIVE = ['hexproof', 'shroud', 'indestructible'];
  const splitKeywords = list => {
    const parts = list.replace(/, and /g, ', ').split(/,? and |, /).map(w => w.trim()).filter(Boolean);
    return { prot: parts.filter(w => PROTECTIVE.includes(w)), rest: parts.filter(w => !PROTECTIVE.includes(w)) };
  };
  go(/^(?:enchanted|equipped) creature gains? ([a-z][a-z, ]*?) until end of turn$/g, m => {
    if (!(ctx.when === 'etb' || ctx.activated) || !allSimulated(m[1]) || /\bhaste\b/.test(m[1])) return null;
    const { prot, rest } = splitKeywords(m[1]);
    const out = [];
    if (rest.length && grantedKeywords(rest.join(', ')).keywords) out.push({ do: 'pump', power: 0, ...grantedKeywords(rest.join(', ')), who: 'enchanted', filter: { type: 'creature' } });
    if (prot.length) out.push({ do: 'shield', grants: prot, scope: 'enchanted' });
    return out.length ? out : null;
  });
  // a pump on the creature an Aura or equipment is on, for this turn: "{R}: enchanted creature gets +1/+0 until end of
  // turn", "equipped creature gets +2/+2 until end of turn" (a mode of an activated ability), "... gets +1/+1 and gains
  // trample until end of turn" (who 'enchanted', as the keywords above)
  go(new RegExp(`^(?:enchanted|equipped) creature gets ${P}(?: and gains ([a-z, ]+?))? until end of turn$`, 'g'), m => {
    if (!(ctx.activated || (ctx.when && ctx.when !== 'resolve'))) return null;
    if (m[2] && (!allSimulated(m[2]) || /\bhaste\b/.test(m[2]))) return null;
    const e = pumpOf(m, 'enchanted');
    return e && !Array.isArray(e) ? { ...e, filter: { type: 'creature' } } : e;
  });
  // protection from an activated ability, used in response to removal (the engine's `shield`): "target creature you control
  // gains indestructible until end of turn", "another target creature you control gains ...", "permanents you control gain
  // indestructible until end of turn". (A spell's protection is read as an interaction: src/profile/interaction.js)
  go(/^(?:up to one )?(another )?target (creature|permanent)( you control)? gains? ([a-z][a-z, ]*?) until end of turn$/g, m => {
    if (!ctx.activated) return null;
    const { prot, rest } = splitKeywords(m[4]);
    if (!prot.length || rest.length) return null;
    return { do: 'shield', grants: prot, scope: 'one', filter: { type: m[2] }, ...(m[1] ? { another: true } : {}) };
  });
  // ("creatures you control gain indestructible" is the team keyword rule above)
  go(/^(permanents) you control gain ([a-z][a-z, ]*?) until end of turn$/g, m => {
    if (!ctx.activated) return null;
    const { prot, rest } = splitKeywords(m[2]);
    if (!prot.length || rest.length) return null;
    return { do: 'shield', grants: prot, scope: 'all', filter: { type: 'permanent' } };
  });
  // "it gains double strike until end of turn": the creature the moment is about (a trigger on one of our creatures
  // entering, getting counters, ...), or the source itself in its own attack trigger
  go(/^it gains ([a-z][a-z, ]*?) until end of turn$/g, m => {
    const who = SUBJECT_WHENS.includes(ctx.when) ? 'subject' : ctx.when === 'attack' ? 'self' : null;
    const { prot, rest } = splitKeywords(m[1]);
    if (!who || prot.length || !allSimulated(m[1]) || /\bhaste\b/.test(m[1]) || !grantedKeywords(rest.join(', ')).keywords) return null;
    return { do: 'pump', power: 0, ...grantedKeywords(rest.join(', ')), who };
  });
  // "each creature you control with power 4 or greater gets +1/+1 and gains trample until end of turn"
  go(new RegExp(`^each creature you control with power (\\d+) or greater gets ${P}( and gains [a-z, ]+)? until end of turn$`, 'g'), m => {
    const e = pumpOf([m[0], m[2]], 'all', m[3]);
    return e && !Array.isArray(e) ? { ...e, filter: { type: 'creature', minPower: +m[1] } } : e;
  });
  // a pump on one creature until end of turn: "target creature gets +3/+3 and gains trample until end of turn", "another
  // target creature you control gains haste and gets +x/+x until end of turn, where x is that creature's power" (`another`:
  // not the source), "target creature gets +1/+1 until end of turn for each forest you control" (a count: e.per, power and
  // toughness per counted thing; "its power" / "that creature's power" is the target's own: per.of = 'target'). A count the
  // engine can't work out ("cards revealed this way", "that spell's mana value") or a rider it doesn't play keeps the line
  // out of scope; "+x/-x" with a count isn't read (it can kill the creature it pumps).
  // A target of one kind ("target goblin creature", "target legendary creature", "target artifact creature you control",
  // "target elf or soldier creature", "target lizard, mouse, otter, or raccoon you control") is `which`, a subject filter
  // the chosen creature must match; a kind parseSubject can't read keeps the line out of scope.
  go(new RegExp(`^(until end of turn, )?(?:up to one )?(another )?target ((?:[a-z-]+,? (?:or )?)*?(?:creature|[a-z-]+))(?: you control)?(?: gains ([a-z, ]+?) and)? gets ${P}(?: and gains ([a-z, ]+?))?( until end of turn)?(?: for each ([^,]+?)|,? where x is ([^,]+?))?( until end of turn)?( and can't be blocked this turn)?$`, 'g'), m => {
    // "target attacking creature": in a goldfish the attackers are ours, and a pump is only ever played on one of them
    // ("blocking" has no blocker here, so it stays unread)
    const kind = m[3].replace(/^attacking /, ''), unblockable = !!m[11];
    m = [m[0], m[1], m[2], ...m.slice(4)];      // (without the kind: from here m[4] is the power of P)
    if (!m[1] && !m[6] && !m[9]) return null;
    let which = null;
    if (kind !== 'creature') {
      which = parseSubject(kind);
      if (!which || which.yours || which.another || which.nth || which.fromHand || which.chosenType || which.token) return null;
      // "target artifact gets ...": only a creature fights; "target goblin" is a goblin creature
      if (which.types && !(which.types.includes('creature') && (which.types.length === 1 || which.allTypes))) return null;
      if (!which.types) which.types = ['creature'];
    }
    const rider = [m[3], m[5]].filter(Boolean).join(', ');
    if (rider && !allSimulated(rider)) return null;
    const count = m[7] ?? m[8];
    let per = null;
    if (count) {
      const own = count.match(/^(?:its|that creature's) (power|toughness|mana value)$/);
      per = own ? { count: own[1] === 'mana value' ? 'mv' : own[1], of: 'target' } : countSpec(count);
      if (!per || per.of === 'subject') return null;
    }
    const pm = m[0].match(/gets \+(\d+|x)\/([+-])(\d+|x)/);
    if (per ? (pm[2] === '-' && pm[3] === 'x') || (pm[1] !== 'x' && pm[3] === 'x') || (pm[1] === 'x' && !['x', '0'].includes(pm[3]))
      : (pm[1] !== 'x' && pm[3] === 'x')) return null;
    const sign = pm[2] === '-' ? -1 : 1;
    const power = pm[1] === 'x' ? (per ? 1 : 'X') : +pm[1];
    const toughness = pm[3] === 'x' ? (per ? sign : 'X') : sign * +pm[3];
    const e = { do: 'pump', power, ...(toughness ? { toughness } : {}), ...(per ? { per } : {}), ...grantedKeywords(rider || undefined), who: 'target', filter: { type: 'creature' }, ...(which ? { which } : {}), ...(m[2] ? { another: true } : {}) };
    if (unblockable) e.keywords = [...(e.keywords ?? []), 'unblockable'];      // "... and can't be blocked this turn"
    if (power === 0 && !(toughness > 0) && !e.keywords) return null;
    return /\bhaste\b/.test(rider) ? [e, { do: 'grantHaste', one: true, filter: { type: 'creature' }, ...(which ? { on: which } : {}) }] : e;
  });
  // doubling a creature's power until end of turn: "double target creature's power until end of turn", "double the power
  // of target creature you control until end of turn", "until end of turn, double target creature's power and it gains
  // first strike", "double ~'s power until end of turn": a pump of +X/+0 where X is its power now (per, as "where x is its
  // power": of 'target' or 'self')
  go(/^(?:until end of turn, )?double (?:the power of (?:up to one )?(?:(another )?target ((?:[a-z-]+ )*?creature)(?: you control)?|(~|this creature))|(?:up to one )?(?:(another )?target ((?:[a-z-]+ )*?creature)(?: you control)?|(~|this creature))'s power)(?: until end of turn)?(?: and it gains ([a-z, ]+?))?(?: until end of turn)?$/g, m => {
    const another = m[1] ?? m[4], kind = m[2] ?? m[5], self = m[3] ?? m[6], rider = m[7];
    if (!m[0].includes('until end of turn') || (rider && (!allSimulated(rider) || /\bhaste\b/.test(rider)))) return null;
    let which = null;
    if (kind && kind !== 'creature') {
      which = parseSubject(kind);
      if (!which || which.yours || which.another || which.token || !which.types?.includes('creature')) return null;
    }
    return { do: 'pump', power: 1, per: { count: 'power', of: self ? 'self' : 'target' }, ...grantedKeywords(rider || undefined),
      who: self ? 'self' : 'target', ...(self ? {} : { filter: { type: 'creature' } }), ...(which ? { which } : {}), ...(another ? { another: true } : {}) };
  });
  // a pump on several targets: "up to two target creatures each get +2/+1 until end of turn", "one or two target creatures
  // you control each get +1/+0 and gain first strike ...", "any number of target creatures each get +1/+1 and gain trample
  // ..." (`count`: the strongest attackers it reaches; any number: all of them). Only gains: a -N/-N on several targets
  // may be aimed at anyone's creatures
  const NUMW = { one: 1, two: 2, three: 3, four: 4, five: 5 };
  go(/^(?:up to (one|two|three|four|five)|(one or two|two|three)|(any number of)) target creatures( you control)? each get \+(\d+)\/\+(\d+)(?: and gain ([a-z, ]+?))? until end of turn$/g, m => {
    const count = m[3] ? 99 : m[1] ? NUMW[m[1]] : m[2] === 'one or two' ? 2 : NUMW[m[2]];
    const rider = m[7] ?? '';
    if (rider && !allSimulated(rider)) return null;
    const power = +m[5], toughness = +m[6];
    const e = { do: 'pump', power, ...(toughness ? { toughness } : {}), ...grantedKeywords(rider || undefined), who: 'target', filter: { type: 'creature' }, ...(count > 1 ? { count } : {}) };
    if (power === 0 && !(toughness > 0) && !e.keywords) return null;
    return /\bhaste\b/.test(rider) ? [e, { do: 'grantHaste', one: true, ...(count > 1 ? { count } : {}), filter: { type: 'creature' } }] : e;
  });
  // "that creature gets +2/+0 until end of turn": the creature the ability's moment is about (an ETB or targeted-by trigger),
  // or, in a spell, the creature its target sentence named ("target creature ... . If this spell was kicked, that creature
  // gets +4/+4 until end of turn"); with no earlier object it is not read
  go(/^(?:until end of turn, )?that creature gets \+(\d+)\/\+(\d+)(?: and gains ([a-z, ]+?))? until end of turn$/g, m => {
    const subject = SUBJECT_WHENS.includes(ctx?.when);
    if (!subject && !(ctx?.isSpell && ctx.targetBefore)) return null;
    const rider = m[3] ?? '';
    if (rider && (!allSimulated(rider) || !grantedKeywords(rider).keywords || /\bhaste\b/.test(rider))) return null;
    const power = +m[1], toughness = +m[2];
    if (power === 0 && !(toughness > 0) && !rider) return null;
    return { do: 'pump', power, ...(toughness ? { toughness } : {}), ...grantedKeywords(rider || undefined), who: subject ? 'subject' : 'target', filter: { type: 'creature' } };
  });
}
