import { CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SUIT_SYMBOL, rankLabel, type Card, type DrawEvent, type DrawKind, type GameView } from '@bang/engine';
import { CardView } from './Cards';
import { useLang } from './i18n';
import { useLayout } from './device';

/**
 * Taghanie na vazenie, barel a dynamit: karta na stole sa porovna s kartou z balika a vysledok sa ukaze velkou tabulou.
 * Zivy stav hry sa nemeni. Udalosti prichadzaju z enginu (view.draws), kazda sa ukaze vsetkym pri stole, jedna po druhej.
 * Casovanie (jednotka s) je v drawcheck.css, tu sa pocita len celkova dlzka, aby sa overlay zavrel sam.
 */

const Z = '︎';
const sym = (c: Card) => `${SUIT_SYMBOL[c.suit]}${Z}`;
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const MAX_QUEUE = 8;
/** dlzka prehravania v nasobkoch s: odchod kariet konci okolo 4.75, potom sa overlay zrusi */
const TOTAL = 5.15;

const goodOf = (kind: DrawKind) => (c: Card) =>
  kind === 'dynamite' ? !(c.suit === 'spades' && c.rank >= 2 && c.rank <= 9) : c.suit === 'hearts';

const life = (n: number, lang: string) => lang === 'sk' ? (n === 1 ? 'život' : n >= 2 && n <= 4 ? 'životy' : 'životov') : (n === 1 ? 'life' : 'lives');

/** Zastupna karta, ked sa tahalo na schopnost (Jourdonnais ma barel bez karty). */
const BARREL_STUB: Card = { id: -1, type: 'barile', suit: 'hearts', rank: 12 };

const maxSeq = (v: GameView) => Math.max(0, ...(v.draws ?? []).map(e => e.seq));

interface Gate<V> {
  /** posledny pohlad zo servera, ktory gate uz spracoval */
  last: V;
  /** predchadzajuci zivy pohlad (stav tesne pred novym tahanim) */
  prev: V;
  seen: number;
  queue: DrawEvent[];
  /** zmrazeny pohlad, ktory sa ukazuje, kym bezia animacie; null = ukazuje sa zivy */
  frozen: V | null;
  /** zivy pohlad po skonceni animacii (s odpoctom posunutym o cas animacie), aby objekt ostal stabilny */
  released: V | null;
  at: number;
}

/**
 * Brana animacii tahania. Ked pride pohlad s novym tahanim, stol ostane v stave pred nim (zmrazeny pohlad),
 * animacie sa prehraju jedna po druhej a az potom sa ukaze najnovsi stav. Server medzitym hru drzi (holdLeft),
 * takze tah sa pocas animacie neposunie. Skryta karta prehliadaca animacie preskakuje.
 */
export function useDrawGate<V extends GameView & { responseMs?: number }>(live: V): { view: V; ev: DrawEvent | null; done: () => void } {
  const g = useRef<Gate<V> | null>(null);
  const [, bump] = useState(0);
  if (!g.current) g.current = { last: live, prev: live, seen: maxSeq(live), queue: [], frozen: null, released: null, at: Date.now() };
  const st = g.current;
  if (st.last !== live) {
    const max = maxSeq(live);
    if (max < st.seen) st.seen = 0; // nova hra v tej istej miestnosti: poradie zacina odznova
    const fresh = (live.draws ?? []).filter(e => e.seq > st.seen);
    st.seen = Math.max(st.seen, max);
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (fresh.length && !hidden) {
      st.queue = [...st.queue, ...fresh].slice(-MAX_QUEUE);
      if (!st.frozen) st.frozen = st.prev;
    }
    st.prev = live;
    st.last = live;
    st.released = null;
    st.at = Date.now();
  }
  const done = useCallback(() => {
    const s = g.current!;
    s.queue = s.queue.slice(1);
    if (!s.queue.length && s.frozen) {
      s.frozen = null;
      // odpocet reakcie bezal uz pocas animacie (server ho o nu predlzil): ukaz zvysok
      const v = s.last, gone = Date.now() - s.at;
      s.released = v.responseMs !== undefined ? { ...v, responseMs: Math.max(0, v.responseMs - gone) } : v;
    }
    bump(n => n + 1);
  }, []);
  return { view: st.frozen ?? st.released ?? live, ev: st.queue[0] ?? null, done };
}

/** Animacia jedneho tahania nad stolom. Brana (useDrawGate) urcuje, ktora sa prave hra. */
export function DrawCheck({ ev, view, onDone }: { ev: DrawEvent | null; view: GameView; onDone: () => void }) {
  if (!ev) return null;
  return createPortal(<Scene key={ev.seq} ev={ev} view={view} onDone={onDone} />, document.body);
}

