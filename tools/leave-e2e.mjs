// Odchod z miestnosti musi byt dostupny v kazdej faze (lobby, role, postavy, hra, koniec hry, vyuctovanie XP), pre zakladatela aj hraca,
// na telefone na vysku aj naležato, tablete a desktope.
// Server: TRUST_PROXY_HOPS=1 BOT_DELAY=250 IDLE_MS=0 PORT=3101 node apps/server/dist/index.mjs ; potom node tools/leave-e2e.mjs
import { chromium } from 'playwright';

const URL_ = process.env.URL ?? 'http://localhost:3101';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_DESK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const SIZES = [
  { name: 'phone-portrait 390x844', w: 390, h: 844, mobile: true },
  { name: 'phone-small 320x568', w: 320, h: 568, mobile: true },
  { name: 'phone-landscape 844x390', w: 844, h: 390, mobile: true },
  { name: 'tablet 820x1180', w: 820, h: 1180, mobile: true },
  { name: 'desktop 1280x800', w: 1280, h: 800, mobile: false },
];
const b = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM, args: ['--no-sandbox'] } : {}) });
let fails = 0;
const ok = (c, msg) => { if (!c) fails++; console.log((c ? '  ok   ' : '  FAIL ') + msg); };

/** Najde viditelne ovladanie odchodu a over, ze po kliknuti do jeho stredu sa trafi prave ono (nic ho neprekryva). */
async function leaveHit(p) {
  return p.evaluate(() => {
    const sel = ['[data-leave]', '.gb-ico--leave', '.banner__leave', '.ph-lobby__tools button', '.lobby-leave', 'button'];
    const cands = [...document.querySelectorAll(sel.join(','))].filter(e => /Odís|Odíď|Leave/i.test((e.textContent || '') + (e.getAttribute('aria-label') || '') + (e.getAttribute('title') || '')) && !/Zostať|Stay/i.test(e.textContent || ''));
    for (const e of cands) {
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
      const top = document.elementFromPoint(x, y);
      if (top && (e === top || e.contains(top))) return { ok: true, w: Math.round(r.width), h: Math.round(r.height), txt: (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 30) };
    }
    return { ok: false, n: cands.length };
  });
}

/** React fiber: najde stav App (obsahuje setView, setResult...) a zavola setter. */
const setAppState = (p, which, value) => p.evaluate(([which, value]) => {
  const root = document.querySelector('#root') ?? document.body;
  const el = [...root.querySelectorAll('*')].find(e => Object.keys(e).some(k => k.startsWith('__reactFiber$')));
  if (!el) return 'no-fiber';
  const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
  let f = el[key];
  while (f) {
    if (typeof f.type === 'function' && f.memoizedState) {
      const st = []; for (let h = f.memoizedState; h; h = h.next) if (h.queue && h.queue.dispatch) st.push(h);
      if (st.length >= 9 && st[0].memoizedState && st[0].memoizedState.code) {
        // poradie useState v App: lobby, view, error, note, online, asks, kickedHow, result, resultOpen
        const idx = { view: 1, result: 7, resultOpen: 8 }[which];
        if (which === 'viewWinner') { const v = st[1].memoizedState; st[1].queue.dispatch({ ...v, winner: 'sceriffo' }); return 'ok'; }
        st[idx].queue.dispatch(value); return 'ok';
      }
    }
    f = f.return;
  }
  return 'no-app';
}, [which, value]);

