// Simulated opponents: each has a library of random popular cards (the opponent pool), draws, plays a land and sometimes
// a spell every turn. They never attack, block or interact: they exist so that effects using opponents' cards (and
// triggers on what opponents do) have something to work with. Their cards keep their owner when we take them.
const isPermanent = p => p.types.some(t => ['Creature', 'Artifact', 'Enchantment', 'Planeswalker', 'Battle'].includes(t));
const LANDS = 37, SPELLS = 62, CAST_CHANCE = 0.7;

export class Opponent {
  constructor(index, pool, g) {
    this.index = index;
    this.name = `opponent ${index + 1}`;
    const lands = pool.filter(p => p.land), spells = pool.filter(p => !p.land);
    const pick = list => list[Math.floor(g.rnd() * list.length)];
    const card = p => ({ p, id: g.nextId++, owner: this });
    const chosen = new Set();
    const spellCards = [];
    while (spellCards.length < Math.min(SPELLS, spells.length)) {
      const p = pick(spells);
      if (!chosen.has(p.name)) { chosen.add(p.name); spellCards.push(card(p)); }   // singleton
    }
    this.lib = g.rnd.shuffle([...spellCards, ...Array.from({ length: LANDS }, () => card(pick(lands)))]);
    this.hand = this.lib.splice(0, 7);
    this.gy = []; this.exile = []; this.battlefield = []; this.lands = 0;
  }

  // open: the mana it has untapped for paying a tax our triggers ask (Game.opponentPays): none before its main phase,
  // then its lands minus what its spell cost, and that stays open through our turn
  takeTurn(g) {
    this.open = 0; this.castThisTurn = []; this.drawsThisTurn = 0;
    g.opponentEvent('opponentUntap', this);
    g.opponentEvent('opponentUpkeep', this);
    if (this.lib.length) { this.hand.push(this.lib.shift()); this.drawsThisTurn++; g.opponentEvent('opponentDraw', this, this.hand.at(-1)); }
    g.opponentEvent('opponentDrawStep', this);
    const land = this.hand.find(c => c.p.land);
    if (land) {
      this.hand.splice(this.hand.indexOf(land), 1);
      this.battlefield.push(land); this.lands++;
      g.opponentEvent('opponentLandEnters', this, land);
    }
    this.open = this.lands;
    const castable = this.hand.filter(c => !c.p.land && c.p.mv <= this.lands && !c.p.cost.X);
    if (castable.length && g.rnd() < CAST_CHANCE) {
      const c = castable[Math.floor(g.rnd() * castable.length)];
      this.hand.splice(this.hand.indexOf(c), 1);
      (isPermanent(c.p) ? this.battlefield : this.gy).push(c);
      this.open -= c.p.mv; this.castThisTurn.push(c.p);
      g.opponentEvent('opponentFirstSpell', this, c);
      g.opponentEvent('opponentCast', this, c);
      if (isPermanent(c.p)) g.opponentEvent('opponentPermanentEnters', this, c);
    }
    g.opponentEvent('opponentEndStep', this);
    // the monarch draws a card at the beginning of its end step (rule 724.1)
    if (g.monarchWho() === this.index && this.lib.length) { this.hand.push(this.lib.shift()); g.log(`${this.name} draws (the monarch)`); }
    while (this.hand.length > 7) { const c = this.hand.shift(); this.gy.push(c); g.opponentEvent('opponentDiscard', this, c); }
  }

  // how many of their cards are anywhere (they never lose cards, only move them)
  size() { return this.lib.length + this.hand.length + this.gy.length + this.exile.length + this.battlefield.length; }
}

export function makeOpponents(n, pool, g) {
  return pool?.length ? Array.from({ length: n }, (_, i) => new Opponent(i, pool, g)) : [];
}