function Scene({ ev, view, onDone }: { ev: DrawEvent; view: GameView; onDone: () => void }) {
  const { tr, lang } = useLang();
  const layout = useLayout();
  const root = useRef<HTMLDivElement>(null);
  // onDone sa pri kazdom vykresleni rodica vytvara znova; casovac sa nesmie kvoli tomu restartovat
  const done = useRef(onDone);
  done.current = onDone;
  const finish = useRef(() => done.current()).current;
  const calm = reducedMotion();
  const s = layout === 'phone' ? 1.1 : 1;
  const name = view.players.find(p => p.id === ev.player)?.name ?? '?';
  const toName = ev.to ? view.players.find(p => p.id === ev.to)?.name ?? '?' : '';
  const good = goodOf(ev.kind);
  const out = ev.ok ? 'ok' : 'fail';
  const two = ev.cards.length > 1;
  const subject = ev.subject ?? BARREL_STUB;

  // Dlzka je rovnaka pre vsetkych (aj bez animacii), aby hra pri stole pokracovala naraz. Zatvorit sa neda:
  // tah stoji, kym scena nedobehne (server drzi hru rovnako dlho, DRAW_HOLD_MS).
  useEffect(() => {
    const t = setTimeout(finish, Math.round(TOTAL * s * 1000));
    return () => clearTimeout(t);
  }, [s, finish]);

  // dráhy letu z miest, kde karty naozaj su (hrac, balik, odhadzovaci balik), do ich miest v duele
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const mid = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    const q = (sel: string) => document.querySelector<HTMLElement>(sel)?.getBoundingClientRect() ?? null;
    const vw = window.innerWidth, vh = window.innerHeight;
    const seat = q(`[data-seat="${ev.player}"]`) ?? q('.gb-hand');
    const from = seat ? mid(seat) : { x: vw / 2, y: vh + 60 };
    const deck = mid(q('.bang-deck') ?? new DOMRect(vw / 2, vh * 0.3, 0, 0));
    const pile = mid(q('.bang-pile') ?? new DOMRect(vw / 2, vh * 0.3, 0, 0));
    const to = ev.to ? q(`[data-seat="${ev.to}"]`) : null;
    const setv = (n: Element | null, k: string, v: string) => (n as HTMLElement | null)?.style.setProperty(k, v);
    const box = el.querySelector('.dc-subjbox');
    const sr = box ? mid(box.getBoundingClientRect()) : { x: vw / 2, y: vh / 2 };
    setv(el.querySelector('.dc-subjin'), '--fx', `${from.x - sr.x}px`);
    setv(el.querySelector('.dc-subjin'), '--fy', `${from.y - sr.y}px`);
    el.querySelectorAll('.dc-dslot').forEach(slot => {
      const r = mid(slot.getBoundingClientRect());
      setv(slot, '--ax', `${pile.x - r.x}px`); setv(slot, '--ay', `${pile.y - r.y}px`);
      setv(slot.querySelector('.dc-drawfly'), '--fx', `${deck.x - r.x}px`);
      setv(slot.querySelector('.dc-drawfly'), '--fy', `${deck.y - r.y}px`);
    });
    const outEl = el.querySelector('.dc-subjout');
    if (ev.kind === 'dynamite' && ev.ok && to) {
      const t = mid(to);
      setv(outEl, '--ax', `${t.x - sr.x}px`); setv(outEl, '--ay', `${t.y - sr.y}px`); setv(outEl, '--ao', '1');
    } else {
      setv(outEl, '--ax', `${pile.x - sr.x}px`); setv(outEl, '--ay', `${pile.y - sr.y}px`); setv(outEl, '--ao', '0');
    }
    el.style.setProperty('--ex', `${sr.x}px`);
    el.style.setProperty('--ey', `${sr.y}px`);
    setv(el.querySelector('.dc-bullet'), '--bx', `${Math.max(60, sr.x - 70)}px`);
    setv(el.querySelector('.dc-bullet'), 'top', `${sr.y - 4}px`);
  }, [ev]);

  const kindWord = ev.kind === 'jail' ? tr('väzenie', 'jail') : ev.kind === 'barrel' ? tr('barel', 'the barrel') : tr('dynamit', 'dynamite');
  const rule = ev.kind === 'dynamite'
    ? tr(`Výbuch pri ♠${Z} 2 až 9`, `Explodes on ♠${Z} 2 to 9`)
    : ev.kind === 'jail' ? tr(`Únik pri ♥${Z} srdci`, `Escape on ♥${Z} hearts`) : tr(`Výstrel mine pri ♥${Z} srdci`, `The shot misses on ♥${Z} hearts`);
  const lost = ev.dmg ?? 3;

  const text = ((): { t: string; p: string; stamp: string } => {
    if (ev.kind === 'jail') return ev.ok
      ? { t: tr('Unikol z väzenia', 'Escaped from jail'), p: tr('Hrá svoj ťah ako obvykle.', 'Plays the turn as usual.'), stamp: tr('Voľný', 'Free') }
      : { t: tr('Zostáva vo väzení', 'Stays in jail'), p: tr('Tento ťah vynecháva. Pokračuje až v ďalšom ťahu.', 'Skips this turn. Plays again next turn.'), stamp: tr('Zatvorený', 'Locked') };
    if (ev.kind === 'barrel') {
      if (ev.ok && ev.then === 'dodged') return { t: tr('Barel zachránil', 'The barrel saved them'), p: tr('Výstrel minul. Netrafil netreba.', 'The shot missed. No Missed! needed.'), stamp: tr('Minul', 'Missed') };
      if (ev.ok) return { t: tr('Barel pomohol', 'The barrel helped'), p: tr('Výstrel ešte letí.', 'The shot is still coming.'), stamp: tr('Pomohol', 'Helped') };
      if (ev.then === 'ask') return { t: tr('Barel nepomohol', 'The barrel did not help'), p: tr(`Výstrel stále letí. ${name} musí zahrať Netrafil, inak stratí život.`, `The shot is still coming. ${name} must play a Missed!, or lose a life.`), stamp: tr('Trafil', 'Hit') };
      if (ev.then === 'hit') return { t: tr('Barel nepomohol', 'The barrel did not help'), p: tr(`${name} nemá Netrafil a stráca život.`, `${name} has no Missed! and loses a life.`), stamp: tr('Trafil', 'Hit') };
      return { t: tr('Barel nepomohol', 'The barrel did not help'), p: tr('Výstrel stále letí.', 'The shot is still coming.'), stamp: tr('Nepomohol', 'No help') };
    }
    return ev.ok
      ? { t: tr('Dynamit nevybuchol', 'The dynamite did not go off'), p: tr(`Putuje k hráčovi ${toName}.`, `It passes to ${toName}.`), stamp: tr('Bezpečné', 'Safe') }
      : { t: tr('Dynamit vybuchol', 'The dynamite exploded'), p: tr(`${name} stráca ${lost} ${life(lost, 'sk')}.`, `${name} loses ${lost} ${life(lost, 'en')}.`), stamp: tr('Výbuch', 'Boom') };
  })();

  const parts = Array.from({ length: 14 }, (_, i) => {
    const a = (i / 14) * Math.PI * 2, d = 90 + (i % 3) * 38;
    return { px: Math.round(Math.cos(a) * d), py: Math.round(Math.sin(a) * d) };
  });

  const goodIdx = ev.pick;
  return (
    <div ref={root} className="dc" data-kind={ev.kind} data-out={out} data-two={two ? 2 : 1} data-layout={layout} data-calm={calm ? 1 : 0}
      style={{ '--s': s } as CSSProperties} role="status" aria-live="polite">
      <div className="dc-lamp" />
      <div className="dc-stage">
        <div className="dc-tab">{tr(`${name} ťahá na ${kindWord}`, `${name} draws for ${kindWord}`)}</div>
        <div className="dc-duel">
          <div className="dc-col">
            <div className="dc-subjbox">
              <div className="dc-subjin"><div className="dc-subjout"><div className="dc-subjreact"><div className="dc-cardwrap">
                <CardView card={subject} size="table" />
                {ev.kind === 'jail' && <div className="dc-bars"><i /><i /><i /><i /><i /></div>}
                {ev.kind === 'barrel' && <div className="dc-ring" />}
                {ev.kind === 'dynamite' && <div className="dc-fuse"><i /></div>}
                {ev.kind === 'dynamite' && !ev.ok && <span className="dc-dmg">−{lost}</span>}
              </div></div></div></div>
            </div>
            <div className="dc-chip dc-sx">{rule}</div>
          </div>
          <div className="dc-bridge">
            <div className="dc-line" />
            <div className={`dc-medal dc-sx ${ev.kind === 'dynamite' ? 'is-black' : ''}`}>
              {ev.kind === 'dynamite' ? <>♠{Z}<small>{tr('2 až 9', '2 to 9')}</small></> : <>♥{Z}</>}
            </div>
          </div>
          <div className="dc-col">
            <div className="dc-drawn">
              {ev.cards.map((c, i) => {
                const g = good(c);
                const cls = two ? (ev.ok && i === goodIdx ? 'is-win' : 'is-lose') : '';
                return (
                  <div key={i} className={`dc-dslot ${cls}`}>
                    <div className="dc-drawfly"><CardView card={c} size="table" /></div>
                    <span className={`dc-idx dc-sx ${c.suit === 'hearts' || c.suit === 'diamonds' ? 'is-red' : ''}`}>{rankLabel(c.rank)}{sym(c)}</span>
                    <span className={`dc-mark ${g ? 'is-ok' : 'is-no'}`} style={two && !g && ev.ok ? { display: 'none' } : undefined} />
                  </div>
                );
              })}
            </div>
            {two && <div className="dc-pick">{ev.ok ? tr('Berie lepšiu z dvoch', 'Takes the better of two') : tr('Ani jedna nepomohla', 'Neither one helped')}</div>}
          </div>
        </div>
        <div className="dc-verdict">
          <h2>{text.t}</h2>
          <p>{text.p}</p>
          <div className="dc-stamp">{text.stamp}</div>
        </div>
      </div>
      {ev.kind === 'barrel' && <div className="dc-bullet" />}
      {ev.kind === 'dynamite' && <><div className="dc-flash" /><div className="dc-shock" />
        {parts.map((p, i) => <i key={i} className="dc-part" style={{ '--px': `${p.px}px`, '--py': `${p.py}px` } as CSSProperties} />)}</>}
    </div>
  );
}
