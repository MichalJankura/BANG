import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, Coins, Medal, RefreshCw, Search, Users, X } from 'lucide-react';
import { call } from './net';
import { useLang } from './i18n';
import { trErr } from './i18nData';

/** Jeden stol z tabule (server: openTables). */
export interface OpenTable {
  code: string;
  host: string;
  players: number;
  humans: number;
  bots: number;
  max: number;
  playing: boolean;
  ranked: boolean;
  goldRush: boolean;
  shadows: boolean;
}

/** Pozadia tabule: prelinaju sa pomaly, kazde ostane 9 s. */
const BOARD_BG = [1, 2, 3, 4, 5].map(i => `/cards/saloon-board${i}.webp`);
const BG_MS = 9000;
const POLL_MS = 6000;

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function BoardBackdrop() {
  const [i, setI] = useState(() => Math.floor(Math.random() * BOARD_BG.length));
  useEffect(() => {
    if (reduced()) return;
    const t = setInterval(() => setI(x => (x + 1) % BOARD_BG.length), BG_MS);
    return () => clearInterval(t);
  }, []);
  // v DOM je len predchadzajuci (dobieha prelinanie), aktualny a nasledujuci obrazok (kazdy ma ~250 kB)
  const n = BOARD_BG.length;
  const near = new Set([(i + n - 1) % n, i, (i + 1) % n]);
  return (
    <div className="tb-bg" aria-hidden="true">
      {BOARD_BG.map((src, k) => near.has(k) ? <img key={src} src={src} alt="" className={k === i ? 'is-on' : ''} draggable={false} /> : null)}
      <div className="tb-bg__shade" />
    </div>
  );
}

/** Natocenie plagatu podla kodu stola: kazdy visi trochu inak, ale pri obnove zoznamu sa neprehadzuje. */
const tilt = (code: string) => {
  let h = 0;
  for (const ch of code) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ((h % 7) - 3) * 0.55;
};

interface BoardProps {
  /** pripojenie k stolu s kodom; vrati chybu alebo nic */
  onJoin: (code: string) => void;
  busyCode: string | null;
  /** hrac ma meno alebo ucet (inak sa pripojit neda) */
  ready: boolean;
  hasAccount: boolean;
  ranked: boolean;
  /** pole na prezyvku (rychla hra bez mena) */
  nickField: ReactNode;
  onBack: () => void;
}

