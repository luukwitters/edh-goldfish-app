// Parses a decklist in Moxfield "Export → Text" format (also Archidekt and MTGO exports and plain lists):
//
//   Commander            <- optional section headers
//   1 Legendary Name, the Title (SET) 1
//
//   Deck
//   1 Some Card (SET) 263 *F*
//   6 Island
//
// Set codes, collector numbers and foil markers are ignored. Sideboard/maybeboard sections are skipped ("SIDEBOARD:" too).
// Archidekt writes "1x Name (set) 12 *F* [Category,Other{flag}] ^Label,#color^": the label goes, a Commander category
// makes the card a commander, and a category flagged {noDeck} (Maybeboard, Sideboard) or named like a skipped section
// keeps the card out of the deck.
// Multi-faced cards may come as "A / B" (Moxfield), "A // B" (Scryfall) or the front face "A": see cardName().

const SECTIONS = {
  commander: 'commanders', commanders: 'commanders',
  deck: 'main', mainboard: 'main', main: 'main', companion: 'main',
  sideboard: 'skip', maybeboard: 'skip', considering: 'skip', tokens: 'skip',
};

// A card name as Scryfall writes it: the faces of a double-faced, split or adventure card joined by " // ". Moxfield's
// text export writes "A / B"; a slash without spaces around it belongs to the name itself ("X/Y" stays one name).
export const cardName = name => name.trim().replace(/\s+\/{1,2}\s+/g, ' // ');
// the front face of a card name ("A // B" → "A")
export const frontFace = name => cardName(name).split(' // ')[0];

//
// MTGO-style exports have no Commander header: the commander (or two partners) comes last, as a block of one or two
// single cards after a blank line, often right after the sideboard. Such a closing block counts as the Commander
// section when the list has no Commander header of its own; a block that a header opens follows that header.
export function parseDeckText(text) {
  const deck = { commanders: [], main: [] };
  let section = 'main', commanderHeader = false;
  let block = null; // the block of card lines being read: { afterBlank, section, entries }
  const blocks = [];
  let blank = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { blank = true; block = null; continue; }
    if (line.startsWith('//') || line.startsWith('#')) continue;
    const header = line.replace(/:$/, '').toLowerCase();
    if (SECTIONS[header]) {
      section = SECTIONS[header];
      if (section === 'commanders') commanderHeader = true;
      block = { afterBlank: false, section, entries: [] }; blocks.push(block); blank = false;
      continue;
    }
    const { rest, lineSection } = categories(line);
    if (lineSection === 'commanders') commanderHeader = true;
    const m = rest.match(/^(\d+)x?\s+(.+?)(?:\s+\([A-Za-z0-9]+\)(?:\s+\S+)?)?(?:\s+\*[A-Z]\*)?$/);
    if (!m) { if (section === 'skip') continue; throw new Error(`Cannot read line: "${raw}"`); }
    if (!block) { block = { afterBlank: blank && blocks.length > 0, section, entries: [] }; blocks.push(block); }
    blank = false;
    block.entries.push({ qty: +m[1], name: cardName(m[2]), ...(lineSection && { section: lineSection }) });
  }
  const last = blocks.at(-1);
  if (!commanderHeader && last?.afterBlank && last.entries.length <= 2 && last.entries.every(e => e.qty === 1)
    && blocks.slice(0, -1).some(b => b.entries.length)) last.section = 'commanders';
  for (const b of blocks) for (const { section: own, ...e } of b.entries) {
    const where = own ?? b.section;
    if (where !== 'skip') deck[where === 'commanders' ? 'commanders' : 'main'].push(e);
  }
  return deck;
}

// Archidekt's tail of a line: "^Label,#color^" (dropped) and "[Category{flag},Other]" → the line without them and the
// section the categories put the card in (or null: the section it stands in)
function categories(line) {
  let rest = line.replace(/(?:\s+\^[^^]*\^)+$/, '');
  const m = rest.match(/^(.*?)\s+\[([^\]]*)\]$/);
  if (!m) return { rest, lineSection: null };
  rest = m[1];
  const cats = m[2].split(',').map(c => ({ name: c.replace(/\{[^}]*\}/g, '').trim().toLowerCase(), flags: (c.match(/\{[^}]*\}/g) ?? []).map(x => x.slice(1, -1).toLowerCase()) }));
  if (cats.some(c => SECTIONS[c.name] === 'commanders')) return { rest, lineSection: 'commanders' };
  if (cats.some(c => c.flags.includes('nodeck') || SECTIONS[c.name] === 'skip')) return { rest, lineSection: 'skip' };
  return { rest, lineSection: null };
}

// Moves cards named via --commander out of the main deck (for exports without a Commander section).
export function setCommanders(deck, names) {
  for (const name of names) {
    const i = deck.main.findIndex(e => e.name.toLowerCase() === name.toLowerCase());
    if (i >= 0) {
      const [e] = deck.main.splice(i, 1);
      if (e.qty > 1) deck.main.splice(i, 0, { ...e, qty: e.qty - 1 });
      deck.commanders.push({ qty: 1, name: e.name });
    } else if (!deck.commanders.some(c => c.name.toLowerCase() === name.toLowerCase())) {
      deck.commanders.push({ qty: 1, name });
    }
  }
  return deck;
}