for (const sz of SIZES) {
  console.log('\n== ' + sz.name);
  const ctx = await b.newContext({ viewport: { width: sz.w, height: sz.h }, hasTouch: sz.mobile, isMobile: sz.mobile, deviceScaleFactor: 2, userAgent: sz.mobile ? UA : UA_DESK });
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e)));
  await p.goto(URL_ + '/');
  await p.getByPlaceholder(/prezývku/).fill('Tester');
  await p.getByRole('button', { name: /Otvoriť nový stôl/ }).click();
  await p.waitForSelector('text=/Pridaj bota/');
  ok((await leaveHit(p)).ok, 'lobby (zakladatel): odchod dostupny');
  for (let i = 0; i < 3; i++) { await p.getByRole('button', { name: 'Pridaj bota' }).click(); await p.waitForTimeout(150); }
  await p.getByRole('button', { name: 'Začni hru' }).click();

  const seen = new Set();
  for (let t = 0; t < 80; t++) {
    await p.waitForTimeout(350);
    if (await p.$('.gb-head')) break;
    const phase = (await p.$('.char-choice')) ? 'postava (vyber z dvoch)' : (await p.$('.setup')) ? 'setup' : '?';
    if (!seen.has(phase)) { seen.add(phase); const h = await leaveHit(p); ok(h.ok, `${phase}: odchod dostupny ${h.ok ? `(${h.w}x${h.h}px)` : ''}`); }
    if (await p.$('.char-choice')) { await p.locator('.char-choice .bang-btn--primary').first().click().catch(() => {}); continue; }
    if (await p.$('.setup')) await p.locator('.setup-card:not([disabled])').first().click().catch(() => {});
  }
  await p.waitForSelector('.gb-head', { timeout: 15000 });
  const g = await leaveHit(p); ok(g.ok, `hra: odchod dostupny ${g.ok ? `(${g.w}x${g.h}px)` : ''}`);
  if (g.ok && g.w < 40 && sz.mobile) ok(false, 'tlacidlo odchodu je mensie ako 40px');

  // Okno s vyzvou (ph-modal) nesmie zakryt odchod.
  if (sz.name.startsWith('phone-portrait')) {
    await p.evaluate(() => { const d = document.createElement('div'); d.className = 'ph-modal'; d.id = 'fake-modal'; d.innerHTML = '<div class="ph-modal__sheet" style="height:300px"></div>'; document.querySelector('.ph').appendChild(d); });
    ok((await leaveHit(p)).ok, 'hra s oknom vyzvy: odchod nie je zakryty');
    await p.evaluate(() => document.getElementById('fake-modal')?.remove());
  }

  // Koniec hry
  const r = await setAppState(p, 'viewWinner'); await p.waitForTimeout(500);
  const leaveBtn = p.locator('[data-leave="room"]');
  ok(r === 'ok' && (await leaveBtn.count()) > 0, 'koniec hry: plagat ma tlacidlo "Odísť z miestnosti" (' + r + ')');
  const posterHit = await p.evaluate(() => {
    const e = document.querySelector('[data-leave="room"]'); if (!e) return false;
    e.scrollIntoView({ block: 'center' });
    const r = e.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && (e === top || e.contains(top));
  });
  ok(posterHit, 'koniec hry: tlacidlo je klikatelne (nic ho neprekryva)');

  // Vyuctovanie XP (ranked)
  const fake = { role: 'sceriffo', won: true, abandoned: false, xp: { damage: 10, hits: 1, dodges: 0, dynamite: 0, action: 5, multiplier: 1, comboBonus: 0, survival: 5, minutes: 3, result: 20, total: 40, hitsValid: 1, cards: 2 }, xpBefore: 0, xpAfter: 40, ratingBefore: 1000, ratingAfter: 1010, rankBefore: 0, rankAfter: 0 };
  await setAppState(p, 'result', fake); await setAppState(p, 'resultOpen', true); await p.waitForTimeout(1500);
  const modalHit = await p.evaluate(() => {
    const e = document.querySelector('.rk-modal [data-leave], .rk-result ~ * [data-leave], [data-leave="room"]:not(.x)'); if (!e) return null;
    const all = [...document.querySelectorAll('[data-leave="room"]')];
    const m = all.find(x => x.closest('[class*="rk-"]'));
    if (!m) return null;
    m.scrollIntoView({ block: 'center' });
    const r = m.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && (m === top || m.contains(top));
  });
  ok(modalHit === true, 'vyuctovanie XP: odchod dostupny a klikatelny');

  // Odchod naozaj odide: po kliknuti sa vratime na uvod (Home).
  const target = (await p.$('[data-leave="room"]:visible')) ?? (await p.$('[data-leave="room"]'));
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await target.click({ timeout: 4000 }).catch(e => console.log('   klik zlyhal:', String(e).slice(0, 80)));
  await p.waitForSelector('text=/Otvoriť nový stôl/', { timeout: 8000 }).then(() => ok(true, 'po kliknuti sa hrac vrati na uvod'), () => ok(false, 'po kliknuti sa hrac NEvratil na uvod'));
  ok(!errs.length, 'ziadne chyby v konzole' + (errs.length ? ': ' + errs[0].slice(0, 120) : ''));
  await ctx.close();
}

