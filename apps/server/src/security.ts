import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

/**
 * Bezpecnostna vrstva servera: hlavicky (CSP), cesty k suborom, limity poziadaviek,
 * blokovanie AI crawlerov, honeypot a validacia vstupov od klienta.
 */

// ---------- hlavicky ----------

const HTTPS_FORCED = process.env.HTTPS === '1';

/** Rezim Stream (VOICE_PROVIDER=stream): povolia sa len ich domeny pre API, WebSocket a SFU. */
const STREAM_ON = process.env.VOICE_PROVIDER === 'stream' && !!process.env.STREAM_API_KEY && !!process.env.STREAM_API_SECRET;
const STREAM_CONNECT = STREAM_ON ? ' https://*.stream-io-api.com wss://*.stream-io-api.com https://*.stream-io-video.com wss://*.stream-io-video.com' : '';

/** Striktna CSP. Web nema inline skripty; inline style="" atributy (React) su povolene len ako atribut. */
function csp(host: string, tls: boolean): string {
  // WebSocket len na vlastny host (Host hlavicka sa overi, aby sa do CSP nedostal cudzi retazec).
  const ws = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? ` ws://${host} wss://${host}` : '';
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "style-src-attr 'unsafe-inline'",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src 'self'${ws}${STREAM_CONNECT}`,
    // Stream SDK pouziva pomocny Worker z blob adresy (casovace) a media prvky pre zvuk.
    ...(STREAM_ON ? ["worker-src 'self' blob:", "media-src 'self' blob: data:"] : []),
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    ...(tls ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

const isTls = (req: IncomingMessage) =>
  HTTPS_FORCED || !!(req.socket as { encrypted?: boolean }).encrypted || (TRUST_HOPS > 0 && String(req.headers['x-forwarded-proto'] ?? '').split(',').pop()?.trim() === 'https');

export function securityHeaders(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Content-Security-Policy', csp(String(req.headers.host ?? ''), isTls(req)));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Origin-Agent-Cluster', '?1');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('X-Robots-Tag', 'noai, noimageai');
  if (isTls(req)) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
}

// ---------- cesty k statickym suborom ----------

/** Dekoduje URL cestu. Zla sekvencia (%E0%A4%A) vrati null namiesto vyhodenia vynimky. */
export function safePath(rawUrl: string | undefined): string | null {
  try {
    const p = decodeURIComponent((rawUrl ?? '/').split('?')[0].split('#')[0]);
    if (p.includes('\0') || p.includes('\\') || !p.startsWith('/')) return null;
    return p;
  } catch { return null; }
}

/**
 * Premeni URL na cestu vo vnutri `root`. Vrati null pri pokuse o vystup z priecinka (../),
 * pri skrytych suboroch (.env, .git) alebo mapach zdrojov.
 */
export function resolveInside(root: string, urlPath: string): string | null {
  const parts = urlPath.split('/').filter(Boolean);
  if (parts.some(p => p === '..' || p === '.' || p.startsWith('.'))) return null;
  if (/\.map$/i.test(urlPath)) return null;
  const file = path.resolve(root, ...parts);
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return file;
}

// ---------- limity ----------

export class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  constructor(private max: number, private windowMs: number) {
    setInterval(() => { const t = Date.now(); for (const [k, v] of this.hits) if (v.reset < t) this.hits.delete(k); }, windowMs).unref();
  }
  /** true = povolene, false = limit prekroceny. */
  take(key: string): boolean {
    const t = Date.now();
    const h = this.hits.get(key);
    if (!h || h.reset < t) { this.hits.set(key, { n: 1, reset: t + this.windowMs }); return true; }
    return ++h.n <= this.max;
  }
}

/** Pocet doveryhodnych proxy pred serverom (0 = ziadne, X-Forwarded-For sa ignoruje). TRUST_PROXY=1 znamena 1. */
const TRUST_HOPS = Number(process.env.TRUST_PROXY_HOPS ?? (process.env.TRUST_PROXY === '1' ? 1 : 0));

/** IPv6 sa zhlukuje na /64 (jeden klient dostava cely /64), IPv4-mapped sa premeni na IPv4. */
export function normalizeIp(raw: string): string {
  let ip = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (ip.startsWith('::ffff:') && ip.includes('.')) return ip.slice(7);
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map(x => x.padStart(4, '0')).join(':') + '::/64';
}

/**
 * IP klienta. X-Forwarded-For sa cita zprava (zaznam pridany nasim proxy), nie zlava: lavy zaznam si
 * moze klient lubovolne podvrhnut. Bez doveryhodneho proxy (TRUST_PROXY_HOPS=0) sa pouzije priame spojenie.
 */
export function clientIp(req: IncomingMessage): string {
  let ip = req.socket.remoteAddress ?? 'unknown';
  if (TRUST_HOPS > 0) {
    const xs = String(req.headers['x-forwarded-for'] ?? '').split(',').map(x => x.trim()).filter(Boolean);
    const hop = xs[xs.length - TRUST_HOPS];
    if (hop && hop.length < 64) ip = hop;
  }
  return normalizeIp(ip);
}

// ---------- boti a AI crawlery ----------

/** AI crawlery: robots.txt im zakazuje cely web a server ich odmieta. */
const AI_BOTS = [
  'GPTBot', 'ChatGPT-User', 'ChatGPT-Agent', 'OAI-SearchBot', 'ClaudeBot', 'Claude-Web', 'Claude-User', 'Claude-SearchBot', 'anthropic-ai',
  'CCBot', 'Bytespider', 'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'GoogleOther', 'Amazonbot', 'Applebot-Extended',
  'cohere-ai', 'cohere-training-data-crawler', 'Diffbot', 'FacebookBot', 'meta-externalagent', 'Meta-ExternalFetcher', 'ImagesiftBot',
  'Omgilibot', 'Timpibot', 'YouBot', 'Ai2Bot', 'MistralAI-User', 'DuckAssistBot', 'Kangaroo Bot', 'Webzio-Extended', 'PanguBot',
  'img2dataset', 'Firecrawl', 'Crawl4AI', 'ia_archiver', 'archive.org_bot',
];
/** Ostatne automaty: SEO crawlery, HTTP kniznice, headless prehliadace a skenery zranitelnosti. */
const OTHER_BOTS = [
  'PetalBot', 'AhrefsBot', 'SemrushBot', 'MJ12bot', 'DotBot', 'BLEXBot', 'DataForSeoBot', 'Scrapy', 'HTTrack', 'Nutch',
  'python-requests', 'python-urllib', 'aiohttp', 'httpx', 'Python/', 'curl/', 'wget/', 'Go-http-client', 'node-fetch', 'undici',
  'node-XMLHttpRequest', 'axios/', 'got (', 'okhttp', 'Java/', 'Apache-HttpClient', 'libwww-perl', 'Ruby', 'PostmanRuntime', 'insomnia',
  'Deno/', 'Bun/', 'HeadlessChrome', 'PhantomJS', 'Puppeteer', 'Playwright', 'Selenium', 'webdriver',
  'zgrab', 'masscan', 'Nmap', 'Nikto', 'sqlmap', 'Nuclei', 'WPScan', 'gobuster', 'dirbuster', 'ffuf', 'feroxbuster',
];
const AI_RE = new RegExp([...AI_BOTS, ...OTHER_BOTS].map(a => a.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|'), 'i');

export const isBotAgent = (ua: string | undefined) => !ua || ua.length < 8 || AI_RE.test(ua);

/**
 * Prisnejsi test pre Socket.IO: vsetky bezne prehliadace (Chrome, Safari, Firefox, Edge, Samsung, WebView) zacinaju
 * "Mozilla/5.0 (". Pre HTTP sa to nevyzaduje, aby nahlady odkazov (WhatsApp, Telegram, Discord) dostali stranku.
 */
export const isBrowserAgent = (ua: string | undefined) => !isBotAgent(ua) && /^Mozilla\/5\.0 \(/.test(ua!) && !/compatible;|bot\/|crawler|spider|preview|fetcher/i.test(ua!);

/** robots.txt: AI crawlery maju zakaz celeho webu, ostatnym sa zakazuje honeypot a obrazky. */
export function robotsTxt(): string {
  return [...AI_BOTS.map(a => `User-agent: ${a}\nDisallow: /\n`), `User-agent: *\nDisallow: ${TRAP_PREFIX}\nDisallow: /cards/\nDisallow: /ranks/\nDisallow: /socket.io/\n`].join('\n');
}

// ---------- honeypot ----------

export const TRAP_PREFIX = '/trap/';

/**
 * Cesty, ktore clovek v tejto hre nikdy neotvori: skryty odkaz z index.html (/trap/) a typicke sondy skenerov
 * a scraperov (WordPress, PHP, .env, .git, admin rozhrania). Web pouziva hash routing a nema ziadne PHP.
 */
const PROBE_RE = /^\/(?:\.env|\.git|\.svn|\.hg|\.aws|\.ssh|\.DS_Store|\.htaccess|\.htpasswd|wp-|wordpress|phpmyadmin|pma\b|xmlrpc|cgi-bin|server-status|actuator|vendor\/phpunit|boaform|HNAP1|owa\/|autodiscover|backup|dump|db\.sql|config\.(?:php|json|yml|yaml)|admin(?:\.php|istrator)?(?:\/|$))|\.(?:php\d?|asp|aspx|jsp|cgi|env|sql|bak|old|swp)$/i;

export const isTrapPath = (url: string) => url.startsWith(TRAP_PREFIX) || PROBE_RE.test(url);

/**
 * Smie navsteva pasce viest k zakazu? Nie, ak poziadavku spustila cudzia stranka (<img src="/trap/...">,
 * odkaz na inom webe): inak by si utocnik mohol nechat zakazat IP lubovolneho navstevnika. Prehliadace to oznacia
 * hlavickou Sec-Fetch-Site, scrapery ju spravidla neposielaju vobec.
 */
export const trapMayBan = (req: IncomingMessage) => req.headers['sec-fetch-site'] !== 'cross-site';

/** IP, ktora spadla do pasce, dostane zakaz: prvy raz na hodinu, opakovane na den. */
const banned = new Map<string, number>();
const strikes = new Map<string, { n: number; reset: number }>();
setInterval(() => {
  const t = Date.now();
  for (const [k, v] of banned) if (v < t) banned.delete(k);
  for (const [k, v] of strikes) if (v.reset < t) strikes.delete(k);
}, 60_000).unref();
const BAN_MS = 3_600_000, REPEAT_BAN_MS = 24 * 3_600_000, MAX_BANNED = 50_000;

export function ban(ip: string, ms?: number): number {
  const t = Date.now();
  const s = strikes.get(ip);
  const n = s && s.reset > t ? s.n + 1 : 1;
  strikes.set(ip, { n, reset: t + 7 * 24 * 3_600_000 });
  const len = ms ?? (n > 1 ? REPEAT_BAN_MS : BAN_MS);
  // Ochrana pamate pri zaplave z mnohych adries: najstarsi zaznam ustupi.
  if (banned.size >= MAX_BANNED && !banned.has(ip)) banned.delete(banned.keys().next().value as string);
  banned.set(ip, Math.max(banned.get(ip) ?? 0, t + len));
  return len;
}
export function isBanned(ip: string): boolean {
  const until = banned.get(ip);
  if (!until) return false;
  if (until < Date.now()) { banned.delete(ip); return false; }
  return true;
}

/** Odpoved pasce: vyzera ako obycajna prazdna stranka, scraper nepozna, ze bol odhaleny. */
export const TRAP_PAGE = '<!doctype html><html lang="sk"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Archív</title></head><body><p>Archív je prázdny.</p></body></html>';

// ---------- handshake Socket.IO ----------

/**
 * Pripojenie k Socket.IO musi prist z prehliadaca: znamy User-Agent prehliadaca, pri WebSockete hlavicka Origin
 * (prehliadac ju posiela vzdy, Node klienti nie) a ziadna cross-site poziadavka. Origin sa porovnava zvlast v index.ts.
 * Vrati dovod odmietnutia alebo null.
 */
export function socketRejectReason(req: IncomingMessage): string | null {
  if (!isBrowserAgent(req.headers['user-agent'])) return 'agent';
  if (req.headers['sec-fetch-site'] === 'cross-site') return 'cross-site';
  if (String(req.headers.upgrade ?? '').toLowerCase() === 'websocket' && !req.headers.origin) return 'origin';
  return null;
}

// ---------- validacia vstupov od klienta ----------

/** Meno hraca: bez ovladacich znakov, bidi/zero-width trikov a nadmernych medzier, max 16 znakov. */
export function cleanName(n: unknown): string {
  const s = typeof n === 'string' ? n : '';
  const t = s.normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ').trim();
  return Array.from(t).slice(0, 16).join('') || 'Hráč';
}

/** Kod miestnosti: 6 pismen (novy), starsie 4-pismenove kody z obnovenych miestnosti ostavaju platne. */
export const CODE_LEN = 6;
export const cleanCode = (c: unknown): string => (typeof c === 'string' ? c : '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, CODE_LEN);

/** SHA-256 tajneho tokenu hraca. Na disk a do Upstash sa uklada len hash, nie samotny token. */
export const hashToken = (t: string): string => createHash('sha256').update(t).digest('hex');

/**
 * Kratkodobe TURN udaje podla coturn "REST API" (use-auth-secret): meno = cas expiracie:oznacenie,
 * heslo = base64(HMAC-SHA1(secret, meno)). Po vyprsani su udaje k nicomu, takze unik z jednej hry neumozni trvale zneuzivanie relay.
 */
export function restTurnCredentials(secret: string, now = Date.now(), ttlS = 3600, label = 'bang'): { username: string; credential: string } {
  const username = `${Math.floor(now / 1000) + ttlS}:${label}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

const CMD_TYPES = new Set(['play', 'endTurn', 'discard', 'respond', 'pass', 'sid', 'choose', 'kit', 'storePick', 'pickRole', 'pickChar', 'chooseChar', 'arrange', 'steal', 'buy', 'equipUse', 'scrap', 'ability']);
const isInt = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 1000;
const isIds = (x: unknown) => Array.isArray(x) && x.length <= 12 && x.every(isInt);
const isStr = (x: unknown) => typeof x === 'string' && x.length <= 32;

/** Prisna kontrola tvaru prikazu skor, nez sa dostane do enginu. Neznama pole sa zahodia. */
export function parseCmd(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.type !== 'string' || !CMD_TYPES.has(c.type)) return null;
  const out: Record<string, unknown> = { type: c.type };
  const num = (k: string, optional = false) => { if (c[k] === undefined && optional) return true; if (!isInt(c[k])) return false; out[k] = c[k]; return true; };
  const ids = (k: string) => { if (!isIds(c[k])) return false; out[k] = c[k]; return true; };
  const str = (k: string, optional = false) => { if (c[k] === undefined && optional) return true; if (!isStr(c[k])) return false; out[k] = c[k]; return true; };
  switch (c.type) {
    case 'play':
      if (!num('cardId') || !str('target', true)) return null;
      if (c.pick !== undefined) { if (c.pick === 'hand' || isInt(c.pick)) out.pick = c.pick; else return null; }
      if (c.gold !== undefined) { if (typeof c.gold !== 'boolean') return null; out.gold = c.gold; }
      return out;
    case 'buy': case 'equipUse':
      if ((c.type === 'buy' && !num('equipId')) || !str('target', true) || !str('as', true)) return null;
      if (c.pick !== undefined) { if (c.pick === 'hand' || isInt(c.pick)) out.pick = c.pick; else return null; }
      return out;
    case 'scrap': return num('equipId') && str('target') ? out : null;
    case 'ability': return str('name') && str('target', true) ? out : null;
    case 'endTurn': case 'pass': return out;
    case 'discard': case 'sid': case 'kit': return ids('cardIds') ? out : null;
    case 'respond': case 'storePick': return num('cardId') ? out : null;
    case 'choose': return str('option') ? out : null;
    case 'pickRole': case 'pickChar': return num('slot') ? out : null;
    case 'chooseChar': return str('ch') ? out : null;
    case 'steal': return num('index') ? out : null;
    case 'arrange':
      if (c.order !== undefined) { if (!ids('order')) return null; }
      if (c.shuffle !== undefined) { if (typeof c.shuffle !== 'boolean') return null; out.shuffle = c.shuffle; }
      return out;
  }
  return null;
}

