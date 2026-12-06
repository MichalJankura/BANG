// Animacie tahania na vazenie, barel a dynamit: pre kazdy druh a vysledok na telefone, tablete aj desktope.
// Udalosti sa vkladaju do stavu klienta (React fiber), server sa nemeni. Overuje sa viditelnost, rozmery, pretok cez okraje, zatvorenie a ze sa nic neprehra dvakrat.
// Server: TRUST_PROXY_HOPS=1 BOT_DELAY=250 IDLE_MS=0 PORT=3101 node apps/server/dist/index.mjs ; potom node tools/drawcheck-e2e.mjs
// Snimky: SHOTS=/cesta/priecinok node tools/drawcheck-e2e.mjs
import { chromium } from 'playwright';

const URL_ = process.env.URL ?? 'http://localhost:3101';
const SHOTS = process.env.SHOTS;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_DESK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const ALL_SIZES = [
  { name: 'phone 390x844', w: 390, h: 844, mobile: true },
  { name: 'phone-small 320x568', w: 320, h: 568, mobile: true },
  { name: 'phone-landscape 844x390', w: 844, h: 390, mobile: true },
  { name: 'tablet 820x1180', w: 820, h: 1180, mobile: true },
  { name: 'desktop 1280x800', w: 1280, h: 800, mobile: false },
];
const SIZES = process.env.ONLY ? ALL_SIZES.filter(z => z.name.startsWith(process.env.ONLY)) : ALL_SIZES;
const b = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM, args: ['--no-sandbox'] } : {}) });
let fails = 0;
const ok = (c, msg) => { if (!c) fails++; console.log((c ? '  ok   ' : '  FAIL ') + msg); };

const card = (id, type, suit, rank) => ({ id, type, suit, rank });
const CASES = [
  { id: 'jail-ok', kind: 'jail', ok: true, subject: card(901, 'prigione', 'spades', 4), cards: [card(910, 'birra', 'hearts', 12)] },
  { id: 'jail-fail', kind: 'jail', ok: false, subject: card(902, 'prigione', 'spades', 4), cards: [card(911, 'bang', 'clubs', 5)] },
  { id: 'barrel-ok', kind: 'barrel', ok: true, then: 'dodged', subject: card(903, 'barile', 'spades', 12), cards: [card(912, 'mancato', 'hearts', 9)] },
  { id: 'barrel-fail', kind: 'barrel', ok: false, then: 'ask', subject: card(904, 'barile', 'spades', 12), cards: [card(913, 'bang', 'spades', 8)] },
  { id: 'dyn-ok', kind: 'dynamite', ok: true, subject: card(905, 'dinamite', 'hearts', 2), cards: [card(914, 'mancato', 'diamonds', 13)], toIdx: 1 },
  { id: 'dyn-fail', kind: 'dynamite', ok: false, dmg: 3, subject: card(906, 'dinamite', 'hearts', 2), cards: [card(915, 'bang', 'spades', 6)] },
  { id: 'jail-two-ok', kind: 'jail', ok: true, pick: 1, subject: card(907, 'prigione', 'spades', 4), cards: [card(916, 'bang', 'spades', 3), card(917, 'birra', 'hearts', 12)] },
  { id: 'barrel-jourd', kind: 'barrel', ok: false, then: 'hit', subject: null, cards: [card(918, 'bang', 'clubs', 8)] },
];

/** Najde stav App cez React fiber a zavola setter pohladu s funkciou. */
const patchView = (p, fnSrc, arg) => p.evaluate(([fnSrc, arg]) => {
  const fn = new Function('v', 'arg', fnSrc);
  const root = document.querySelector('#root') ?? document.body;
  const el = [...root.querySelectorAll('*')].find(e => Object.keys(e).some(k => k.startsWith('__reactFiber$')));
  if (!el) return 'no-fiber';
  let f = el[Object.keys(el).find(k => k.startsWith('__reactFiber$'))];
  while (f) {
    if (typeof f.type === 'function' && f.memoizedState) {
      const st = []; for (let h = f.memoizedState; h; h = h.next) if (h.queue && h.queue.dispatch) st.push(h);
      if (st.length >= 9 && st[0].memoizedState && st[0].memoizedState.code) { const v = st[1].memoizedState; st[1].queue.dispatch(fn(v, arg)); return 'ok'; }
    }
    f = f.return;
  }
  return 'no-app';
}, [fnSrc, arg]);

let seq = 1000;
const inject = (p, cs) => patchView(p, `
  const others = v.players.filter(x => x.id !== v.me && x.alive);
  const events = arg.map((c, i) => ({ seq: c.seq, kind: c.kind, player: c.who === 'me' ? v.me : others[0].id, subject: c.subject, cards: c.cards, pick: c.pick ?? 0, ok: c.ok,
    ...(c.then ? { then: c.then } : {}), ...(c.dmg ? { dmg: c.dmg } : {}), ...(c.toIdx ? { to: others[1].id } : {}) }));
  return { ...v, draws: [...(v.draws || []), ...events].slice(-8) };`, cs.map(c => ({ ...c, seq: ++seq })));

