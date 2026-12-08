import { createServer } from 'node:http';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { randomBytes, randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, Socket } from 'socket.io';
import type { JoinReq, Member, Room } from './types.js';
import { iceServers } from './turn.js';
import { streamAuth, streamEnabled } from './stream.js';
import { TOO_MANY, httpLimit, assetLimit, rankAssetLimit, anonAssetLimit, tokenAssetLimit, handshakeLimit, eventLimit, ipEventLimit, rtcLimit, rtcIpLimit, chatLimit, chatIpLimit, createLimit, turnLimit, joinLimit, tablesLimit } from './limits.js';
import { SavedRoom, Snapshot, loadLatest, makeSaver, storesFromEnv } from './persist.js';
import { db, rankedEnabled, rankedStatus, type Profile } from './db.js';
import { AuthError, BusyError, loginIpLimit, registerIpLimit, resumeIpLimit, register, login, resume, logout, setRole } from './auth.js';
import { finalize, markLeft, newMatch, track } from './ranked.js';
import {
  RateLimiter, TOKEN_COOKIE, TRAP_PAGE, ban, clientIp, CODE_LEN, cleanChat, cleanCode, cleanName, cookieOf, hashToken, isBanned, isBotAgent, isTrapPath, parseCmd, resolveInside, robotsTxt, safePath,
  securityHeaders, setTokenCookie, socketRejectReason, trapMayBan, verifyToken,
} from './security.js';
import {
  Command, RuleError, SETUP_COMMANDS, State, actor, applyCommand, botCommand, createGame, eligible, eliminate, renamePlayer, setupActors, setupViewFor, viewFor,
} from '@bang/engine';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3001);
/** Slozka s obrazky karet (01_<klic>.webp). Vychozi: assets/cards v projekte. */
const CARDS_DIR = path.resolve(process.env.CARDS_DIR ?? path.join(here, '../../../assets/cards'));
const WEB_DIST = path.resolve(here, '../../web/dist');
/** Obrazky hodnosti (rank-01-prairie-greenhorn.webp …). */
const RANKS_DIR = path.resolve(process.env.RANKS_DIR ?? path.join(here, '../../../assets/ranks'));
const MIN_PLAYERS = Number(process.env.MIN_PLAYERS ?? 4);
const BOT_DELAY = Number(process.env.BOT_DELAY ?? 900);
/** Lehota pred dočasným zastúpením odpojeného hráča. */
const RECONNECT_MS = Number(process.env.RECONNECT_MS ?? 45_000);
/** Lehota pred odovzdaním vedenia lobby ďalšiemu hráčovi. */
const LOBBY_GRACE_MS = Number(process.env.LOBBY_GRACE_MS ?? 600_000);
/** Cas na reakciu (Vedla!, Indiani!, Duel, smrtelny zasah). 0 = bez limitu. */
const RESPONSE_MS = Number(process.env.RESPONSE_MS ?? 8000);
const REACTIONS = new Set(['bang', 'indians', 'duel', 'lethal', 'arrange']);
/** Kolko ms ma jeden hrac na schvalenie pripojenia noveho hraca do rozbehnutej hry, potom sa otazka presunie na dalsieho. */
const JOIN_ASK_MS = Number(process.env.JOIN_ASK_MS ?? 20_000);
const MAX_JOIN_REQS = 3;

const rooms = new Map<string, Room>();

/** Hash tokenu clena (z aktualneho tokenu, alebo z obnoveneho snimku); undefined pri botovi. */
const tokenHash = (m: Member): string | undefined => (m.token ? hashToken(m.token) : m.th);
/** Patri token tomuto clenovi? Po obnove zo snimku sa porovnava hash a pri zhode sa token doplni. */
function ownsToken(m: Member, token: string): boolean {
  if (m.bot) return false;
  if (m.token) return m.token === token;
  if (m.th && m.th === hashToken(token)) { m.token = token; m.th = undefined; return true; }
  return false;
}

// ---------- trvaly stav ----------

const stores = storesFromEnv();
const saver = makeSaver(stores, (): Snapshot => ({
  v: 1,
  savedAt: Date.now(),
  rooms: [...rooms.values()].filter(r => r.members.some(m => !m.bot)).map((r): SavedRoom => ({
    code: r.code, host: r.host, opts: r.opts, kicked: [...r.kicked], touched: r.touched,
    members: r.members.map(m => ({ id: m.id, th: tokenHash(m), name: m.name, bot: m.bot, ...(m.acct ? { acct: m.acct, badge: m.badge } : {}) })),
    state: r.state,
    ...(r.ranked ? { ranked: true, match: r.match ?? null } : {}),
  })),
}));
/** Lehota na návrat po reštarte pred dočasným zastúpením. */
const RESTORE_GRACE_MS = Number(process.env.RESTORE_GRACE_MS ?? 150_000);

function dispose(r: Room) {
  for (const m of r.members) if (m.grace) clearTimeout(m.grace);
  if (r.botTimer) clearTimeout(r.botTimer);
  if (r.resp) clearTimeout(r.resp.timer);
  if (r.idle) clearTimeout(r.idle);
  for (const q of r.joinReqs) { if (q.timer) clearTimeout(q.timer); q.socket.emit('joinResult', { ok: false, error: 'Miestnosť zanikla' }); }
  r.joinReqs = [];
  rooms.delete(r.code);
  saver.schedule();
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json',
};

const REAL_ROOTS = new Map<string, string>();
/** Skutocna cesta (po rozbaleni symlinkov) musi ostat v priecinku, inak sa subor nepodava. */
function inside(root: string, file: string): boolean {
  try {
    let r = REAL_ROOTS.get(root);
    if (!r) { r = realpathSync(root); REAL_ROOTS.set(root, r); }
    const real = realpathSync(file);
    return real === r || real.startsWith(r + path.sep);
  } catch { return false; }
}

function sendFile(res: import('node:http').ServerResponse, file: string, cache = 'max-age=3600') {
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': cache });
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

function deny(res: import('node:http').ServerResponse, code: number, text = '') {
  if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

/** Povolene Origin hlavicky navyse k tomu istemu hostu (ALLOWED_ORIGINS=https://hra.example,https://www.hra.example). */
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS ?? '').split(',').map(x => x.trim()).filter(Boolean));

