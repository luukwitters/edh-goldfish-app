// FROZEN (2026-12-20, docs/archive/code-audit-2026-12.md C1a): table play is not used by the app or tested. The code stays in
// place, unused and unmaintained; nothing in the tests plays it.
// A full game: four players at one table, each a Game (src/engine/game.js) with its own deck and pilot. Players take turns
// in order from a random starting player; each attacks the other players and blocks by the combat rules and choices of src/engine/combat.js, with its own
// untapped creatures; life loss and damage go to the real players. A player at 0 life (or poisoned, or 21 commander
// damage) is out: no more turns, no blockers. Seat 0 is the deck being simulated; its records are the game's records.
//
// Milestones 1-3 of the full game (docs/engine.md): turns, combat in all directions, life totals, removal and board
// wipes from the players' real cards (src/engine/interact.js), the stack: counterspells and instants in the other
// players' turns (src/engine/stack.js), and (milestone 4) the other players' real cards for effects that use opponents'
// cards, triggers on what they do, ward, and attacking back. Not yet: deals and other politics.
import { Game } from './game.js';
import { Pilot } from './pilot.js';
import { instantRemoval, instantSpeedPlays, Stack } from './stack.js';

// the other players' pilots, made once per simulation: table = [{ name, profiles, config, identity }]
export const tablePilots = table => table.map(s => ({ ...s, pilot: new Pilot(s.profiles, { config: s.config ?? {}, identity: s.identity, archetypes: [] }) }));

// one game: a goldfish game, or a full game at a table when the other players are given (seats from tablePilots);
// returns { rec, logs }
export function playOne(profiles, o, pilot, others = null) {
  if (!others?.length) { const g = new Game(profiles, { ...o, pilot }); return { rec: g.play(), logs: g.logs }; }
  const table = new Table([{ name: 'you', profiles, pilot }, ...others], o);
  return { rec: table.play(), logs: table.you.logs };
}

// a player as the other players see it (Game.opps at a table): its library, hand, graveyard and exile, its permanents
// as cards (for "gain control of"), its lands. A card taken from it gets this view as its owner (card.owner), and loses it
// again when it goes back to one of the player's zones (Game.toOwner).
class SeatView {
  constructor(seat) { this.seat = seat; this.name = seat.name; }
  get lib() { return this.seat.lib; }
  get hand() { return this.seat.hand; }
  get gy() { return this.seat.gy; }
  get exile() { return this.seat.exile; }
  get commandZone() { return this.seat.commandZone; }
  get battlefield() { return this.seat.battlefield.filter(x => !x.token && !x.card.owner).map(x => x.card); }
  get lands() { return this.seat.lands().length; }
  // a permanent leaves without going to a zone: another player gains control of it
  takeFromBattlefield(card) { const x = this.seat.battlefield.find(y => y.card === card); if (x) this.seat.battlefield.splice(this.seat.battlefield.indexOf(x), 1); }
  size() { return this.seat.lib.length + this.seat.hand.length + this.seat.gy.length + this.seat.exile.length; }
}