async function inGame(ctx) {
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e)));
  await p.goto(URL_ + '/');
  await p.getByPlaceholder(/prezývku/).fill('Tester');
  await p.getByRole('button', { name: /Otvoriť nový stôl/ }).click();
  await p.waitForSelector('text=/Pridaj bota/');
  for (let i = 0; i < 3; i++) { await p.getByRole('button', { name: 'Pridaj bota' }).click(); await p.waitForTimeout(150); }
  await p.getByRole('button', { name: 'Začni hru' }).click();
  for (let t = 0; t < 80; t++) {
    await p.waitForTimeout(350);
    if (await p.$('.gb-head')) break;
    if (await p.$('.char-choice')) { await p.locator('.char-choice .bang-btn--primary').first().click().catch(() => {}); continue; }
    if (await p.$('.setup')) await p.locator('.setup-card:not([disabled])').first().click().catch(() => {});
  }
  await p.waitForSelector('.gb-head', { timeout: 15000 });
  await p.waitForTimeout(600);
  return { p, errs };
}

/** Meranie viditelnych casti javiska: nic nesmie presahovat cez okraj okna a text nesmie pretiekat. */
const measure = p => p.evaluate(() => {
  const dc = document.querySelector('.dc');
  if (!dc) return null;
  const vw = innerWidth, vh = innerHeight;
  const rect = s => { const e = dc.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
  const inside = r => !r || (r.l >= -1 && r.t >= -1 && r.r <= vw + 1 && r.b <= vh + 1);
  const v = dc.querySelector('.dc-verdict');
  const overflow = v ? v.scrollWidth > v.clientWidth + 1 : false;
  return {
    verdict: rect('.dc-verdict'), tab: rect('.dc-tab'), duel: rect('.dc-duel'), stage: rect('.dc-stage'),
    inView: ['.dc-verdict', '.dc-tab', '.dc-duel'].every(s => inside(rect(s))),
    stageFits: (() => { const r = rect('.dc-stage'); return r ? r.t >= -1 && r.b <= vh + 1 : true; })(),
    overflow, title: v?.querySelector('h2')?.textContent, text: v?.querySelector('p')?.textContent, stamp: v?.querySelector('.dc-stamp')?.textContent,
    slots: dc.querySelectorAll('.dc-dslot').length, vw, vh,
    verdictOp: v ? +getComputedStyle(v).opacity : 0,
  };
});

for (const sz of SIZES) {
  console.log('\n== ' + sz.name);
  const ctx = await b.newContext({ viewport: { width: sz.w, height: sz.h }, hasTouch: sz.mobile, isMobile: sz.mobile, deviceScaleFactor: 2, userAgent: sz.mobile ? UA : UA_DESK });
  const { p, errs } = await inGame(ctx);
  for (const c of CASES) {
    // bez aktivneho overlayu z predchadzajucej udalosti
    await p.waitForFunction(() => !document.querySelector('.dc'), null, { timeout: 9000 });
    await inject(p, [{ ...c, who: c.kind === 'jail' && c.ok ? 'me' : 'other' }]);
    await p.waitForSelector('.dc', { timeout: 2000 }).catch(() => {});
    const shown = await p.$('.dc');
    ok(!!shown, `${c.id}: animacia sa spustila`);
    if (!shown) continue;
    const t0 = Date.now();
    await p.waitForTimeout(1700);
    const early = await measure(p);
    // snimky az po meraniach (na velkom okne trva snimka dlho a animacia sa medzitym zavrie)
    await p.waitForTimeout(Math.max(0, 3500 - (Date.now() - t0)));
    const m = await measure(p);
    if (SHOTS) {
      await p.screenshot({ path: `${SHOTS}/${sz.name.split(' ')[0]}-${c.id}-2.png` }).catch(() => {});
    }
    ok(m && m.verdictOp > 0.95, `${c.id}: verdikt viditelny (${m?.title} / ${m?.stamp})`);
    ok(m && m.inView && m.stageFits, `${c.id}: obsah v okne (tabula ${Math.round(m?.verdict?.w)}x${Math.round(m?.verdict?.h)}, duel ${Math.round(m?.duel?.w)}x${Math.round(m?.duel?.h)})`);
    ok(m && !m.overflow, `${c.id}: text neprecieka`);
    ok(m && m.slots === c.cards.length, `${c.id}: ${c.cards.length} tahan${c.cards.length > 1 ? 'e karty' : 'a karta'}`);
    ok(early && early.verdictOp < 0.5, `${c.id}: verdikt prichadza az po porovnani`);
    await p.waitForTimeout(Math.max(0, 5900 - (Date.now() - t0)));
    ok(!(await p.$('.dc')), `${c.id}: zavrelo sa samo`);
  }

  // tuknutie animaciu nezavrie: hra pokracuje az po jej dobehnuti
  await p.waitForFunction(() => !document.querySelector('.dc'), null, { timeout: 9000 });
  await inject(p, [{ ...CASES[1], who: 'other' }]);
  await p.waitForSelector('.dc');
  await p.waitForTimeout(700);
  await (sz.mobile ? p.touchscreen.tap(sz.w / 2, 24) : p.mouse.click(sz.w / 2, 24));
  await p.waitForTimeout(250);
  ok(!!(await p.$('.dc')), 'tuknutie animaciu nezavrie');

  // radenie: tri udalosti naraz sa prehraju jedna po druhej, nie navrch sebe, a ta istá sa neprehra znova
  await p.waitForFunction(() => !document.querySelector('.dc'), null, { timeout: 9000 });
  await inject(p, [{ ...CASES[0], who: 'me' }, { ...CASES[2], who: 'other' }]);
  await p.waitForSelector('.dc');
  const kinds = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 12500) {
    const k = await p.evaluate(() => [...document.querySelectorAll('.dc')].map(e => e.getAttribute('data-kind')).join('+'));
    if (k && kinds[kinds.length - 1] !== k) kinds.push(k);
    await p.waitForTimeout(120);
  }
  ok(kinds.join(',') === 'jail,barrel', `fronta: ${kinds.join(', ')} (jedna scena naraz, v poradi)`);
  // znova dosadene rovnake poradove cisla sa neprehraju
  await patchView(p, `return { ...v, draws: [...v.draws] };`, null);
  await p.waitForTimeout(600);
  ok(!(await p.$('.dc')), 'rovnake udalosti sa neprehraju dvakrat');

  // stol je pocas animacie zmrazeny: novy stav (tu riadok dennika) sa ukaze az po nej
  if (await p.$('.bang-log')) {
    await p.waitForFunction(() => !document.querySelector('.dc'), null, { timeout: 9000 });
    await patchView(p, `return { ...v, version: v.version + 1, log: [...v.log, { k: 'meta', t: 'ZZFROZEN' }], draws: [...(v.draws || []), { seq: arg, kind: 'jail', player: v.me, subject: { id: 990, type: 'prigione', suit: 'spades', rank: 4 }, cards: [{ id: 991, type: 'bang', suit: 'clubs', rank: 5 }], pick: 0, ok: false }].slice(-8) };`, ++seq);
    await p.waitForSelector('.dc');
    await p.waitForTimeout(1500);
    const during = await p.evaluate(() => document.querySelector('.bang-log')?.textContent?.includes('ZZFROZEN'));
    await p.waitForFunction(() => !document.querySelector('.dc'), null, { timeout: 9000 });
    await p.waitForTimeout(300);
    const after = await p.evaluate(() => document.querySelector('.bang-log')?.textContent?.includes('ZZFROZEN'));
    ok(!during && after, `stol zmrazeny pocas animacie (pocas: ${during}, potom: ${after})`);
  }

  // reduced motion: staticky vysledok, rovnako dlho ako animacia (hra pri stole pokracuje naraz)
  const calmCtx = await b.newContext({ viewport: { width: sz.w, height: sz.h }, hasTouch: sz.mobile, isMobile: sz.mobile, userAgent: sz.mobile ? UA : UA_DESK, reducedMotion: 'reduce' });
  const calm = await inGame(calmCtx);
  await inject(calm.p, [{ ...CASES[5], who: 'other' }]);
  await calm.p.waitForSelector('.dc');
  await calm.p.waitForTimeout(500);
  const cm = await measure(calm.p);
  ok(cm && cm.verdictOp > 0.95 && cm.inView, `reduced-motion: vysledok hned viditelny (${cm?.title})`);
  await calm.p.waitForTimeout(2400);
  ok(!!(await calm.p.$('.dc')), 'reduced-motion: drzi sa rovnako dlho ako animacia');
  await calm.p.waitForTimeout(3200);
  ok(!(await calm.p.$('.dc')), 'reduced-motion: potom sa zavrie');
  ok(calm.errs.length === 0, 'reduced-motion: bez chyb v konzole' + (calm.errs[0] ? ' ' + calm.errs[0] : ''));
  await calmCtx.close();

  ok(errs.length === 0, 'bez chyb v konzole' + (errs[0] ? ' ' + errs[0] : ''));
  await ctx.close();
}
await b.close();
console.log(fails ? `\n${fails} FAIL` : '\nvsetko ok');
process.exit(fails ? 1 : 0);