const http = createServer((req, res) => {
  try {
    securityHeaders(req, res);
    const ip = clientIp(req);
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(res, 405);
    const url = safePath(req.url);
    if (url === null) return deny(res, 400, 'Bad request');
    if (isBanned(ip)) return deny(res, 403);
    if (!httpLimit.take(ip)) { res.setHeader('Retry-After', '60'); return deny(res, 429, 'Too many requests'); }

    // Honeypot: skryty odkaz v HTML (navstivi ho len bot, ktory nerespektuje robots.txt) a sondy skenerov (/.env, /wp-login.php ...).
    // Odpoved vyzera ako obycajna stranka, aby scraper nezistil, ze ho server odhalil; dalsie poziadavky uz dostanu 403.
    if (isTrapPath(url)) {
      if (trapMayBan(req)) banIp(ip, `http ${url.slice(0, 60)}`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
      return res.end(req.method === 'HEAD' ? undefined : TRAP_PAGE);
    }
    if (url === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(robotsTxt()); }
    if (url.startsWith('/socket.io')) return deny(res, 404);

    const agent = String(req.headers['user-agent'] ?? '');
    if (isBotAgent(agent)) return deny(res, 403, 'Forbidden');

    if (url.startsWith('/cards/')) {
      // Cross-site nacitanie (hotlinking, cudzia stranka) sa odmietne; limity su tvrdsie bez platneho tokenu relacie.
      if (req.headers['sec-fetch-site'] === 'cross-site') return deny(res, 403);
      const tok = verifyToken(cookieOf(req, TOKEN_COOKIE), agent);
      const ok = tok ? tokenAssetLimit.take(tok) && assetLimit.take(ip) : anonAssetLimit.take(ip);
      if (!ok) { res.setHeader('Retry-After', '60'); return deny(res, 429, 'Too many requests'); }
      const name = path.posix.basename(url);
      const file = /^[\w-]+\.webp$/.test(name) ? resolveInside(CARDS_DIR, name) : null;
      if (file && existsSync(file) && statSync(file).isFile() && inside(CARDS_DIR, file)) return sendFile(res, file);
      return deny(res, 404);
    }
    if (url.startsWith('/ranks/')) {
      // Odznaky hodnosti: male verejne obrazky, rovnaka ochrana proti hotlinkingu ako karty.
      if (req.headers['sec-fetch-site'] === 'cross-site') return deny(res, 403);
      if (!rankAssetLimit.take(ip)) { res.setHeader('Retry-After', '60'); return deny(res, 429, 'Too many requests'); }
      const name = path.posix.basename(url);
      const file = /^rank-\d{2}-[a-z-]+\.webp$/.test(name) ? resolveInside(RANKS_DIR, name) : null;
      if (file && existsSync(file) && statSync(file).isFile() && inside(RANKS_DIR, file)) return sendFile(res, file, 'max-age=86400');
      return deny(res, 404);
    }
    // Produkcni rezim: server podava i sestaveny web (npm run build).
    if (existsSync(WEB_DIST)) {
      const file = url === '/' ? null : resolveInside(WEB_DIST, url);
      if (file && existsSync(file) && statSync(file).isFile() && inside(WEB_DIST, file)) return sendFile(res, file);
      // Web pouziva hash routing, takze index.html patri len na "/" a "/index.html". Ostatne cesty su 404
      // (ziadny "soft 404", ziadne sondovanie /.env, /admin a pod.).
      if (url !== '/' && url !== '/index.html') return deny(res, 404);
      // HTML sa necachuje a pri kazdom nacitani vyda cerstvy podpisany token relacie.
      setTokenCookie(req, res, agent);
      return sendFile(res, path.join(WEB_DIST, 'index.html'), 'no-store');
    }
    deny(res, 404, 'BANG! server bezi. Web spusti cez "npm run dev".');
  } catch (e) {
    console.error('HTTP chyba:', e);
    deny(res, 500, 'Internal error');
  }
});
http.on('clientError', (_e, socket) => { socket.destroy(); });
http.headersTimeout = 15_000;
http.requestTimeout = 30_000;

const io = new Server(http, {
  // Ziadne CORS ako predtym (origin: true) a kontrola Origin pri WebSockete, aby sa cudzia stranka nemohla pripojit.
  // A complete WebRTC description includes ICE candidates and JSON framing.
  maxHttpBufferSize: 64 * 1024,
  pingTimeout: 20_000,
  allowRequest: (req, cb) => {
    const origin = req.headers.origin;
    const hip = clientIp(req);
    if (isBanned(hip)) return cb('banned', false);
    // Len prehliadac: skripty bez User-Agenta prehliadaca alebo bez Origin pri WebSockete (zoznam stolov, hadanie kodov) neprejdu.
    if (socketRejectReason(req)) return cb('forbidden', false);
    if (!handshakeLimit.take(hip)) return cb('rate', false);
    if (!origin) return cb(null, true);
    try { cb(null, new URL(origin).host === req.headers.host || ALLOWED_ORIGINS.has(origin)); } catch { cb(null, false); }
  },
});

/** Zakaz IP z honeypotu: zapise sa, a vsetky jej otvorene spojenia sa hned odpoja. */
function banIp(ip: string, why: string) {
  const ms = ban(ip);
  console.warn(`Honeypot: zakaz ${ip} na ${Math.round(ms / 60_000)} min (${why})`);
  for (const s of io.sockets.sockets.values()) if (clientIp(s.request) === ip) s.disconnect(true);
}

const MAX_ROOMS = Number(process.env.MAX_ROOMS ?? 200);
const MAX_SOCKETS_PER_IP = Number(process.env.MAX_SOCKETS_PER_IP ?? 12);
const ROOM_IDLE_MS = 6 * 3_600_000;
const sockPerIp = new Map<string, number>();

// Upratovanie: miestnosti bez aktivity sa po case zmazu (inak by sa hromadili v pamati).
setInterval(() => {
  const t = Date.now();
  for (const [code, r] of rooms) {
    if (t - r.touched > ROOM_IDLE_MS && !r.members.some(m => m.socket)) dispose(r);
  }
}, 600_000).unref();

const fieldOf = (d: unknown, k: string): unknown => (d && typeof d === 'object' ? (d as Record<string, unknown>)[k] : typeof d === 'string' && k === 'name' ? d : undefined);
/** Skryte pole formulara ("website") vyplnaju len boty. */
const trapped = (d: unknown) => d !== null && typeof d === 'object' && typeof (d as Record<string, unknown>).hp === 'string' && (d as Record<string, string>).hp.length > 0;
/** Dve mena v miestnosti nesmu byt rovnake (inak sa da vydavat za ineho hraca). */
function uniqueName(r: Room, name: string): string {
  const taken = new Set(r.members.map(m => m.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; i < 10; i++) { const n = `${name.slice(0, 13)} ${i}`; if (!taken.has(n.toLowerCase())) return n; }
  return `${name.slice(0, 11)} ${randomInt(100, 999)}`;
}


/** Udalost pre vsetkych v miestnosti (odchod hraca, zmena zakladatela). Klient ju ukaze ako upozornenie. */
function notify(r: Room, msg: { t: 'left' | 'kicked' | 'dropped' | 'host' | 'joined' | 'back'; name: string; id?: string; bot?: boolean; killed?: boolean; was?: string }) {
  for (const m of r.members) m.socket?.emit('notice', msg);
}

/**
 * Hrac odchadza (odisiel sam, zakladatel ho vyhodil, alebo sa neozval). V rozohratej hre ho nahradi bot,
 * aby hra isla dalej; inak (lobby, koniec hry) z miestnosti zmizne. Ak odisiel zakladatel, zakladatelom sa stane iny clovek.
 */
function depart(r: Room, m: Member, why: 'left' | 'kicked' | 'dropped', killed = false) {
  if (m.grace) { clearTimeout(m.grace); m.grace = null; }
  const running = !!r.state && !r.state.winner;
  const toBot = running && !killed;
  m.socket = null; m.voice = false;
  if (toBot && r.match) markLeft(r.match, m.id);
  if (toBot) { m.bot = true; m.token = ''; m.th = undefined; }
  else r.members = r.members.filter(x => x !== m);
  if (!r.members.some(x => !x.bot)) { dispose(r); return; }
  notify(r, { t: why, name: m.name, bot: toBot, ...(killed ? { killed: true } : {}) });
  // Ak tento hrac prave schvaloval pripojenie, otazka sa presunie na dalsieho.
  for (const q of [...r.joinReqs]) if (q.ask === m.id) askNext(r, q);
  if (r.host === m.id) {
    const next = r.members.find(x => !x.bot && x.socket) ?? r.members.find(x => !x.bot)!;
    r.host = next.id;
    notify(r, { t: 'host', name: next.name, id: next.id });
  }
  broadcast(r);
}

// ---------- pripojenie do rozbehnutej hry ----------

/** Bot s najvyssim poctom zivotov (zivy), ktoreho moze novy hrac nahradit. */
function pickBot(r: Room): { m: Member; hp: number } | null {
  const st = r.state;
  if (!st || st.winner) return null;
  let best: { m: Member; hp: number } | null = null;
  for (const m of r.members) {
    if (!m.bot) continue;
    const p = st.players.find(x => x.id === m.id);
    if (!p || !p.alive || p.ghost) continue;
    if (!best || p.hp > best.hp) best = { m, hp: p.hp };
  }
  return best;
}

/** Porovnanie mien bez ohladu na velkost pismen a diakritiku. */
const fold = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const TABLES_MAX = 60;

/**
 * Tabula stolov: otvorene stoly, ku ktorym sa da prisadnut. Lobby, ktore nie je plne, a rozbehnuta
 * rychla hra, v ktorej je bot na nahradenie a niekto, kto pripojenie schvali. Len verejne udaje.
 */
function openTables(query: string) {
  const q = fold(query.trim()).slice(0, 24);
  const out: object[] = [];
  for (const r of rooms.values()) {
    const humans = r.members.filter(m => !m.bot && m.socket);
    if (!humans.length || r.state?.winner) continue;
    const playing = !!r.state;
    if (playing ? r.ranked || !pickBot(r) || !approvers(r).length : r.members.length >= 7) continue;
    const host = r.members.find(m => m.id === r.host)?.name ?? humans[0].name;
    if (q && !fold(host).includes(q)) continue;
    out.push({
      code: r.code, host, players: r.members.length, humans: humans.length, bots: r.members.filter(m => m.bot).length, max: 7,
      playing, ranked: !!r.ranked, goldRush: r.opts.goldRush, shadows: r.opts.shadows, touched: r.touched,
    });
  }
  // najprv lobby (cakaju na hracov), v nich najnovsie
  return (out as { playing: boolean; touched: number }[]).sort((a, b) => Number(a.playing) - Number(b.playing) || b.touched - a.touched)
    .slice(0, TABLES_MAX).map(({ touched: _t, ...t }) => t);
}

/** Kto moze pripojenie schvalit: pripojeni ludia, zakladatel prvy. */
function approvers(r: Room): Member[] {
  const humans = r.members.filter(m => !m.bot && m.socket);
  return [...humans.filter(m => m.id === r.host), ...humans.filter(m => m.id !== r.host)];
}

/** Zrusi otazku (casovac, okno u schvalovatela) a vyradi ziadost zo zoznamu. */
function dropReq(r: Room, q: JoinReq) {
  if (q.timer) { clearTimeout(q.timer); q.timer = null; }
  if (q.ask) { r.members.find(m => m.id === q.ask)?.socket?.emit('joinAsk', { id: q.id, end: true }); q.ask = null; }
  r.joinReqs = r.joinReqs.filter(x => x !== q);
  q.release();
}

/** Posle otazku dalsiemu hracovi, ktory ju este nedostal. Ak uz nikto nezostal, ziadost sa zamietne. */
function askNext(r: Room, q: JoinReq) {
  if (q.timer) { clearTimeout(q.timer); q.timer = null; }
  if (q.ask) { r.members.find(m => m.id === q.ask)?.socket?.emit('joinAsk', { id: q.id, end: true }); q.ask = null; }
  const next = approvers(r).find(m => !q.tried.includes(m.id));
  if (!next) return finishJoin(r, q, 'Nikto z hráčov na tvoju žiadosť včas neodpovedal');
  q.tried.push(next.id);
  q.ask = next.id;
  const pick = pickBot(r);
  next.socket!.emit('joinAsk', { id: q.id, name: q.name, ms: JOIN_ASK_MS, host: next.id === r.host, bot: pick ? { name: pick.m.name, hp: pick.hp } : null });
  q.socket.emit('joinStatus', { asking: next.name, host: next.id === r.host });
  q.timer = setTimeout(() => { q.timer = null; askNext(r, q); }, JOIN_ASK_MS);
}

/** Skonci ziadost: s chybou ju zamietne, bez chyby noveho hraca dosadi na miesto bota s najviac zivotmi. */
function finishJoin(r: Room, q: JoinReq, error?: string) {
  dropReq(r, q);
  const fail = (e: string) => { q.socket.emit('joinResult', { ok: false, error: e }); };
  if (error) return fail(error);
  if (!q.socket.connected) return;
  const pick = pickBot(r);
  if (!r.state || r.state.winner) return fail('Hra medzitým skončila');
  if (!pick) return fail('V hre už nie je bot, ktorého by si mohol nahradiť');
  if (r.kicked.has(hashToken(q.token))) return fail('Zakladateľ ťa vyhodil z miestnosti');
  const bot = pick.m;
  const was = bot.name;
  bot.name = uniqueName({ members: r.members.filter(x => x !== bot) } as Room, q.name);
  bot.bot = false; bot.token = q.token; bot.th = undefined; bot.voice = false; bot.socket = null;
  r.state = renamePlayer(r.state, bot.id, bot.name);
  q.socket.emit('joinResult', { ok: true, code: r.code });
  q.attach(bot);
  notify(r, { t: 'joined', name: bot.name, was });
}

function newCode(): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) {
    const code = Array.from({ length: CODE_LEN }, () => abc[randomInt(abc.length)]).join('');
    if (!rooms.has(code)) return code;
  }
}