/** Tabula stolov: otvorene stoly ako plagaty Most Wanted, hladanie podla hostitela. */
export function TablesBoard({ onJoin, busyCode, ready, hasAccount, ranked, nickField, onBack }: BoardProps) {
  const { tr } = useLang();
  const [q, setQ] = useState('');
  const [tables, setTables] = useState<OpenTable[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const qRef = useRef(q);
  qRef.current = q;

  const load = useCallback(async () => {
    setLoading(true);
    const r = await call('tables', { q: qRef.current }) as { tables?: OpenTable[]; error?: string };
    setLoading(false);
    if (r.error) { setError(r.error); return; }
    setError('');
    setTables(Array.isArray(r.tables) ? r.tables : []);
  }, []);

  // hladanie s kratkym oneskorenim, potom pravidelne obnovovanie (len ked je karta viditelna)
  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load]);
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    const vis = () => { if (!document.hidden) void load(); };
    document.addEventListener('visibilitychange', vis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [load]);

  const shown = useMemo(() => tables ?? [], [tables]);

  return (
    <main className="tb-main">
      <BoardBackdrop />
      <div className="tb-wrap">
        <header className="tb-head">
          <button type="button" className="tb-back" onClick={onBack}><ArrowLeft size={18} />{tr('Späť', 'Back')}</button>
          <h1 className="tb-title">{tr('Tabuľa stolov', 'Table board')}</h1>
          <p className="tb-lead">{tr('Otvorené stoly v salóne. Vyber si hostiteľa a prisadni si.', 'Open tables in the saloon. Pick a host and take a seat.')}</p>
        </header>

        <div className="tb-tools">
          <label className="tb-search">
            <span className="tb-search__label">{tr('Hľadať podľa hostiteľa', 'Search by host')}</span>
            <span className="tb-search__box">
              <Search size={18} aria-hidden="true" />
              <input type="search" value={q} maxLength={24} onChange={e => setQ(e.target.value)} placeholder={tr('Meno hostiteľa', 'Host name')} autoComplete="off" enterKeyHint="search" />
              {q && <button type="button" className="tb-search__clear" onClick={() => setQ('')} aria-label={tr('Vymazať hľadanie', 'Clear search')}><X size={16} /></button>}
            </span>
          </label>
          <button type="button" className="tb-refresh" onClick={() => void load()} aria-label={tr('Obnoviť zoznam', 'Refresh list')} title={tr('Obnoviť zoznam', 'Refresh list')}>
            <RefreshCw size={18} className={loading ? 'is-spin' : ''} />
          </button>
        </div>

        {!ready && <div className="tb-need">{nickField}</div>}
        {error && <p className="tb-error" role="alert">{trErr(error)}</p>}

        {tables === null ? (
          <ul className="tb-grid" aria-busy="true" aria-label={tr('Načítavam stoly', 'Loading tables')}>
            {[0, 1, 2].map(i => <li key={i} className="tb-poster is-ghost" style={{ '--tilt': `${(i - 1) * 0.8}deg` } as CSSProperties}><div className="tb-paper" /></li>)}
          </ul>
        ) : shown.length === 0 ? (
          <div className="tb-empty">
            <div className="tb-paper tb-empty__paper">
              <span className="tb-wanted">{q ? tr('Nikto taký', 'No one') : tr('Prázdna tabuľa', 'Empty board')}</span>
              <p>{q
                ? tr(`Žiadny otvorený stôl s hostiteľom „${q}“.`, `No open table hosted by "${q}".`)
                : tr('Na tabuli zatiaľ nevisí žiadny stôl. Založ vlastný a pošli kód kamarátom.', 'No table is posted yet. Open your own and send the code to your friends.')}</p>
              <button type="button" className="bang-btn bang-btn--danger" onClick={q ? () => setQ('') : onBack}>
                {q ? tr('Zobraziť všetky stoly', 'Show all tables') : tr('Založiť vlastný stôl', 'Open your own table')}
              </button>
            </div>
          </div>
        ) : (
          <ul className="tb-grid" aria-label={tr('Otvorené stoly', 'Open tables')}>
            {shown.map((t, i) => {
              const needsAcc = t.ranked && !hasAccount;
              const can = ready && !needsAcc && !busyCode;
              return (
                <li key={t.code} className="tb-poster" style={{ '--tilt': `${tilt(t.code)}deg`, '--i': i } as CSSProperties}>
                  <article className="tb-paper" aria-label={tr(`Stôl hostiteľa ${t.host}`, `Table hosted by ${t.host}`)}>
                    <span className="tb-nail" aria-hidden="true" />
                    <span className="tb-wanted" aria-hidden="true">Most Wanted</span>
                    <span className="tb-rule" aria-hidden="true" />
                    <span className="tb-role">{tr('Hostiteľ', 'Host')}</span>
                    <h2 className="tb-host">{t.host}</h2>
                    <div className="tb-seats" aria-label={tr(`Pri stole ${t.players} zo ${t.max}`, `${t.players} of ${t.max} seats taken`)}>
                      <span className="tb-holes" aria-hidden="true">
                        {Array.from({ length: t.max }, (_, k) => <i key={k} className={k < t.humans ? 'is-human' : k < t.players ? 'is-bot' : ''} />)}
                      </span>
                      <span className="tb-count"><Users size={15} aria-hidden="true" /><b>{t.players}</b>/{t.max}</span>
                    </div>
                    <p className="tb-sub">
                      {t.playing
                        ? tr('Hra beží. Nahradíš bota, ak ťa hráči pustia.', 'Game in progress. You replace a bot if the players let you in.')
                        : t.bots
                          ? tr(`Čaká na hráčov. ${t.humans} ${t.humans === 1 ? 'človek' : t.humans < 5 ? 'ľudia' : 'ľudí'}, ${t.bots} ${t.bots === 1 ? 'bot' : t.bots < 5 ? 'boti' : 'botov'}.`, `Waiting for players. ${t.humans} ${t.humans === 1 ? 'person' : 'people'}, ${t.bots} ${t.bots === 1 ? 'bot' : 'bots'}.`)
                          : tr('Čaká na hráčov.', 'Waiting for players.')}
                    </p>
                    {(t.ranked || t.goldRush || t.shadows) && (
                      <ul className="tb-tags">
                        {t.ranked && <li className="is-ranked"><Medal size={13} aria-hidden="true" />Ranked</li>}
                        {t.goldRush && <li><Coins size={13} aria-hidden="true" />Gold Rush</li>}
                        {t.shadows && <li>{tr('Tieňoví pištoľníci', 'Shadow Gunslingers')}</li>}
                      </ul>
                    )}
                    <button type="button" className="bang-btn bang-btn--danger tb-join" disabled={!can} onClick={() => onJoin(t.code)}>
                      {busyCode === t.code ? tr('Pripájam…', 'Joining…') : t.playing ? tr('Požiadať o miesto', 'Ask for a seat') : tr('Prisadnúť si', 'Take a seat')}
                    </button>
                    {needsAcc && <p className="tb-note">{tr(ranked ? 'Na ranked stôl sa prihlás na úvode.' : 'Na ranked stôl treba účet. Prepni na úvode na Ranked.', ranked ? 'Sign in on the start page to join a ranked table.' : 'A ranked table needs an account. Switch to Ranked on the start page.')}</p>}
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </main>
  );
}
