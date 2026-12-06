// Telefon na vysku: pri vybere ciela (napr. Panak) sa da vybrat aj seba. Server: TRUST_PROXY_HOPS=1 BOT_DELAY=250 IDLE_MS=0 PORT=3101 npm start
import { chromium } from 'playwright';
const b = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM, args: ['--no-sandbox'] } : {}) });
const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1' });
const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(String(e)));
await p.goto('' + (process.env.URL ?? 'http://localhost:3101') + '/');
await p.getByPlaceholder(/prezývku/).fill('Tester');
await p.getByRole('button', { name: /Otvoriť nový stôl/ }).click();
for (let i = 0; i < 3; i++) { await p.getByRole('button', { name: 'Pridaj bota' }).click(); await p.waitForTimeout(150); }
await p.getByRole('button', { name: 'Začni hru' }).click();

for (let t = 0; t < 60; t++) {
  await p.waitForTimeout(400);
  if (await p.$('.ph-me__id')) break;
  if (await p.$('.char-choice')) { await p.locator('.char-choice .bang-btn--primary').first().click().catch(()=>{}); continue; }
  if (await p.$('.setup')) { await p.locator('.setup-card:not([disabled])').first().click().catch(()=>{}); }
}
 console.log('classes:', await p.evaluate(() => [...new Set([...document.querySelectorAll('main,section')].map(e => e.className))].join(' || ').slice(0, 300)));
await p.waitForSelector('.ph-me__id', { timeout: 10000 });
console.log('click attr:', await p.getAttribute('.ph-me__id', 'data-click'), '| tag present:', !!(await p.$('.ph-me__tag')));

// Vynuti vyber ciela (ako pri Panakovi): najde stav App cez React fiber a nastavi mode na etarget s cielom = ja.
const forced = await p.evaluate(() => {
  const el = document.querySelector('.ph-me__id');
  const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
  let f = el[key]; let hooks = null;
  while (f) { if (f.memoizedState && f.memoizedState.queue && typeof f.type === 'function') { let h = f.memoizedState, n = 0; while (h) { n++; h = h.next; } if (n > 20) { hooks = f.memoizedState; break; } } f = f.return; }
  if (!hooks) return 'no-app-fiber';
  let view = f.memoizedProps?.view ?? f.memoizedProps?.state?.view ?? null, modeHook = null;
  for (let h = hooks; h; h = h.next) {
    const v = h.memoizedState;
    if (v && typeof v === 'object' && Array.isArray(v.players) && v.me) view = v;
    if (v && typeof v === 'object' && v.k === 'idle' && h.queue?.dispatch) modeHook = h;
  }
  if (!modeHook) return 'no-mode-hook view=' + !!view;
  window.__sent = [];
  window.__forced = { me: view?.me };
  modeHook.queue.dispatch({ k: 'etarget', card: { id: 'fake', type: 'bicchierino' }, via: 'buy', targets: [view?.me ?? ''] });
  return 'ok me=' + view?.me;
});
console.log('forced:', forced);
await p.waitForTimeout(500);
console.log('self tappable:', await p.getAttribute('.ph-me__id', 'data-click'), '| tag:', await p.textContent('.ph-me__tag').catch(() => null), '| state:', await p.getAttribute('.ph-me', 'data-state'));

await p.evaluate(() => { window.__frames = []; const o = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { window.__frames.push(String(d).slice(0, 200)); return o.call(this, d); }; });
await p.evaluate(() => document.querySelector('.ph-me__id').click()); await p.waitForTimeout(700);
console.log('frames after self tap:', await p.evaluate(() => window.__frames));
console.log('state after tap:', await p.getAttribute('.ph-me', 'data-state'));
console.log('errors:', errs.length ? errs : 'none');
await b.close();
