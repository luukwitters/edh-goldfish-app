// Sentence patterns of the profiler, one part of parseSentenceOnce (src/profile/auto.js). The parts run in the order
// auto.js calls them, and the patterns inside a part in the order they are written: an earlier pattern marks its text as
// read, so a later out-of-scope pattern skips it. `sent` is the sentence being read (s, ctx) and its readers (go, out).
import { parseSubject } from '../events.js';
import { num } from './shared.js';

// damage prevention, fogs, attack taxes
export function readPrevent(sent) {
  const { ctx, go } = sent;
  go(/^prevent all combat damage that would be dealt to you this turn$/g, () => ({ do: 'fog', you: true }));
  // a damage shield (rule 615.7): "prevent the next N damage that would be dealt to any target / target creature / ~ / you
  // this turn", "prevent all damage that would be dealt to target creature this turn"
  go(/^prevent (?:the next (\w+)|all) damage that would be dealt to (any target|target (?:(?:artifact|legendary|attacking|blocking|white|blue|black|red|green) )?creature(?: or player)?|target creature you control|~|him|her|you) this turn$/g, m => {
    const n = !m[1] ? 'all' : m[1] === 'x' ? 'X' : num(m[1]);
    if (n == null) return null;
    const to = ['~', 'him', 'her'].includes(m[2]) ? 'self' : m[2] === 'you' ? 'you' : m[2] === 'any target' || m[2].endsWith('player') ? 'any' : 'creature';
    return { do: 'preventDamage', n, to };
  });
  // a mass shield: "prevent all damage that would be dealt to creatures (you control) this turn", "... this turn to creatures
  // you control" (only our own creatures matter here)
  go(/^prevent all damage that would be dealt (?:this turn )?to creatures(?: you control)?(?: this turn)?$/g, () => ({ do: 'preventDamage', n: 'all', to: 'creatures' }));
  // "damage can't be prevented (this turn)": nobody prevents our damage in the simulation, so it changes nothing
  go(/^(?:the )?damage (?:that would be dealt by ~ )?can't be prevented(?: this turn)?$/g, () => ({ do: 'none' }));
  // a prevention shield (rule 615.7): "the next time a (red) source of your choice would deal damage to you this turn, prevent
  // that damage" (and "you gain life equal to the damage prevented this way")
  go(/^the next time an? (?:(white|blue|black|red|green) )?source of your choice would deal damage to you this turn, prevent that damage$/g, m =>
    ({ do: 'preventNext', ...(m[1] ? { colors: [{ white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' }[m[1]]] } : {}) }));
  go(/^you gain life equal to the damage prevented this way$/g, () => ({ do: 'preventGain' }));
  go(/^prevent all combat damage that would be dealt by target (?:attacking )?creature this turn$/g, () => ({ do: 'fog', who: 'target' }));
  // a fog: "prevent all combat damage that would be dealt this turn (by non-Spider creatures)" (a trick: src/engine/stack.js)
  go(/^prevent all combat damage that would be dealt this turn(?: by ([a-z-]+ creatures))?$/g, m => {
    const on = m[1] ? parseSubject(m[1]) : null;
    return m[1] && !on ? null : { do: 'fog', ...(on ? { on } : {}) };
  });
  // an attack tax: "creatures can't attack you unless their controller pays {2} for each creature they control that's
  // attacking you" (with "as long as ~ is untapped, ...": only while it is untapped)
  go(/^(as long as ~ is untapped, )?creatures can't attack you(?: or planeswalkers you control)? unless their controller pays \{(\d+)\} for each (?:creature they control that's attacking you|of those creatures)$/g, m =>
    ctx.when === 'static' ? { do: 'attackTax', n: +m[2], ...(m[1] ? { untapped: true } : {}) } : null);
}