// Hrac (nie zakladatel) v lobby a v hre; zakladatel odide a hra pokracuje s novym zakladatelom.
console.log('\n== hrac + odchod zakladatela (phone 390x844)');
{
  const mk = async (name) => { const c = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: UA }); const p = await c.newPage(); await p.goto(URL_ + '/'); await p.getByPlaceholder(/prezývku/).fill(name); return { c, p }; };
  const A = await mk('Host'), B = await mk('Hrac');
  await A.p.getByRole('button', { name: /Otvoriť nový stôl/ }).click();
  await A.p.waitForSelector('text=/Pridaj bota/');
  const code = (await A.p.locator('.code-big, .gb-code').first().textContent()).trim();
  await B.p.goto(URL_ + '/?room=' + code); await B.p.getByPlaceholder(/prezývku/).fill('Hrac');
  await B.p.getByRole('button', { name: /Pripojiť|Vstúpiť|Sadnúť|Pridať sa/ }).first().click().catch(async () => { await B.p.keyboard.press('Enter'); });
  await B.p.waitForTimeout(1200);
  ok((await leaveHit(B.p)).ok, 'lobby (hrac): odchod dostupny');
  for (let i = 0; i < 2; i++) { await A.p.getByRole('button', { name: 'Pridaj bota' }).click(); await A.p.waitForTimeout(200); }
  await A.p.getByRole('button', { name: 'Začni hru' }).click();
  for (let t = 0; t < 80; t++) {
    await A.p.waitForTimeout(300);
    if ((await A.p.$('.gb-head')) && (await B.p.$('.gb-head'))) break;
    for (const P of [A.p, B.p]) {
      if (await P.$('.char-choice')) await P.locator('.char-choice .bang-btn--primary').first().click().catch(() => {});
      else if (await P.$('.setup')) await P.locator('.setup-card:not([disabled])').first().click().catch(() => {});
    }
  }
  ok(!!(await B.p.$('.gb-head')), 'hra bezi pre oboch');
  // zakladatel odide cez hlavicku + potvrdenie
  await A.p.locator('.gb-ico--leave').click(); await A.p.locator('[data-leave="confirm"]').click();
  await A.p.waitForSelector('text=/Otvoriť nový stôl/', { timeout: 8000 }).then(() => ok(true, 'zakladatel odisiel na uvod'), () => ok(false, 'zakladatel neodisiel'));
  await B.p.waitForTimeout(1500);
  ok(!!(await B.p.$('.gb-head')), 'hrac zostal v hre po odchode zakladatela');
  const hostNow = await B.p.evaluate(() => !!document.querySelector('.gb-ico[aria-label*="vyhodiť"]'));
  console.log('   (hrac je teraz zakladatel: ' + hostNow + ')');
  const lh = await leaveHit(B.p); if (!lh.ok) await B.p.screenshot({ path: '/tmp/B-after-host-left.png' });
  ok(lh.ok, 'hrac: odchod dostupny aj po prevzati zakladatela');
  await A.c.close(); await B.c.close();
}

await b.close();
console.log(fails ? `\nZLYHANIA: ${fails}` : '\nVsetko OK');
process.exit(fails ? 1 : 0);