/**
 * Ak sa caka na reakciu cloveka, spusti odpocet. Po vyprsani server odpovie za neho:
 * pri smrtelnom zasahu zahra Pivo, ak ho ma, inak prijme zasah.
 */
function armResponse(room: Room) {
  const s = room.state;
  const pd = s?.pending;
  const human = pd && room.members.find(m => m.id === pd.player && !m.bot);
  if (!s || !pd || s.winner || !human || !REACTIONS.has(pd.kind) || RESPONSE_MS <= 0) {
    if (room.resp) { clearTimeout(room.resp.timer); room.resp = null; }
    return;
  }
  if (room.resp?.version === s.version) return;
  if (room.resp) clearTimeout(room.resp.timer);
  const version = s.version;
  const hold = holdLeft(room);
  const timer = setTimeout(() => {
    room.resp = null;
    const cur = room.state;
    if (!cur || cur.version !== version || !cur.pending) return;
    const who = cur.pending.player;
    const beer = cur.pending.kind === 'lethal' ? eligible(cur, who)[0] : undefined;
    const cmd: Command = cur.pending.kind === 'arrange' ? { type: 'arrange', shuffle: true }
      : beer !== undefined ? { type: 'respond', cardId: beer } : { type: 'pass' };
    try { room.state = applyCommand(cur, who, cmd); } catch (e) { console.error('Odpocet: neplatny tah', e); return; }
    broadcast(room);
  }, hold + RESPONSE_MS + 500);
  room.resp = { version, at: Date.now() + hold + RESPONSE_MS, timer };
}

