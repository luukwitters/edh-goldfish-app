// The copy rule (rule 707, layer 1 of rule 613.2): every effect that copies a permanent or a card - entering as a copy,
// becoming a copy, a token copy, a copy of a permanent spell - builds the copy here, from the original's copiable values
// and the copy effect's exceptions (`mods`, read by src/profile/copy.js).

// 707.2 / 707.3 / 613.2c: the copiable values of a permanent are its printed values as modified by other copy effects
// (the latest one), its face-down status and its exceptions; not by counters, pumps, type or ability changes of later
// layers. A clone copying a clone gets what that clone copied. A card (not on the battlefield) has its printed values.
export function copiableValues(x) {
  if (x.faceDown) return x.p;
  const copy = [...(x.overlays ?? [])].filter(o => o.copy).sort((a, b) => b.stamp - a.stamp)[0]?.copy;
  return copy ?? x.baseP ?? x.p;
}

// the profile a copy has: the original's copiable values with the exceptions applied (707.9a-d). Those become part of
// the copy's own copiable values (a copy of it copies them too). Not commander, and its choices aren't copied (707.6).
// from: the permanent or card copied; mods: the copy effect's exceptions; source: the profile of the object whose
// ability makes the copy (for "its name is ~" and "it has this ability"); ability: that copy effect itself.
export function copyProfile(from, mods = null, { source = null, ability = null } = {}) {
  const v = copiableValues(from);
  const p = { ...v, types: [...v.types], subtypes: [...v.subtypes], keywords: [...v.keywords], effects: [...v.effects], commander: false, copyOf: v.name };
  if (!mods) return p;
  if (mods.nonlegendary) p.legendary = false;
  if (mods.legendary) p.legendary = true;
  // "it's an artifact and it loses all other card types": the named card types replace the copied ones (a creature
  // copied this way is no creature, and its creature types go with it, rule 205.1b)
  if (mods.replaceTypes) { p.types = [...(mods.types ?? [])]; if (!p.types.includes('Creature')) p.subtypes = []; }
  for (const t of mods.types ?? []) if (!p.types.includes(t)) p.types.push(t);
  // "it's a Vehicle artifact with crew 3": crewed like any vehicle
  if (mods.crew) p.crew = mods.crew;
  if (mods.replaceSubtypes) p.subtypes = [...mods.subtypes];
  else for (const s of mods.subtypes ?? []) if (!p.subtypes.includes(s)) p.subtypes.push(s);
  // a set power and toughness replaces a characteristic-defining ability that would define them (707.9d)
  if (mods.power !== undefined) { p.power = String(mods.power); p.toughness = String(mods.toughness); delete p.ptCount; }
  for (const k of mods.keywords ?? []) if (!p.keywords.includes(k)) p.keywords.push(k);
  if (mods.effects) p.effects.push(...mods.effects);
  if (mods.name === 'self' && source) p.name = source.name;
  // "it has this ability": the copy keeps the ability that made it (it can become a copy again)
  if (mods.keepAbility && ability && !p.effects.includes(ability)) p.effects.push(ability);
  return p;
}

// counters a copy enters with as an additional effect of its copy effect (707.9e): "except it enters with an additional
// +1/+1 counter on it (if it's a creature)"; X is what was paid for the copier
export function copyCounters(p, mods, x = 0) {
  const r = {};
  for (const [kind, n] of Object.entries(mods?.counters ?? {})) {
    const need = mods.countersIf?.[kind];
    if (need && !p.types.includes(need)) continue;
    const k = n === 'X' ? x : n;
    if (k > 0) r[kind] = k;
  }
  return r;
}
