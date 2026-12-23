// Mana cost parsing: "{3}{U}{B}" -> { generic: 3, U: 1, B: 1, ... }
export const COLORS = ['W', 'U', 'B', 'R', 'G'];

export function emptyCost() {
  return { generic: 0, W: 0, U: 0, B: 0, R: 0, G: 0, C: 0, X: false, hybrid: [] };
}

export function parseCost(str) {
  const cost = emptyCost();
  if (!str) return cost;
  for (const [, sym] of str.matchAll(/\{([^}]+)\}/g)) {
    const s = sym.toUpperCase();
    if (/^\d+$/.test(s)) cost.generic += +s;
    else if (s === 'X') cost.X = true;
    else if (COLORS.includes(s) || s === 'C') cost[s]++;
    else if (s.includes('/')) cost.hybrid.push(s);   // {W/B}, {2/U}, {B/P}
  }
  return cost;
}

export function costToString(c) {
  if (!c) return '';
  let s = (c.X ? '{X}' : '') + (c.generic ? `{${c.generic}}` : '');
  for (const k of ['C', ...COLORS]) s += `{${k}}`.repeat(c[k] || 0);
  for (const h of c.hybrid || []) s += `{${h}}`;
  return s || '{0}';
}

// {2/B} ("monocolored hybrid") counts as 2 towards mana value, other hybrid/phyrexian symbols as 1
export const costMv = c => (c.generic || 0) + ['C', ...COLORS].reduce((s, k) => s + (c[k] || 0), 0) + (c.hybrid || []).reduce((s, h) => s + (h.startsWith('2/') ? 2 : 1), 0);
