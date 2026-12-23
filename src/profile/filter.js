// Effect filters ({ type, subtypes, nonlegendary, legendary, maxMv, minMv, maxPower, nonColors, not }) matched against card profiles.
// Shared by the engine and the archetype modules.

// type: "creature", "artifact or creature", "basic land", "instant or sorcery", ... (any of the listed types)
// maxMv: a number, or "X" (then the caller passes x)
export function matchesFilter(filter = {}, p, { x, chosenType } = {}) {
  if (filter.type) {
    const types = p.types.map(t => t.toLowerCase());
    const ok = filter.type.split(/ or |, /).some(t => {
      if (t === 'basic land') return types.includes('land') && isBasicLand(p);
      if (t === 'card' || t === 'permanent') return true;
      return types.includes(t.trim());
    });
    if (!ok) return false;
  }
  if (filter.nonlegendary && p.legendary) return false;
  if (filter.token && !p.token) return false;
  if (filter.nontoken && p.token) return false;
  // (a mana value that is a count - { count: ... } - is worked out by the caller first; one left unresolved matches nothing)
  if (typeof filter.minMv === 'object' || typeof filter.maxMv === 'object') return false;
  if (typeof filter.minMv === 'number' && p.mv < filter.minMv) return false;
  if (filter.minMv === 'X' && typeof x === 'number' && p.mv < x) return false;
  if (filter.nonTypes && filter.nonTypes.some(t => p.types.map(x => x.toLowerCase()).includes(t))) return false;
  if (filter.basic && !isBasicLand(p)) return false;
  if (filter.colors) {
    const L = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
    const cols = Object.values(L).filter(c => (p.cost?.[c] ?? 0) > 0 || (p.cost?.hybrid ?? []).some(h => h.includes(c)));
    const ok = filter.colors.some(c => c === 'colorless' ? !cols.length : c === 'multicolored' ? cols.length > 1 : c === 'monocolored' ? cols.length === 1 : cols.includes(L[c]));
    if (!ok) return false;
  }
  // nonColors: "nonblack creature" (none of them)
  if (filter.nonColors) {
    const L = { white: 'W', blue: 'U', black: 'B', red: 'R', green: 'G' };
    if (filter.nonColors.some(c => (p.cost?.[L[c]] ?? 0) > 0 || (p.cost?.hybrid ?? []).some(h => h.includes(L[c])))) return false;
  }
  if (filter.legendary && !p.legendary) return false;
  // historic: an artifact, a legendary card or a Saga
  if (filter.historic && !(p.legendary || p.types.includes('Artifact') || p.subtypes?.includes('Saga'))) return false;
  if (filter.maxMv !== undefined) {
    const max = filter.maxMv === 'X' ? x : filter.maxMv;
    if (typeof max === 'number' && p.mv > max) return false;
  }
  if (filter.subtypes && !filter.subtypes.some(s => p.subtypes.includes(s))) return false;
  // "of the chosen type": checked where the caller knows the type chosen (chosenType given)
  if (filter.chosenType && chosenType !== undefined && !(chosenType && p.subtypes.some(s => s.toLowerCase() === chosenType.toLowerCase()))) return false;
  if (filter.maxPower !== undefined && !(Number(p.power) <= filter.maxPower)) return false;
  if (filter.minPower !== undefined && !(Number(p.power) >= filter.minPower)) return false;      // (printed power)
  if (filter.not && p.subtypes.map(s => s.toLowerCase()).includes(filter.not)) return false;
  return true;
}

export const BASIC_NAMES = { W: 'Plains', U: 'Island', B: 'Swamp', R: 'Mountain', G: 'Forest', C: 'Wastes' };
export const isBasicLand = p => /^(?:Snow-Covered )?(?:Plains|Island|Swamp|Mountain|Forest|Wastes)$/.test(p.name);
