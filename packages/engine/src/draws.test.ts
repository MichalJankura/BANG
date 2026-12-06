import { describe, expect, it } from 'vitest';
import { applyCommand, actor, botCommand, createGame, setupActors, type DrawEvent, type State } from './index';

/** Odohra celu hru samymi botmi a vrati vsetky zaznamenane tahania. */
function playOut(seed: number): { events: DrawEvent[]; end: State } {
  let s = createGame([1, 2, 3, 4, 5].map(i => ({ id: `p${i}`, name: `Hráč ${i}` })), seed);
  let rnd = seed || 1;
  const rand = () => (rnd = (rnd * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const seen = new Map<number, DrawEvent>();
  for (let guard = 0; guard < 6000 && !s.winner; guard++) {
    const who = s.setup ? setupActors(s)[0] : actor(s);
    if (!who) break;
    const cmd = botCommand(s, who, rand);
    if (!cmd) break;
    s = applyCommand(s, who, cmd);
    for (const e of s.draws ?? []) seen.set(e.seq, e);
  }
  return { events: [...seen.values()].sort((a, b) => a.seq - b.seq), end: s };
}

describe('tahanie na vezenie, barel a dynamit', () => {
  const games = Array.from({ length: 40 }, (_, i) => playOut(i + 1).events);
  const all: DrawEvent[] = games.flat();

  it('zaznamena vsetky tri druhy', () => {
    expect(new Set(all.map(e => e.kind))).toEqual(new Set(['jail', 'barrel', 'dynamite']));
  });

  it('vysledok zodpoveda pravidlu a karte na stole', () => {
    for (const e of all) {
      expect(e.cards.length).toBeGreaterThan(0);
      expect(e.pick).toBeGreaterThanOrEqual(0);
      expect(e.pick).toBeLessThan(e.cards.length);
      if (e.kind === 'jail') {
        expect(e.subject?.type).toBe('prigione');
        expect(e.ok).toBe(e.cards.some(c => c.suit === 'hearts'));
      } else if (e.kind === 'barrel') {
        expect(e.ok).toBe(e.cards.some(c => c.suit === 'hearts'));
        if (e.subject) expect(e.subject.type).toBe('barile');
      } else {
        expect(e.subject?.type).toBe('dinamite');
        const boom = (c: { suit: string; rank: number }) => c.suit === 'spades' && c.rank >= 2 && c.rank <= 9;
        expect(e.ok).toBe(e.cards.some(c => !boom(c)));
        if (e.ok) { expect(e.to).toBeTruthy(); expect(e.dmg).toBeUndefined(); }
        else { expect(e.dmg).toBe(3); expect(e.to).toBeUndefined(); }
      }
    }
  });

  it('poradove cisla rastu a posledna udalost barela ma vysledok vystrelu', () => {
    for (const g of games) {
      const seqs = g.map(e => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    }
    expect(all.some(e => e.kind === 'barrel' && e.then)).toBe(true);
    for (const e of all) if (e.then === 'dodged') expect(e.kind).toBe('barrel');
  });

  it('stav drzi najviac 8 udalosti', () => {
    const { end } = playOut(3);
    expect((end.draws ?? []).length).toBeLessThanOrEqual(8);
  });
});
