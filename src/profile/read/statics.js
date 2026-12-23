// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';
import { countSpec } from '../amounts.js';
import { SIMULATED_KEYWORDS, grantedKeywords, allSimulated } from './shared.js';

// anthems and keywords for a kind of permanent, as statics
export function readStatics(sent) {
  const { s, ctx, go, out } = sent;
  // --- out of scope, but recorded (order: specific before generic)
  // anthems (C3): "creatures you control get +1/+1", "other elves you control get +1/+1" — a static that adds attack power
  // Also "each legendary creature you control gets +1/+1", "other merfolk you control get ...", "creatures you control of
  // the chosen type (or color) get ...", "creatures you control with flying get ...", a count ("+1/+1 for each charge
  // counter on ~": e.per, counted when combat reads it) and keyword riders ("and have ward {1}"). A count about each
  // creature itself ("for each counter on it") and riders the engine doesn't play keep the line out of scope.
  // A lord without "you control" ("other elf creatures get +1/+1", "all sliver creatures get +1/+1", "black creatures get
  // +1/+1", "creatures with flying get +2/+0") pumps every player's creatures of that kind: `on.everyone`. Only ours are
  // played (the opponents' creatures here are no creatures of a kind). "attacking creatures you control get +1/+0 and have
  // menace": `on.attacking`, only while they attack.
  go(/^(?:all |each )?(other )?(attacking )?((?:.+? you control|(?:[a-z-]+ )*?(?:creatures|creature tokens|(?!creatures\b)[a-z]+s))(?: of the chosen (?:type|color))?)(?: with ([a-z ]+?))? gets? \+(\d+)\/\+(\d+)(?: for each ([^,]+?))?(?:,? and ha(?:ve|s) ([a-z0-9{}, ]+))?$/g, mm => {
    if (ctx.when !== 'static') return null;
    const m = [mm[0], mm[1], mm[3], mm[4], mm[5], mm[6], mm[7], mm[8]];
    const everyone = !/ you control\b/.test(m[2]);
    if (everyone && /\b(?:those|these|that|enchanted|equipped|target|blocking|attacking)\b/.test(m[2])) return null;
    const color = / of the chosen color$/.test(m[2]);
    const on = parseSubject(m[2].replace(/ of the chosen color$/, ''));
    if (!on || (m[3] && !SIMULATED_KEYWORDS.includes(m[3]))) return null;
    if (everyone && !on.types && !on.subtypes && !on.colors && !on.chosenType && !color && !on.token) return null;
    if (everyone) on.everyone = true;
    if (mm[2]) on.attacking = true;
    const per = m[6] && !/\bit\b|\bits\b|that creature|attached to it/.test(m[6]) ? countSpec(m[6]) : null;
    if (m[6] && !per) return null;
    const rider = m[7]?.replace(/ward \{\d+\}/g, 'ward').replace(/, and /g, ', ');
    if (rider && !allSimulated(rider)) return null;
    const scope = { ...on, ...(m[1] ? { another: true } : {}), ...(color ? { chosenColor: true } : {}), ...(m[3] ? { keyword: m[3] } : {}) };
    const k = grantedKeywords(rider);
    const out = [{ do: 'anthem', power: +m[4], toughness: +m[5], ...(per ? { per } : {}), ...k, on: scope }];
    if (rider && /\bhaste\b/.test(rider)) out.push({ do: 'grantHaste', filter: { type: 'creature' }, on: scope });
    return out;
  });
  // keywords for a kind of permanent, as a static: "other creatures you control have trample", "demons you control have
  // menace, lifelink, and haste", "zombie tokens you control have flying", "commanders you control have hexproof",
  // "artifacts you control have ward {2}", "goblins and orcs you control have ward {2}" (an anthem of +0/+0 with keywords;
  // haste is the engine's grantHaste). "attacking creatures you control have double strike": `on.attacking`, only while
  // they attack; "(other) tapped / untapped creatures you control have …": `on.tapped` / `on.untapped`, checked now.
  // Without "you control" ("all sliver creatures have flying", "soldier creatures have vigilance") a lord for every
  // player's creatures of that kind (`on.everyone`, as the anthems above); a subject with no kind word stays unread.
  // A filter after "you control" ("other creatures you control with flying have indestructible", "each creature you
  // control with a +1/+1 counter on it has trample") is read by the subject reader; "has" only after such a subject.
  go(/^(?:all |each )?(other )?(attacking |tapped |untapped )?(.+? you control(?: with [a-z0-9+\/ -]+?)?|(?:[a-z-]+ )*?(?:creatures|creature tokens|(?!creatures\b)[a-z]+s)) (have|has) ([a-z][a-z0-9{}, ]*)$/g, mm => {
    if (ctx.when !== 'static') return null;
    const m = [mm[0], mm[1], mm[2], mm[3], mm[5]];
    if (mm[4] === 'has' && !/ you control\b/.test(m[3])) return null;
    const everyone = !/ you control(?: with .+)?$/.test(m[3]);
    // ("you and other creatures you control have hexproof" grants the player a keyword too: not read here)
    if (/\byou\b(?! control)/.test(m[3])) return null;
    if (everyone &&/\b(?:those|these|that|enchanted|equipped|target|blocking|attacking)\b/.test(m[3])) return null;
    const on = parseSubject(m[3]);
    const list = m[4].replace(/\bward \{\d+\}/g, 'ward').replace(/, and /g, ', ');
    if (/[{}0-9]/.test(list)) return null;
    const k = grantedKeywords(list);
    const all = list.split(/,? and |, /).map(w => w.trim());
    const kind = on?.subtypes || on?.not || on?.token || on?.nontoken || on?.commander || on?.legendary || on?.colors;
    if (!on || !allSimulated(list)) return null;
    // (a symmetric "all creatures have flying" would give the opponents' blockers the keyword too: unread)
    if (everyone && !on.subtypes && !on.colors && !on.token && !on.types?.some(t => t !== 'creature')) return null;
    // (plain "creatures you control have haste" is the team grant below; haste for attacking or tapped creatures means
    // nothing; a lord's haste reaches our creatures of its kind)
    if (all.every(w => w === 'haste') && ((!kind && !everyone) || m[2])) return null;
    const scope = { ...on, ...(m[1] ? { another: true } : {}), ...(everyone ? { everyone: true } : {}),
      ...(m[2] ? { [m[2].trim()]: true } : {}) };
    const out = k.keywords ? [{ do: 'anthem', power: 0, toughness: 0, ...k, on: scope }] : [];
    if (all.includes('haste') && !m[2]) out.push({ do: 'grantHaste', filter: { type: 'creature' }, ...(kind || everyone ? { on } : {}) });
    return out.length ? out : null;
  });
  // combat rules for a group, as a static: "creatures you control can't be blocked", "blue creatures you control can't be
  // blocked", "creatures your opponents control can't block", "creatures your opponents control with counters on them
  // can't attack or block", "non-<type> creatures you control can't attack". An anthem of +0/+0 whose keywords are the
  // rules ('unblockable', "can't block", "can't attack"). "your opponents control" is `on.theirs`: the other players'
  // creatures at a table, read here only (the subject reader leaves it unread: no trigger sees an opponent's creature).
  // A rule with an exception or a second party ("can't be blocked except by ...", "can't block creatures you control",
  // "can't attack you") doesn't end the sentence here and stays unread.
  go(/^(?:all |each )?(other )?(.+? (?:you|your opponents) control(?: with [a-z0-9+\/ -]+?)?) (can't be blocked|can't block|can't attack(?: or block)?)$/g, m => {
    if (ctx.when !== 'static') return null;
    const theirs = / your opponents control\b/.test(m[2]);
    const text = m[2].replace(/ your opponents control\b/, '');
    if ((theirs && m[1]) || /\byou\b(?! control)|\b(?:those|these|that|enchanted|equipped|target)\b/.test(text)) return null;
    const on = parseSubject(text);
    if (!on || !Object.keys(on).some(k => k !== 'yours' && k !== 'another')) return null;
    const keywords = { "can't be blocked": ['unblockable'], "can't block": ["can't block"], "can't attack": ["can't attack"],
      "can't attack or block": ["can't attack", "can't block"] }[m[3]];
    return [{ do: 'anthem', power: 0, toughness: 0, keywords, on: { ...on, ...(m[1] ? { another: true } : {}), ...(theirs ? { theirs: true } : {}) } }];
  });
}