const IDLE_MS = Number(process.env.IDLE_MS ?? 90_000);
/** Dlzka animacie jedneho tahania (vazenie, barel, dynamit) u klienta. Pocas nej hra stoji. 0 to vypne. */
const DRAW_HOLD_MS = Number(process.env.DRAW_HOLD_MS ?? 5800);

/**
 * Kolko ms este bezi animacia tahania. Kazde nove tahanie (state.draws) predlzi pauzu o DRAW_HOLD_MS,
 * takze viac tahani za sebou (dynamit a hned vazenie) sa prehra jedno po druhom a hra sa medzitym neposunie.
 */
function holdLeft(room: Room): number {
  const s = room.state;
  const seq = s?.drawSeq ?? 0;
  const now = Date.now();
  if (!s || s.setup || room.drawSeq === undefined || seq < room.drawSeq || DRAW_HOLD_MS <= 0) {
    room.drawSeq = seq;
    if (!s) room.holdUntil = 0;
  } else if (seq > room.drawSeq) {
    const n = Math.max(1, Math.min(seq - room.drawSeq, (s.draws ?? []).filter(e => e.seq > room.drawSeq!).length));
    room.holdUntil = Math.max(now, room.holdUntil ?? 0) + n * DRAW_HOLD_MS;
    room.drawSeq = seq;
  }
  return Math.max(0, (room.holdUntil ?? 0) - now);
}

/**
 * Neaktivny clovek by zablokoval celu hru (aj naschval). Ak sa po IDLE_MS nepohne, jeho tah za neho
 * odohra rovnaky nahodny bot ako pri botoch. IDLE_MS=0 to vypne.
 */
function armIdle(room: Room) {
  if (room.idle) { clearTimeout(room.idle); room.idle = null; }
  const s = room.state;
  if (!s || s.winner || IDLE_MS <= 0) return;
  const who = (st: State) => (st.setup ? setupActors(st) : [actor(st)]).filter((x): x is string => !!x);
  if (!room.members.some(m => !m.bot && m.socket && who(s).includes(m.id))) return;
  const version = s.version;
  room.idle = setTimeout(() => {
    room.idle = null;
    const cur = room.state;
    if (!cur || cur.version !== version || cur.winner) return;
    for (const id of who(cur)) {
      const m = room.members.find(x => x.id === id && !x.bot);
      if (!m || !room.state) continue;
      const cmd = botCommand(room.state, id);
      if (!cmd) continue;
      try { room.state = applyCommand(room.state, id, cmd); } catch (e) { console.error('AFK: neplatny tah', (e as Error).message); }
    }
    broadcast(room);
  }, cur_ms(s) + holdLeft(room));
}
const cur_ms = (s: State) => (s.setup ? Math.min(IDLE_MS, 60_000) : IDLE_MS);

/** Ranked: sledovanie zapasu (zaciatok, vyradenia) a jednorazovy zapis vysledku po konci hry. */
function trackRanked(room: Room) {
  const m = room.match, st = room.state;
  if (!room.ranked || !m || !st) return;
  if (track(m, st)) void finalize(room, m, st, () => { saver.schedule(); if (rooms.get(room.code) === room) broadcast(room); });
}

function broadcast(room: Room) {
  room.touched = Date.now();
  holdLeft(room);
  trackRanked(room);
  saver.schedule();
  armResponse(room);
  armIdle(room);
  const lobby = {
    code: room.code,
    host: room.host,
    started: !!room.state,
    minPlayers: MIN_PLAYERS,
    voiceProvider: streamEnabled ? 'stream' : 'p2p',
    opts: room.opts,
    ranked: !!room.ranked,
    ...(room.match && room.match.status !== 'playing' ? { matchStatus: room.match.status } : {}),
    players: room.members.map(m => ({ id: m.id, name: m.name, bot: m.bot, connected: m.bot || !!m.socket, voice: m.voice, ...(m.badge ? { badge: m.badge } : {}) })),
  };
  for (const m of room.members) {
    if (!m.socket) continue;
    m.socket.emit('room', { ...lobby, me: m.id });
    const resp = room.resp ? { responseMs: Math.max(0, room.resp.at - Date.now()), responseTotal: RESPONSE_MS } : {};
    const st = room.state;
    m.socket.emit('view', !st ? null : st.setup ? setupViewFor(st, m.id) : { ...viewFor(st, m.id), ...resp });
  }
  scheduleBots(room);
}

function playsAutomatically(m: Member) {
  return m.bot || (!m.socket && !m.grace);
}

/** Automatické ťahy pokračujú, pokiaľ je pri stole niekto pripojený. */
function scheduleBots(room: Room) {
  if (room.botTimer || !room.state || room.state.winner || !room.members.some(m => m.socket)) return;
  // Pocas vyberu rol a postav moze tahat ktorykolvek bot, ktory este nevybral.
  const candidates = room.state.setup ? setupActors(room.state) : [actor(room.state)];
  const m = room.members.find(x => playsAutomatically(x) && candidates.includes(x.id));
  if (!m) return;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    if (!room.state || !room.members.some(x => x.socket)) return;
    if (!playsAutomatically(m)) { scheduleBots(room); return; }
    if (!room.state.setup && holdLeft(room) > 50) { scheduleBots(room); return; }
    const cmd = botCommand(room.state, m.id);
    if (cmd) {
      try { room.state = applyCommand(room.state, m.id, cmd); }
      catch (e) { console.error('Bot: neplatny tah', cmd, e); return; }
    }
    broadcast(room);
  }, room.state.setup ? Math.min(BOT_DELAY, 450) : BOT_DELAY + holdLeft(room));
}

