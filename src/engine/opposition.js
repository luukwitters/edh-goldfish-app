// FROZEN (2026-12-20, docs/archive/code-audit-2026-12.md C1a): table play is not used by the app or tested. The code stays in
// place, unused and unmaintained; nothing in the tests plays it.
// Opposition (phase C): what the opponents do against us, from fixed rates that are easy to read and tune.
// Step 1: blockers. Each opponent builds a small board of creatures that block our attacks.
// (Removal and board wipes come later: they should only be used on a real threat, not as soon as the mana is there,
// and not on the commander right away unless it is necessary.)

export const OPPOSITION = {
  // on these turns every opponent still in the game adds a blocker
  blockerTurns: [3, 5, 7, 9, 11, 13],
  maxBlockers: 4,                         // per opponent
  // a blocker's power and toughness: 2/2 on turn 3, +1/+1 every second turn after that
  blockerSize: turn => 2 + Math.floor((turn - 3) / 2),
  reachEvery: 3,                          // every third blocker an opponent has can block flyers
  tradeFromPower: 3,                      // they trade a blocker for an attacker with at least this much power (or a commander)

  // step 2: removal and board wipes. They are held until something is worth it, not used as soon as the mana is there.
  removal: {
    // opponent i gets a spot removal for us on turn firstTurn + i, then every `every` turns (they also answer the other
    // two players, so about one in three of their removal spells is ours)
    firstTurn: 5,
    every: 6,
    maxHeld: 2,                           // per opponent
    // only a permanent at least this threatening is removed: about the top quarter of a typical deck's creatures
    // (measured 2026-10-20: creatures median 28, p75 30; other permanents median 14; tokens 2)
    threat: 30,
    // the commander only when necessary for that opponent: it has taken this much commander damage, or it is
    // under pressure (its life at or below this)
    commanderDamage: 15,
    commanderWhenLifeAtMost: 15,
  },
  wipe: {
    turn: 7,                              // one opponent (the last one) holds a board wipe from this turn ...
    chance: 0.5,                          // ... in this share of the games
    boardThreat: 35,                      // used when our creatures together are at least this threatening ...
    minCreatures: 4,                      // ... and we have at least this many creatures
  },
};

// keywords that make an attacker hard to block; in this first version they are treated as unblockable
// (nonbasic landwalk too: nearly every Commander deck has a nonbasic land; a basic land type is left out, as the
// opponents' colors are unknown)
// (protection from everything, from the opponents or from creatures: no creature of theirs blocks it)
const EVASIVE = ['unblockable', 'menace', 'shadow', 'horsemanship', 'fear', 'intimidate', 'skulk', 'nonbasic landwalk', 'protection:everything', 'protection:opponents', 'protection:creatures'];

// a new blocker on each listed turn, for every opponent still alive
export function growBoards(g) {
  if (!OPPOSITION.blockerTurns.includes(g.turn)) return;
  for (let i = 0; i < g.oppBoard.length; i++) {
    if (g.oppLife[i] <= 0 || g.oppBoard[i].length >= OPPOSITION.maxBlockers) continue;
    const size = OPPOSITION.blockerSize(g.turn);
    g.oppBoard[i].push({ power: size, toughness: size, reach: (g.oppBoard[i].length + 1) % OPPOSITION.reachEvery === 0 });
  }
}

// a: { x, power, toughness, flying, trample, deathtouch, firstStrike, commander }; b: { power, toughness, reach }
const canBlock = (b, a) => (!a.flying || b.reach) && !a.evasive;
const kills = (dmg, deathtouch, toughness) => dmg > 0 && (deathtouch || dmg >= toughness);

// what happens in one block: does the attacker die, does the blocker die
export function blockResult(a, b) {
  const attackerFirst = a.firstStrike && kills(a.power, a.deathtouch, b.toughness);
  return { blockerDies: kills(a.power, a.deathtouch, b.toughness), attackerDies: !attackerFirst && kills(b.power, false, a.toughness) };
}