export class Table {
  // seats: [{ profiles, pilot, goals }] (seat 0: the deck being simulated); o: the options of a game (turns, rnd, log, ...)
  constructor(seats, o) {
    this.rnd = o.rnd;
    this.games = seats.map((s, i) => new Game(s.profiles, { ...o, pilot: s.pilot, goals: i === 0 ? (o.goals ?? []) : [],
      log: i === 0 ? o.log : false, invariants: i === 0 && o.invariants, opponents: seats.length - 1, table: this, seat: i, idBase: i * 1e6 }));
    this.games.forEach((g, i) => { g.name = seats[i].name ?? `player ${i + 1}`; });
    // one log for the whole table (the other players' lines carry their name)
    if (o.log) for (const g of this.games) g.logs = this.games[0].logs;
    // each player's view of the others' life: the real life totals (drain and combat damage reach the real player)
    for (const g of this.games) {
      const others = this.others(g);
      const life = [];
      others.forEach((o, i) => Object.defineProperty(life, i, { get: () => o.life, set: v => { o.life = v; }, enumerable: true }));
      g.oppLife = life;
    }
    // a player's life going down (damage, life loss, a payment): the other players' "whenever an opponent loses life"
    // (amount: how much, "that much")
    for (const g of this.games) {
      let life = g.life;
      Object.defineProperty(g, 'life', { enumerable: true, configurable: true, get: () => life, set: v => {
        const lost = life - v; life = v;
        if (lost > 0) this.notify(g, 'opponentLosesLife', null, lost);
      } });
    }
    this.you = this.games[0];
    // each player's opponents are the other real players (effects that use opponents' cards)
    this.views = new Map(this.games.map(g => [g, new SeatView(g)]));
    for (const g of this.games) { g.opps = this.others(g).map(o => this.views.get(o)); g.oppSizes = g.opps.map(o => o.size()); }
    this.stack = new Stack(this);
  }
  others(g) { return this.games.filter(x => x !== g); }
  // the initiative (rule 725, Game.takeInitiative): one player; the one who takes it ventures into Undercity
  setInitiative(g) {
    this.initiative = g;
    g.log(`${g === this.you ? 'you take' : g.name + ' takes'} the initiative`);
    g.venture('Undercity');
  }
  // the monarch (rule 724, Game.becomeMonarch): one player; every player's "whenever ... becomes the monarch" triggers
  setMonarch(g) {
    if (this.monarch === g) return;
    this.monarch = g;
    g.log(`${g === this.you ? 'you become' : g.name + ' becomes'} the monarch`);
    for (const o of this.games) if (this.alive(o)) o.monarchChanged(o === g ? 'you' : this.others(o).indexOf(g));
  }
  // a player who leaves the game (rule 800.4a): everything it owns leaves the game, control effects that gave it another
  // player's permanent end (the permanent goes back to its owner), its spells and abilities on the stack are exiled
  leaveGame(g) {
    for (const x of [...g.battlefield]) {
      g.battlefield.splice(g.battlefield.indexOf(x), 1);
      const owner = x.card?.owner?.seat;
      if (owner && !x.token && this.alive(owner)) {
        delete x.card.owner;
        owner.battlefield.push(x);
        Object.defineProperty(x, 'ctl', { value: owner, enumerable: false, configurable: true });
        owner.log(`${x.p.name} comes back (${g.name} left the game)`);
      }
    }
    for (const o of this.games) if (o !== g) for (const x of [...o.battlefield]) if (x.card?.owner?.seat === g) o.battlefield.splice(o.battlefield.indexOf(x), 1);
    // an aura or equipment on a permanent that left: the aura goes to the graveyard, the equipment stays unattached
    for (const o of this.games) if (o !== g) for (const y of [...o.battlefield]) if (y.equippedTo && !o.battlefield.includes(y.equippedTo) && !this.games.some(q => q.battlefield.includes(y.equippedTo))) {
      if (y.p.auraBoost || y.p.subtypes.includes('Aura')) o.leave(y, 'graveyard'); else y.equippedTo = null;
    }
    for (const list of [this.stack.items, this.stack.pending]) for (let k = list.length - 1; k >= 0; k--) if (list[k].g === g) list.splice(k, 1);
    // its cards in every zone are gone too (nobody can reanimate or cast them any more)
    for (const zone of [g.lib, g.hand, g.gy, g.exile, g.commandZone]) zone.length = 0;
    for (const o of this.games) if (o !== g && o.borrowed) o.borrowed = o.borrowed.filter(b => (b.owner?.seat ?? b.card?.owner?.seat) !== g);
    // the monarch leaves the game: the active player becomes the monarch, or the next player in turn order when the
    // active player is the one leaving (rule 724.4)
    if (this.initiative === g) {
      const order = this.order ?? this.games, i = order.indexOf(this.active === g || !this.active ? g : this.active);
      const next = [...order.slice(i), ...order.slice(0, i)].find(o => o !== g && this.alive(o));
      this.initiative = null;
      if (next) this.setInitiative(next);
    }
    if (this.monarch === g) {
      const order = this.order ?? this.games, i = order.indexOf(this.active === g || !this.active ? g : this.active);
      const next = [...order.slice(i), ...order.slice(0, i)].find(o => o !== g && this.alive(o));
      this.monarch = null;
      if (next) this.setMonarch(next);
    }
  }
  // state-based actions for every player (Game.stateBased)
  stateBased() { for (const g of this.games) g.stateBased(); }
  // the other players' triggers on what player g does ("whenever an opponent casts a spell", "... land an opponent controls enters")
  notify(g, when, card = null, amount = null) { for (const o of this.others(g)) if (this.alive(o)) o.opponentEvent(when, this.views.get(g), card, amount); }
  // player g's cards that another player holds now (stolen, cast or exiled by them) - for the rule checks
  awayCards(g) {
    const v = this.views.get(g);
    return this.others(g).reduce((s, o) => s + o.battlefield.filter(x => !x.token && x.card.owner === v).length + o.borrowed.filter(b => b.card.owner === v).length
      + [...o.lib, ...o.hand, ...o.gy, ...o.exile].filter(c => c.owner === v).length, 0);
  }
  // priority order: the active player first, then the others in turn order (rule 101.4)
  apnap() { const i = this.order.indexOf(this.active ?? this.order[0]); return [...this.order.slice(i), ...this.order.slice(0, i)]; }
  alive(g) { return g.life > 0 && !this.out?.has(g); }

