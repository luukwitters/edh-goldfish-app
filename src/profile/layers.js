// A card's profile in a deck, in layers: the automatic profile (auto.js) → the reviewed corrections from the card library
// → the deck's own overrides. Plain JavaScript: src/build-profiles.js uses it, and so does a browser build, which gets
// the library entries already checked (the check needs the oracle text hash, worked out by the tool that builds its card data).
import { autoProfile, deriveRoles } from './auto.js';

// fields over a profile; "addNotes" adds to the card's notes instead of replacing them
export function applyFields(p, fields, source) {
  const { addNotes, ...rest } = fields;
  const out = { ...p, ...rest, notes: [...(rest.notes ?? p.notes), ...(addNotes ?? [])] };
  if (Object.keys(rest).some(k => k !== 'notes')) out.source = source;
  else if (rest.notes || addNotes) out.source = out.source === 'auto' ? source : out.source;
  if (!rest.roles) out.roles = deriveRoles(out);
  return out;
}

// library: null, or { status: 'ok' | 'oracle-changed' | 'profiler-changed', fields, reviewedBy } (src/library.js);
// override: the deck's fields for this card, or undefined
export function layeredProfile(card, { identity = [], isCommander = false, library = null, override } = {}) {
  let p = autoProfile(card, { identity, isCommander });
  p.reviewed = 'no';
  if (library) {
    if (library.status !== 'ok') {
      p.reviewed = 'stale';
      p.notes = [...p.notes, library.status === 'oracle-changed' ? 'Oracle text changed since the review: check again.' : 'The automatic profile changed since the review: check again.'];
    } else {
      p = applyFields(p, library.fields, 'library');
      p.reviewed = library.reviewedBy;
    }
  }
  if (override) p = applyFields(p, override, 'deck');
  return p;
}