// the opponent's blocks: [{ a, b }], blockers biggest first, each blocker on one attacker
export function assignBlocks(attackers, blockers, life) {
  const blocks = [];
  const free = new Set(attackers.filter(a => !a.evasive));
  const unblockedDamage = () => attackers.filter(a => !blocks.some(k => k.a === a)).reduce((s, a) => s + a.damage, 0);
  for (const b of [...blockers].sort((p, q) => q.power + q.toughness - (p.power + p.toughness))) {
    const options = [...free].filter(a => canBlock(b, a)).map(a => ({ a, r: blockResult(a, b) }));
    if (!options.length) continue;
    const byPower = (p, q) => q.a.power - p.a.power;
    const good = options.filter(o => o.r.attackerDies && !o.r.blockerDies).sort(byPower)[0];        // they win the fight
    const safe = options.filter(o => !o.r.blockerDies).sort(byPower)[0];                             // they absorb it
    const trade = options.filter(o => o.r.attackerDies && o.r.blockerDies && (o.a.power >= OPPOSITION.tradeFromPower || o.a.commander)).sort(byPower)[0];
    const chump = unblockedDamage() >= life ? options.sort(byPower)[0] : null;                       // only to survive
    const pick = good ?? safe ?? trade ?? chump;
    if (!pick) continue;
    blocks.push({ a: pick.a, b });
    free.delete(pick.a);
  }
  return blocks;
}

export const isEvasive = keywords => EVASIVE.some(k => keywords.includes(k));

// how threatening one of our permanents looks to an opponent: what it is worth to us (the pilot's own value, capped)
// plus, for a creature, its power. Lands are never targets.
const isCreature = p => p.types.includes('Creature');
export function threat(g, x) {
  if (x.land) return 0;
  return Math.min(35, Math.max(0, g.pilot.permanentValue(g, x.p))) + (isCreature(x.p) ? Math.min(15, 1.5 * Math.max(0, g.powerOf(x))) : 0);
}
// (keywords as they are now: printed, and granted by equipment, auras, anthems and conditions - Game.keywordsOf)
const keywords = x => x.ctl?.keywordsOf ? x.ctl.keywordsOf(x) : x.p.keywords;
const targetable = x => !keywords(x).some(k => ['hexproof', 'shroud'].includes(k));
const destroyable = x => !keywords(x).includes('indestructible');

// the opponents' removal and wipes, after our turn (in their turns). Each opponent removes at most one permanent a turn.
export function opponentsInteract(g) {
  const R = OPPOSITION.removal, W = OPPOSITION.wipe;
  g.oppRemoval ??= g.oppLife.map(() => 0);
  g.oppWipe ??= g.oppLife.map(() => false);
  for (let i = 0; i < g.oppLife.length; i++) {
    if (g.oppLife[i] <= 0) continue;
    const t0 = R.firstTurn + i;
    if (g.turn >= t0 && (g.turn - t0) % R.every === 0 && g.oppRemoval[i] < R.maxHeld) g.oppRemoval[i]++;
    if (i === g.oppLife.length - 1 && g.turn === W.turn) g.oppWipe[i] = g.rnd() < W.chance;
    // a board wipe: all creatures (ours and every opponent's blockers), when our board is the problem
    const creatures = g.creatures();
    if (g.oppWipe[i] && creatures.length >= W.minCreatures && creatures.reduce((s, x) => s + threat(g, x), 0) >= W.boardThreat) {
      g.oppWipe[i] = false;
      const dies = creatures.filter(destroyable);
      g.log(`opponent ${i + 1} casts a board wipe: ${dies.length} of your creatures die`);
      for (const x of dies) if (g.battlefield.includes(x)) g.leave(x, 'graveyard');
      for (const board of g.oppBoard) board.length = 0;
      g.rec.wipedTurn ??= g.turn;
      continue;
    }
    // spot removal on the biggest threat, if it is worth it
    if (!g.oppRemoval[i]) continue;
    const cands = g.battlefield.filter(x => targetable(x) && destroyable(x)).map(x => ({ x, t: threat(g, x) }))
      .filter(({ x, t }) => t >= R.threat && (!x.p.commander || g.cmdDamage[i] >= R.commanderDamage || g.oppLife[i] <= R.commanderWhenLifeAtMost))
      .sort((a, b) => b.t - a.t);
    if (!cands.length) continue;
    const { x, t } = cands[0];
    g.oppRemoval[i]--;
    g.log(`opponent ${i + 1} removes ${x.p.name} (threat ${t.toFixed(0)})`);
    g.rec.removed = (g.rec.removed ?? 0) + 1;
    g.leave(x, 'graveyard');
  }
}
