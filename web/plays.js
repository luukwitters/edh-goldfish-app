// Which way the app plays. Every run is kept with PLAYS, so runs of versions that play differently never stand side by
// side (web/decks.js). NUMBERS is a fingerprint of the numbers of a fixed set of decks (test/snapshots/app.json), without
// the sentences around them: test/app-decks.js fails when they changed, and prints what both become then. Until that
// happens PLAYS keeps the name it had when the fingerprint still took in the sentences, so runs kept since then count.
export const PLAYS = 'h8rmbv1c2zg2d';
export const NUMBERS = '1x61srqcrbjli';