io.on('connection', socket => {
  const ip = clientIp(socket.request);
  const token = String(socket.handshake.auth?.token ?? '');
  if (!/^[0-9a-f]{32}$/.test(token)) { socket.disconnect(); return; }
  const open = (sockPerIp.get(ip) ?? 0) + 1;
  if (open > MAX_SOCKETS_PER_IP || isBanned(ip)) { socket.disconnect(); return; }
  sockPerIp.set(ip, open);
  socket.on('disconnect', () => { const n = (sockPerIp.get(ip) ?? 1) - 1; if (n <= 0) sockPerIp.delete(ip); else sockPerIp.set(ip, n); });

  // Povolene udalosti a pocet ich argumentov (bez ack). Cokolvek ine sa zahodi, ack sa vzdy zjednoti na funkciu/undefined.
  const ARITY: Record<string, number> = { auth: 1, create: 1, join: 1, addBot: 0, removeBot: 0, start: 0, toLobby: 0, cmd: 1, options: 1, kick: 1, joinAnswer: 1, joinCancel: 0, tables: 1, voice: 1, rtc: 1, chat: 1, leave: 1, shuffleLive: 1 };
  socket.use((packet, next) => {
    const ev = String(packet[0]);
    const args = packet.slice(1);
    const ack = typeof args[args.length - 1] === 'function' ? (args.pop() as (r: object) => void) : undefined;
    const n = ARITY[ev];
    if (n === undefined) { if (eventLimit.take(socket.id) && ipEventLimit.take(ip)) ack?.({ error: 'Neplatný príkaz' }); return; }
    // Signalizacia hlasu a chat maju vlastne limity, aby ich nahromadenie nezablokovalo samotnu hru (a naopak).
    const ok = ev === 'rtc' || ev === 'shuffleLive' ? rtcLimit.take(socket.id) && rtcIpLimit.take(ip)
      : ev === 'chat' ? chatLimit.take(socket.id) && chatIpLimit.take(ip)
      : eventLimit.take(socket.id) && ipEventLimit.take(ip);
    if (!ok) { ack?.({ error: TOO_MANY }); return; }
    const fixed = args.slice(0, n);
    while (fixed.length < n) fixed.push(undefined);
    packet.length = 0;
    packet.push(ev, ...fixed, ...(ack ? [ack] : []));
    next();
  });
  /** Chyba v obsluhe jednej udalosti nesmie zhodit proces. */
  const on = (ev: string, fn: (...a: never[]) => unknown) => socket.on(ev, (...a: unknown[]) => {
    const fail = (e: unknown) => console.error(`handler ${ev}:`, (e as Error).message);
    try { const r = (fn as (...x: unknown[]) => unknown)(...a); if (r instanceof Promise) r.catch(fail); } catch (e) { fail(e); }
  });

  socket.emit('serverInfo', { ranked: rankedEnabled });

  let room: Room | null = null;
  let me: Member | null = null;
  /** moja ziadost o vstup do rozbehnutej hry, ktora caka na schvalenie */
  let pendingJoin: { r: Room; q: JoinReq } | null = null;
  const cancelJoin = () => {
    if (!pendingJoin) return;
    const { r, q } = pendingJoin;
    pendingJoin = null;
    dropReq(r, q);
  };

  const attach = (r: Room, m: Member) => {
    room = r; me = m;
    m.socket?.disconnect();
    m.socket = socket;
    m.voice = false;              // nove spojenie sa do hlasu pripaja znova
    if (m.grace) { clearTimeout(m.grace); m.grace = null; }   // vratil sa vcas, bot ho nenahradi
    transferAbsentHost(r);
    broadcast(r);
    const res = r.state?.winner ? r.match?.results?.[m.id] : undefined;
    if (res) socket.emit('matchResult', res);
  };

  // ---------- ucet (ranked) ----------

  /** Prihlaseny ucet tohto spojenia a jeho relacia (token sa drzi len v pamati spojenia a u klienta). */
  let account: Profile | null = null;
  let session: string | null = null;
  /** Prebiehajuca operacia s uctom: ranked create/join na nu pocka (klient posiela resume hned po pripojeni). */
  let authP: Promise<unknown> = Promise.resolve();
  const pub = (p: Profile) => ({ nickname: p.nickname, preferredRole: p.preferredRole, xp: p.xp, rating: p.rating, rankId: p.rankId, gamesPlayed: p.gamesPlayed, gamesWon: p.gamesWon });
  const badgeOf = (p: Profile) => ({ rankId: p.rankId, preferredRole: p.preferredRole, rating: p.rating });
  const inRanked = () => !!room?.ranked && !!me && room.members.includes(me) && !me.bot;

  on('auth', (data: unknown, ack?: (r: object) => void) => {
    if (trapped(data)) { banIp(ip, 'form'); return; }
    if (!rankedEnabled) return ack?.({ error: 'Ranked režim nie je na tomto serveri zapnutý' });
    const op = fieldOf(data, 'op');
    const task = async () => {
      switch (op) {
        case 'register': {
          if (inRanked()) return ack?.({ error: 'Najprv opusť ranked stôl' });
          if (!registerIpLimit.take(ip)) return ack?.({ error: TOO_MANY });
          const r = await register(fieldOf(data, 'nickname'), fieldOf(data, 'password'), fieldOf(data, 'role'));
          account = r.profile; session = r.session;
          return ack?.({ ok: true, session: r.session, profile: pub(r.profile) });
        }
        case 'login': {
          if (inRanked()) return ack?.({ error: 'Najprv opusť ranked stôl' });
          if (!loginIpLimit.take(ip)) return ack?.({ error: TOO_MANY });
          const r = await login(fieldOf(data, 'nickname'), fieldOf(data, 'password'));
          account = r.profile; session = r.session;
          return ack?.({ ok: true, session: r.session, profile: pub(r.profile) });
        }
        case 'resume': {
          if (!resumeIpLimit.take(ip)) return ack?.({ error: TOO_MANY });
          const s = fieldOf(data, 'session');
          const p = await resume(s);
          if (!p) return ack?.({ ok: false, expired: true });
          if (inRanked() && me?.acct !== p.id) return ack?.({ error: 'Najprv opusť ranked stôl' });
          account = p; session = s as string;
          return ack?.({ ok: true, profile: pub(p) });
        }
        case 'me': {
          const p = session ? await resume(session) : null;
          if (!p) { account = null; session = null; return ack?.({ ok: false, expired: true }); }
          account = p;
          return ack?.({ ok: true, profile: pub(p) });
        }
        case 'logout': {
          if (inRanked()) return ack?.({ error: 'Najprv opusť ranked stôl' });
          const s = session;
          account = null; session = null;
          await logout(s);
          return ack?.({ ok: true });
        }
        case 'setRole': {
          if (!account) return ack?.({ error: 'Nie si prihlásený' });
          const p = await setRole(account.id, fieldOf(data, 'role'));
          account = p;
          if (me && room && me.acct === p.id) { me.badge = badgeOf(p); broadcast(room); }
          return ack?.({ ok: true, profile: pub(p) });
        }
        case 'leaderboard': {
          if (!eventLimit.take(`lb:${ip}`)) return ack?.({ error: TOO_MANY });
          const list = await db.leaderboard(20);
          return ack?.({ ok: true, list });
        }
        default: return ack?.({ error: 'Neplatný príkaz' });
      }
    };
    authP = task().catch(e => ack?.({ error: e instanceof AuthError ? e.message : e instanceof BusyError ? TOO_MANY : 'Chyba servera, skús znova' }));
  });

  on('create', async (data: unknown, ack?: (r: object) => void) => {
    if (trapped(data)) { banIp(ip, 'form'); return; }
    if (!createLimit.take(ip)) return ack?.({ error: TOO_MANY });
    const ranked = fieldOf(data, 'ranked') === true;
    if (ranked) {
      await authP;
      if (!rankedEnabled) return ack?.({ error: 'Ranked režim nie je na tomto serveri zapnutý' });
      if (!account) return ack?.({ error: 'Na ranked stôl sa musíš prihlásiť' });
    }
    if (rooms.size >= MAX_ROOMS) return ack?.({ error: 'Server je plný, skús neskôr' });
    if (room) return ack?.({ error: 'Už si v miestnosti' });
    if (pendingJoin) return ack?.({ error: 'Tvoja žiadosť o pripojenie ešte čaká na schválenie' });
    const r: Room = { code: newCode(), host: '', members: [], state: null, touched: Date.now(), botTimer: null, idle: null, resp: null, opts: { goldRush: false, shadows: false }, kicked: new Set(), joinReqs: [] };
    const m: Member = { id: randomBytes(4).toString('hex'), token, name: cleanName(fieldOf(data, 'name')), bot: false, socket: null, voice: false };
    if (ranked && account) { r.ranked = true; r.match = null; m.name = account.nickname; m.acct = account.id; m.badge = badgeOf(account); }
    r.host = m.id; r.members.push(m); rooms.set(r.code, r);
    attach(r, m);
    ack?.({ ok: true, code: r.code });
  });

  on('tables', (data: unknown, ack?: (r: object) => void) => {
    if (!tablesLimit.take(ip)) return ack?.({ error: TOO_MANY });
    const q = fieldOf(data, 'q');
    ack?.({ ok: true, tables: openTables(typeof q === 'string' ? q : '') });
  });

  on('join', async (data: unknown, ack?: (r: object) => void) => {
    if (trapped(data)) { banIp(ip, 'form'); return; }
    if (!joinLimit.take(ip)) return ack?.({ error: TOO_MANY });
    await authP;
    const r = rooms.get(cleanCode(fieldOf(data, 'code')));
    if (!r) return ack?.({ error: 'Miestnosť neexistuje' });
    if (room && room !== r) return ack?.({ error: 'Už si v miestnosti' });   // bez duchov v starej miestnosti
    const known = r.members.find(m => ownsToken(m, token));
    if (known) {
      if (known.socket !== socket) attach(r, known);
      return ack?.({ ok: true, code: r.code, ranked: !!r.ranked });
    }
    if (r.kicked.has(hashToken(token))) return ack?.({ error: 'Zakladateľ ťa vyhodil z miestnosti' });
    if (r.ranked) {
      if (!account) return ack?.({ error: 'Na ranked stôl sa musíš prihlásiť' });
      // Miesto patri uctu, nie prehliadacu: prihlaseny hrac sa vrati aj z ineho zariadenia alebo prehliadaca
      // (napr. odkaz otvoreny v aplikacii, ktora ma vlastny localStorage). Stare spojenie sa odpoji.
      // Aj po vlastnom odchode si hrac vezme spat bota, ktory hral za neho, a zapas sa mu nepocita ako opusteny.
      const running = !!r.state && !r.state.winner;
      const mine = r.members.find(m => m.acct === account!.id && (!m.bot || running));
      if (mine) {
        if (mine.bot) {
          mine.bot = false;
          if (r.match) r.match.left = r.match.left.filter(id => id !== mine.id);
          notify(r, { t: 'back', name: mine.name });
        }
        mine.token = token; mine.th = undefined;
        if (mine.socket !== socket) attach(r, mine);
        return ack?.({ ok: true, code: r.code, ranked: true });
      }
      if (r.state && !r.state.winner) return ack?.({ error: 'Do rozbehnutej ranked hry sa pripojiť nedá' });
      if (r.state?.winner) return ack?.({ error: 'Hra práve skončila, počkaj kým zakladateľ otvorí nové lobby' });
      if (r.members.some(m => m.acct === account!.id)) return ack?.({ error: 'Tento účet už pri stole sedí' });
      if (r.members.length >= 7) return ack?.({ error: 'Miestnosť je plná' });
      const m: Member = { id: randomBytes(4).toString('hex'), token, name: uniqueName(r, account.nickname), bot: false, socket: null, voice: false, acct: account.id, badge: badgeOf(account) };
      r.members.push(m);
      attach(r, m);
      return ack?.({ ok: true, code: r.code, ranked: true });
    }
    if (r.state) {
      if (r.state.winner) return ack?.({ error: 'Hra práve skončila, počkaj kým zakladateľ otvorí nové lobby' });
      // Rozbehnuta hra: pripojenie schvaluje zakladatel (potom ostatni), hrac nahradi bota s najviac zivotmi.
      if (pendingJoin) return ack?.({ error: 'Tvoja žiadosť o pripojenie ešte čaká na schválenie' });
      if (r.joinReqs.length >= MAX_JOIN_REQS) return ack?.({ error: 'Na stôl čaká priveľa žiadostí, skús neskôr' });
      if (!pickBot(r)) return ack?.({ error: 'V hre nie je bot, ktorého by si mohol nahradiť' });
      if (!approvers(r).length) return ack?.({ error: 'Nie je pripojený nikto, kto by ťa mohol schváliť' });
      const q: JoinReq = {
        id: randomBytes(4).toString('hex'), token, name: cleanName(fieldOf(data, 'name')), socket, tried: [], ask: null, timer: null,
        attach: m => { pendingJoin = null; attach(r, m); },
        release: () => { if (pendingJoin?.q === q) pendingJoin = null; },
      };
      r.joinReqs.push(q);
      pendingJoin = { r, q };
      ack?.({ ok: true, pending: true, code: r.code });
      askNext(r, q);
      return;
    }
    if (r.members.length >= 7) return ack?.({ error: 'Miestnosť je plná' });
    const m: Member = { id: randomBytes(4).toString('hex'), token, name: uniqueName(r, cleanName(fieldOf(data, 'name'))), bot: false, socket: null, voice: false };
    r.members.push(m);
    attach(r, m);
    ack?.({ ok: true, code: r.code });
  });

  const hostOnly = (ack?: (r: object) => void) => {
    if (!room || !me) { ack?.({ error: 'Nie si v miestnosti' }); return false; }
    if (room.host !== me.id) { ack?.({ error: 'Toto môže len zakladateľ' }); return false; }
    return true;
  };

  on('addBot', (ack?: (r: object) => void) => {
    if (!hostOnly(ack) || !room || room.state) return;
    if (room.ranked) return ack?.({ error: 'V ranked hre nie sú boti' });
    if (room.members.length >= 7) return ack?.({ error: 'Miestnosť je plná' });
    const n = room.members.filter(m => m.bot).length + 1;
    room.members.push({ id: randomBytes(4).toString('hex'), token: '', name: `Bot ${n}`, bot: true, socket: null, voice: false });
    broadcast(room);
  });

  on('removeBot', (ack?: (r: object) => void) => {
    if (!hostOnly(ack) || !room || room.state) return;
    const i = room.members.map(m => m.bot).lastIndexOf(true);
    if (i >= 0) room.members.splice(i, 1);
    broadcast(room);
  });

  /** Zakladatel vyhodi hraca (alebo bota). Pocas hry ho nahradi bot; vyhodeny sa uz nepripoji. */
  on('kick', (data: unknown, ack?: (r: object) => void) => {
    if (!hostOnly(ack) || !room || !me) return;
    const id = fieldOf(data, 'id');
    const kill = fieldOf(data, 'mode') === 'kill';
    if (id === me.id) return ack?.({ error: 'Sám seba vyhodiť nemôžeš' });
    const target = room.members.find(m => m.id === id);
    if (!target) return ack?.({ error: 'Hráč už nie je v miestnosti' });
    const r = room;
    const s = target.socket;
    if (target.bot) {
      // Bota zakladatel odoberie len pred hrou (pocas hry je na jeho mieste v partii).
      if (r.state && !r.state.winner) return ack?.({ error: 'Bota počas hry vyhodiť nejde' });
      r.members = r.members.filter(m => m !== target);
      broadcast(r);
      return ack?.({ ok: true });
    }
    const running = !!r.state && !r.state.winner;
    if (running && r.ranked) return ack?.({ error: 'V rozohratej ranked hre sa hráči vyhadzovať nedajú' });
    if (kill && running) {
      // Vyradenie z hry: najprv overit pravidla (Serifa nemozno), az potom hraca odobrat.
      try { r.state = eliminate(r.state!, target.id); }
      catch (e) { return ack?.({ error: e instanceof RuleError ? e.message : 'Chyba servera' }); }
    }
    { const h = tokenHash(target); if (h) r.kicked.add(h); }
    depart(r, target, 'kicked', kill && running);
    if (s) { s.emit('kicked', { how: kill && running ? 'kill' : running ? 'bot' : 'lobby' }); setTimeout(() => s.disconnect(), 400); }
    ack?.({ ok: true });
  });

  /** Schvalenie alebo zamietnutie pripojenia noveho hraca do rozbehnutej hry (len ten, komu prave prisla otazka). */
  on('joinAnswer', (data: unknown, ack?: (r: object) => void) => {
    if (!room || !me || me.bot) return ack?.({ error: 'Nie si v miestnosti' });
    const q = room.joinReqs.find(x => x.id === fieldOf(data, 'id'));
    if (!q || q.ask !== me.id) return ack?.({ error: 'Žiadosť už vypršala alebo ju rieši iný hráč' });
    const ok = fieldOf(data, 'ok') === true;
    ack?.({ ok: true });
    finishJoin(room, q, ok ? undefined : `Hráč ${me.name} zamietol tvoje pripojenie`);
  });

  /** Novy hrac si rozmyslel pripojenie. */
  on('joinCancel', (ack?: (r: object) => void) => { cancelJoin(); ack?.({ ok: true }); });

  /** Hrac odide sam. V rozohratej hre ho nahradi bot, zakladatel sa prenesie na dalsieho cloveka. */
  on('leave', (data: unknown, ack?: (r: object) => void) => {
    const code = cleanCode(fieldOf(data, 'code'));
    if (room && me && (!code || room.code === code)) {
      const r = room, m = me;
      room = null; me = null;
      depart(r, m, 'left');
    } else if (code) {
      // Potvrdený odchod z pozadia dorazil po obnovení spojenia.
      const r = rooms.get(code);
      const member = r?.members.find(m => !m.socket && ownsToken(m, token));
      if (r && member) depart(r, member, 'left');
    }
    ack?.({ ok: true });
  });

  /** Pripojenie do hlasoveho kanala (on) alebo odchod z neho. Odpoved: ICE servery a kto uz v hlase je. */
  let voiceRequest = 0;
  on('voice', async (data: unknown, ack?: (r: object) => void) => {
    if (!room || !me || me.bot) return ack?.({ error: 'Nie si v miestnosti' });
    const r = room, m = me;
    const on = fieldOf(data, 'on') === true;
    const request = ++voiceRequest;
    // TURN udaje (na ne sa uctuje prenos) dostane len ten, kto ma s kym hovorit: v miestnosti su aspon 2 pripojeni ludia.
    // Sam v miestnosti by si ich mohol vypytat len na zneuzitie relay. Ked pride druhy clovek, prvym sa udaje doplnia udalostou `ice`.
    const humans = () => r.members.filter(x => !x.bot && x.socket).length;
    // Rezim Stream (VOICE_PROVIDER=stream): zvuk ide cez ich servery, vlastne TURN udaje netreba. Hrac dostane kratkodoby token na hovor miestnosti.
    const stream = on ? streamAuth(m.id, r.code) : null;
    const withTurn = on && !stream && humans() >= 2 && turnLimit.take(ip);
    const ice = on && !stream ? await iceServers(withTurn).catch(() => []) : [];
    if (request !== voiceRequest || m.socket !== socket || room !== r || !r.members.includes(m) || m.bot) return ack?.({ error: 'Hlasové pripojenie sa zmenilo' });
    m.voice = on;
    m.turn = withTurn;
    if (on && !stream && humans() >= 2) {
      const full = r.members.filter(x => x !== m && x.voice && x.socket && !x.turn);
      if (full.length) {
        const list = await iceServers(true).catch(() => []);
        for (const x of full) { if (!x.voice || !x.socket) continue; x.turn = true; x.socket.emit('ice', { ice: list }); }
      }
    }
    broadcast(r);
    ack?.(on
      ? { ok: true, ice, peers: r.members.filter(x => x !== m && x.voice && x.socket).map(x => x.id), ...(stream ? { provider: 'stream', stream } : {}) }
      : { ok: true });
  });

  /** Signalizacia WebRTC: server len odovzda ponuku/odpoved konkretnemu spoluhracovi z tej istej miestnosti. Zvuk cez server nejde. */
  on('rtc', (data: unknown) => {
    if (!room || !me || !me.voice) return;
    const to = fieldOf(data, 'to'), t = fieldOf(data, 't'), sdp = fieldOf(data, 'sdp');
    if (typeof to !== 'string' || (t !== 'offer' && t !== 'answer') || typeof sdp !== 'string' || sdp.length < 20 || Buffer.byteLength(sdp) > 32 * 1024) return;
    if (!/^v=0\r?\n/.test(sdp)) return;
    const target = room.members.find(m => m.id === to);
    if (!target || target === me || !target.voice || !target.socket) return;
    target.socket.emit('rtc', { from: me.id, t, sdp });
  });

  /** Textovy chat miestnosti. Server spravy neuklada, len ich rozposle clenom miestnosti. */
  on('chat', (data: unknown, ack?: (r: object) => void) => {
    if (!room || !me || me.bot || !room.members.includes(me)) return ack?.({ error: 'Nie si v miestnosti' });
    const text = cleanChat(fieldOf(data, 'text'));
    if (!text) return ack?.({ error: 'Prázdna správa' });
    const msg = { id: randomBytes(6).toString('hex'), from: me.id, name: me.name, text, at: Date.now() };
    for (const m of room.members) m.socket?.emit('chat', msg);
    ack?.({ ok: true });
  });

  /** Zivy prenos poradia kariet, ktore si obet Panicky/Cat Balou prehadzuje. Utocnik vidi len pozicie, nie karty. */
  let lastLive = 0;
  on('shuffleLive', (data: unknown) => {
    const pd = room?.state?.pending;
    if (!room || !me || me.bot || pd?.kind !== 'arrange' || pd.player !== me.id) return;
    const now = Date.now();
    if (now - lastLive < 40) return;
    lastLive = now;
    const perm = fieldOf(data, 'perm');
    const n = room.state!.players.find(p => p.id === me!.id)?.hand.length ?? 0;
    if (!Array.isArray(perm) || perm.length !== n || n > 12 || !perm.every(x => Number.isInteger(x) && x >= 0 && x < n) || new Set(perm).size !== n) return;
    const att = room.members.find(m => m.id === pd.src);
    att?.socket?.emit('shuffleLive', { version: room.state!.version, perm });
  });

  on('start', (ack?: (r: object) => void) => {
    if (!hostOnly(ack) || !room) return;
    if (room.state && !room.state.winner) return ack?.({ error: 'Hra už beží' });
    if (room.ranked) {
      // Boti po minulej hre (nahradili odidenych) do noveho ranked zapasu nepatria.
      if (room.state) room.members = room.members.filter(m => !m.bot);
      if (room.members.some(m => m.bot || !m.acct)) return ack?.({ error: 'V ranked hre môžu byť len prihlásení hráči' });
      if (room.match?.status === 'sending') return ack?.({ error: 'Ukladá sa výsledok minulej hry, skús o chvíľu' });
    }
    if (room.members.length < MIN_PLAYERS) return ack?.({ error: `Treba aspoň ${MIN_PLAYERS} hráčov` });
    try {
      room.state = createGame(room.members.map(m => ({ id: m.id, name: m.name })), randomInt(2 ** 31), room.opts);
    } catch (e) { return ack?.({ error: e instanceof RuleError ? e.message : 'Chyba servera' }); }
    if (room.ranked) room.match = newMatch(room.members);
    broadcast(room);
    ack?.({ ok: true });
  });

  on('options', (data: unknown, ack?: (r: object) => void) => {
    if (!hostOnly(ack) || !room) return;
    if (room.state && !room.state.winner) return ack?.({ error: 'Hra už beží' });
    const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    room.opts = { goldRush: d.goldRush === true, shadows: d.shadows === true };
    broadcast(room);
    ack?.({ ok: true });
  });

  on('toLobby', (ack?: (r: object) => void) => {
    if (!hostOnly(ack) || !room) return;
    if (room.state && !room.state.winner) return ack?.({ error: 'Hra ešte beží' });
    room.state = null;
    if (room.ranked) {
      room.members = room.members.filter(m => !m.bot);
      if (room.match?.status !== 'sending') room.match = null;
    }
    broadcast(room);
  });

  // Prikazy se zpracuji synchronne jeden po druhem. Stara verze stavu = odmitnuti.
  on('cmd', (data: { version?: number; cmd?: Command }, ack?: (r: object) => void) => {
    if (!room?.state || !me || me.bot || !data?.cmd) return ack?.({ error: 'Hra nebeží' });
    const cmd = parseCmd(data.cmd);
    if (!cmd) return ack?.({ error: 'Neplatný príkaz' });
    // Vyber rol a postav je subezny: obsadenu kartu odmietne engine, nie verzia stavu.
    if (data.version !== room.state.version && !SETUP_COMMANDS.includes(cmd.type as string)) return ack?.({ error: 'Stav sa medzitým zmenil, skús znova' });
    // Animacia tahania este bezi: hra pokracuje az po nej (male oneskorenie siete sa toleruje).
    if (!SETUP_COMMANDS.includes(cmd.type as string) && holdLeft(room) > 400) return ack?.({ error: 'Počkaj, kým dobehne animácia' });
    try {
      room.state = applyCommand(room.state, me.id, cmd as unknown as Command);
    } catch (e) {
      if (e instanceof RuleError) return ack?.({ error: e.message });
      console.error('cmd chyba:', (e as Error).message);
      return ack?.({ error: 'Chyba servera' });
    }
    ack?.({ ok: true });
    broadcast(room);
  });

  socket.on('disconnect', () => {
    cancelJoin();
    if (!room || !me || me.socket !== socket) return;
    const r = room, m = me;
    m.socket = null;
    m.voice = false;
    if (!r.state?.winner) {
      reserveSeat(r, m, r.state ? RECONNECT_MS : LOBBY_GRACE_MS);
      broadcast(r);
    } else {
      // Koniec hry: clen ostava, len zakladatel sa prenesie, aby mal kto spustit dalsiu hru.
      if (r.host === m.id) {
        const next = r.members.find(x => !x.bot && x.socket);
        if (next) { r.host = next.id; notify(r, { t: 'host', name: next.name, id: next.id }); }
      }
      broadcast(r);
    }
  });
});