  play() {
    for (const g of this.games) g.setup();
    const start = Math.floor(this.rnd() * this.games.length);
    const order = [...this.games.slice(start), ...this.games.slice(0, start)];
    this.order = order;
    const you = this.you;
    you.rec.seatOrder = order.indexOf(you) + 1;       // 1: you start
    you.rec.lifeAt = {};
    for (let t = 1; t <= you.turns; t++) {
      this.round = t;
      for (const g of order) {
        if (!this.alive(g) || this.over()) continue;
        if (g !== you) you.log(`— ${g.name}'s turn ${t}`);
        let extra = 0;
        this.active = g;
        for (const o of this.games) o.wasMonarch = o.monarch;      // ("if you were the monarch as the turn began")
        do { g.takeTurn(t); this.stack.flush(); this.checkOut(t); } while (this.alive(g) && !this.over() && (g.extraTurns ?? 0) > 0 && extra++ < 3 && (g.extraTurns--, true));
        // shields "until end of turn" end (src/engine/stack.js)
        for (const o of this.games) for (const x of o.battlefield) { if (x.shield?.until === 'eot') delete x.shield; delete x.pump; delete x.marked; delete x.fog; delete x.regen; delete x.prevent; }
        for (const o of this.games) { delete o.fogged; delete o.preventShields; delete o.preventYou; o.expireLayers(); }
        // the end of the turn: the other players may use instant removal with the mana they kept open (src/engine/stack.js)
        for (const o of order) if (o !== g && this.alive(o) && !this.over()) { instantRemoval(o); this.stack.flush(); this.checkOut(t); }
        // the next player's last chance before its own turn: what it can still do at instant speed with its open mana
        const next = [...order.slice(order.indexOf(g) + 1), ...order.slice(0, order.indexOf(g))].find(o => this.alive(o));
        if (next && next !== g && !this.over()) { instantSpeedPlays(next); this.checkOut(t); }
      }
      you.rec.lifeAt[t] = Math.max(0, you.life);
      if (this.over()) break;
    }
    for (let t = 1; t <= you.turns; t++) you.rec.lifeAt[t] ??= Math.max(0, you.life);     // the game ended early
    if (you.rec.lostTurn === undefined) you.rec.lostTurn = null;
    you.rec.place = this.place();
    return you.rec;
  }

  // players at 0 life, with 10 poison or 21 damage from one commander, are out
  checkOut(t) {
    this.out ??= new Set();
    for (const g of this.games) {
      if (this.out.has(g)) continue;
      const poisoned = this.others(g).some(o => o.poison[this.others(o).indexOf(g)] >= 10);
      const commander = this.others(g).some(o => o.cmdDamage[this.others(o).indexOf(g)] >= 21);
      if (g.life <= 0 || poisoned || commander) {
        this.out.add(g);
        g.life = Math.min(0, g.life);
        this.leaveGame(g);
        if (g === this.you) { this.you.rec.lostTurn = t; this.you.log('you are out of the game'); }
        else this.you.log(`${g.name} is out of the game`);
      }
    }
    // the last one left wins
    if (this.alive(this.you) && this.others(this.you).every(g => !this.alive(g)) && this.you.rec.wonTurn === null) this.you.win('last player left');
  }
  over() { return this.games.filter(g => this.alive(g)).length <= 1 || !this.alive(this.you) || this.games.some(g => g.rec.wonTurn !== null); }
  // 1: you won (the last one left, or a "you win the game"); otherwise the place by life when the turns ran out
  place() {
    const you = this.you;
    if (you.rec.wonTurn !== null || (this.alive(you) && this.games.every(g => g === you || !this.alive(g)))) return 1;
    // out: last place for the first one out (players out at the same moment share the better place)
    if (!this.alive(you)) return this.games.length - [...this.out].indexOf(you);
    if (this.games.some(g => g !== you && g.rec.wonTurn !== null)) return 2;      // another player won ("you win the game")
    return 1 + this.games.filter(g => g !== you && this.alive(g) && g.life > you.life).length;
  }
}
