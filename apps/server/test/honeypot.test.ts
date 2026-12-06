import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ban, isBanned, isBotAgent, isBrowserAgent, isTrapPath, robotsTxt, socketRejectReason, trapMayBan } from '../src/security.js';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const req = (h: Record<string, string>) => ({ headers: h }) as unknown as IncomingMessage;

describe('honeypot cesty', () => {
  it('pasca a sondy skenerov', () => {
    for (const u of ['/trap/archive', '/.env', '/.git/config', '/wp-login.php', '/wp-admin/', '/xmlrpc.php', '/index.php', '/phpmyadmin/', '/admin', '/admin/', '/administrator', '/cgi-bin/x', '/backup.zip', '/db.sql', '/config.json', '/server-status', '/actuator/health'])
      expect(isTrapPath(u), u).toBe(true);
  });
  it('bezne cesty webu nie su pasca', () => {
    for (const u of ['/', '/index.html', '/assets/index-Ab12.js', '/assets/index-Ab12.css', '/cards/01_bang.webp', '/ranks/rank-01-prairie-greenhorn.webp', '/manifest.json', '/icons/icon-192.png', '/robots.txt', '/administratorka.png'])
      expect(isTrapPath(u), u).toBe(false);
  });
  it('cudzia stranka nemoze nechat zakazat navstevnika', () => {
    expect(trapMayBan(req({ 'sec-fetch-site': 'cross-site' }))).toBe(false);
    expect(trapMayBan(req({}))).toBe(true);
    expect(trapMayBan(req({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
  });
  it('opakovany zakaz je dlhsi', () => {
    expect(ban('203.0.113.9')).toBe(3_600_000);
    expect(isBanned('203.0.113.9')).toBe(true);
    expect(ban('203.0.113.9')).toBe(24 * 3_600_000);
    expect(isBanned('203.0.113.10')).toBe(false);
  });
  it('robots.txt zakazuje pascu a AI crawlery', () => {
    const t = robotsTxt();
    expect(t).toContain('Disallow: /trap/');
    expect(t).toMatch(/User-agent: GPTBot\nDisallow: \/\n/);
  });
});

describe('boti', () => {
  it('prehliadace prejdu', () => {
    for (const ua of [CHROME, IPHONE]) { expect(isBotAgent(ua)).toBe(false); expect(isBrowserAgent(ua)).toBe(true); }
  });
  it('kniznice, headless a crawlery neprejdu', () => {
    for (const ua of ['', 'curl/8.4.0', 'python-requests/2.31', 'Python-urllib/3.12', 'node', 'axios/1.6.0', 'Go-http-client/2.0',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Safari/537.36',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)', 'Scrapy/2.11 (+https://scrapy.org)'])
      expect(isBotAgent(ua), ua).toBe(true);
  });
  it('nahlady odkazov dostanu stranku, ale nie socket', () => {
    for (const ua of ['WhatsApp/2.23.20.0', 'TelegramBot (like TwitterBot)', 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)']) {
      expect(isBotAgent(ua), ua).toBe(false);
      expect(isBrowserAgent(ua), ua).toBe(false);
    }
  });
  it('handshake Socket.IO', () => {
    expect(socketRejectReason(req({ 'user-agent': CHROME }))).toBeNull();
    expect(socketRejectReason(req({ 'user-agent': CHROME, upgrade: 'websocket', origin: 'https://bang.example' }))).toBeNull();
    expect(socketRejectReason(req({ 'user-agent': CHROME, upgrade: 'websocket' }))).toBe('origin');
    expect(socketRejectReason(req({ 'user-agent': CHROME, 'sec-fetch-site': 'cross-site' }))).toBe('cross-site');
    expect(socketRejectReason(req({}))).toBe('agent');
    expect(socketRejectReason(req({ 'user-agent': 'node-XMLHttpRequest' }))).toBe('agent');
  });
});