// ---------- podpisany token relacie (anti-scraping) ----------

const SECRET = process.env.COOKIE_SECRET ? Buffer.from(process.env.COOKIE_SECRET) : randomBytes(32);
const TOKEN_TTL_MS = 6 * 3_600_000;
export const TOKEN_COOKIE = 'bs';

const sign = (data: string) => createHmac('sha256', SECRET).update(data).digest('base64url');
const uaTag = (ua: string) => createHmac('sha256', SECRET).update(ua).digest('base64url').slice(0, 8);

/** Token = nonce.expiracia.hash(User-Agent).podpis. Vyda sa pri nacitani HTML, vyzaduje sa pre obrazky. */
export function mintToken(ua: string): string {
  const body = `${randomBytes(9).toString('base64url')}.${Date.now() + TOKEN_TTL_MS}.${uaTag(ua)}`;
  return `${body}.${sign(body)}`;
}

/** Vrati id tokenu (nonce), ak je podpis platny, neexpiroval a patri k rovnakemu User-Agentu. */
export function verifyToken(token: string | undefined, ua: string): string | null {
  if (!token || token.length > 120) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [nonce, exp, tag, sig] = parts;
  const want = Buffer.from(sign(`${nonce}.${exp}.${tag}`));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (Number(exp) < Date.now() || tag !== uaTag(ua)) return null;
  return nonce;
}

export function cookieOf(req: IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function setTokenCookie(req: IncomingMessage, res: ServerResponse, ua: string) {
  const secure = isTls(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${TOKEN_COOKIE}=${mintToken(ua)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${TOKEN_TTL_MS / 1000}${secure}`);
}

/** Text spravy: bez riadiacich a obojsmernych znakov, max 300 znakov, zlozene medzery. */
export function cleanChat(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}