function transferAbsentHost(room: Room): boolean {
  const host = room.members.find(m => m.id === room.host);
  if (!host || host.socket || host.grace) return false;
  const next = room.members.find(m => !m.bot && m.socket);
  if (!next) return false;
  room.host = next.id;
  notify(room, { t: 'host', name: next.name, id: next.id });
  return true;
}

function reserveSeat(room: Room, member: Member, delay: number) {
  member.grace = setTimeout(() => {
    member.grace = null;
    if (member.socket || !room.members.includes(member)) return;
    // Zachovaj miesto. Aj bez pôvodného zakladateľa môžu ostatní spustiť hru.
    if (transferAbsentHost(room)) broadcast(room);
    else scheduleBots(room);
  }, delay);
}

/** Vrati miestnosti zo snimku (po restarte alebo prebudeni). Hraci sa pripoja sami podla ulozeneho kodu a tokenu. */
function restoreRooms(snap: Snapshot | null): number {
  let n = 0;
  for (const sr of snap?.rooms ?? []) {
    try {
      if (rooms.has(sr.code) || !sr.members.some(m => !m.bot)) continue;
      const st = sr.state as State | null;
      if (st && (!Array.isArray(st.players) || !Array.isArray(st.deck))) continue;
      if (Date.now() - sr.touched > ROOM_IDLE_MS) continue;
      const r: Room = {
        code: sr.code, host: sr.host, state: st, touched: sr.touched, botTimer: null, idle: null, resp: null,
        opts: { goldRush: !!sr.opts?.goldRush, shadows: !!sr.opts?.shadows },
        kicked: new Set((sr.kicked ?? []).map(k => (/^[0-9a-f]{64}$/.test(k) ? k : hashToken(k)))), joinReqs: [],
        members: sr.members.map(m => ({
          id: m.id, token: '', th: m.th ?? (m.token ? hashToken(m.token) : undefined), name: m.name, bot: m.bot, socket: null, voice: false,
          ...(typeof m.acct === 'string' ? { acct: m.acct, badge: m.badge } : {}),
        })),
        ...(sr.ranked ? { ranked: true, match: sr.match ?? null } : {}),
      };
      // Zapis vysledku prerusil restart: zopakuje sa (DB ho podla id zapasu zapise len raz).
      if (r.match?.status === 'sending') r.match.status = 'playing';
      if (!r.members.some(m => m.id === r.host && !m.bot)) r.host = r.members.find(m => !m.bot)!.id;
      rooms.set(r.code, r);
      for (const m of r.members) {
        if (m.bot) continue;
        reserveSeat(r, m, RESTORE_GRACE_MS);
      }
      broadcast(r);
      n++;
    } catch (e) { console.error('Obnova miestnosti zlyhala:', (e as Error).message); }
  }
  return n;
}

if (stores.length) {
  const restored = restoreRooms(await loadLatest(stores));
  console.log(`Trvale ulozenie: ${stores.map(x => x.name).join(' + ')}; obnovenych miestnosti: ${restored}`);
}

let closing = false;
const shutdown = async (sig: string) => {
  if (closing) return;
  closing = true;
  console.log(`${sig}: ukladam stav miestnosti`);
  try { await Promise.race([saver.flush(), new Promise(r => setTimeout(r, 4000))]); } catch { /* nic */ }
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

http.listen(PORT, () => {
  console.log(`BANG! server: http://localhost:${PORT}`);
  console.log(rankedStatus());
  console.log(`Obrazky karet: ${CARDS_DIR} ${existsSync(CARDS_DIR) ? '' : '(slozka nenalezena, pouzije se vlastni vzhled karet)'}`);
});
