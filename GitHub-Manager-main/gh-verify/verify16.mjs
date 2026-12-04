// Round 16 headless verification — run with: node verify16.mjs
// Measures the LAST repo card's bottom edge vs the floating tab bar's
// top edge on FIRST PAINT (no scrolling), at 360/390/430px, EN + AR RTL
// + light + dark; checks the "<1 KB" size display; checks that staging
// a file from the file viewer closes the viewer and shows the Upload
// Centre (round-16 overlay fix).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';
import { join } from 'node:path';

const BASE = 'http://localhost:3003';
const PROJ = projectDir();
const TEST_UPLOAD = join(PROJ, '..', 'test-upload.txt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s) => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: 'x' }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120), mk(3, 'shop-', 'Python', 251, 180)];
const mockRepo = mockRepos[1];
const mockCommit = [{ sha: 'abc123', commit: { message: 'init', author: { name: 'tester', date: new Date(NOW - 3600000).toISOString() } }, author: { login: 'tester' } }];
const mockTree = { tree: [{ path: 'Cargo.toml', type: 'blob', size: 528, sha: 'c1' }, { path: 'README.md', type: 'blob', size: 100, sha: 'd1' }] };
const b64 = (s) => Buffer.from(s).toString('base64');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3003' }, stdio: 'ignore' });
async function waitServer() {
  for (let i = 0; i < 30; i++) { try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch {} await sleep(500); }
  throw new Error('no server');
}
await waitServer();

let pass = 0; let fail = 0; const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}

async function mockGitHub(page) {
  await page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/golden-orchard' && m === 'GET') return route.fulfill(jsonOk(mockRepo));
    if (p === '/repos/tester/golden-orchard/git/ref/heads/main' && m === 'GET') return route.fulfill(jsonOk({ object: { sha: 'headsha' } }));
    if (p === '/repos/tester/golden-orchard/git/commits/headsha') return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') return route.fulfill(jsonOk(mockTree));
    if (p.includes('/commits')) return route.fulfill(jsonOk(mockCommit));
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') return route.fulfill(jsonOk([{ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 }, { name: 'README.md', path: 'README.md', type: 'file', size: 100 }]));
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    return route.fulfill(jsonErr(404));
  });
}

async function firstPaintClearance(browser, { width, height, lang, theme, label }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await mockGitHub(page);
  await page.addInitScript(({ lang, theme }) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang, themeMode: theme, accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'valid-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  }, { lang, theme });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await sleep(400);
  const m = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.repo-card')];
    const last = cards[cards.length - 1];
    const tab = document.querySelector('.tabbar');
    const badge = last.querySelector('.visibility-pill');
    return {
      cardBottom: Math.round(last.getBoundingClientRect().bottom),
      badgeBottom: badge ? Math.round(badge.getBoundingClientRect().bottom) : null,
      tabTop: Math.round(tab.getBoundingClientRect().top),
      vh: window.innerHeight,
    };
  });
  const clearance = m.tabTop - m.cardBottom;
  const badgeClearance = m.badgeBottom == null ? null : m.tabTop - m.badgeBottom;
  check(`first paint ${label}: last card clears tab bar`, clearance > 0, `clearance=${clearance}px (card bottom ${m.cardBottom}, tab top ${m.tabTop}, vh ${m.vh})`);
  if (badgeClearance != null) check(`first paint ${label}: Private badge clears tab bar`, badgeClearance > 0, `badge clearance=${badgeClearance}px`);
  await ctx.close();
  return m;
}

const browser = await chromium.launch(chromiumLaunchOptions());

// 1. First-paint clearances (the user's exact complaint)
await firstPaintClearance(browser, { width: 360, height: 844, lang: 'en', theme: 'light', label: '360x844 EN light' });
await firstPaintClearance(browser, { width: 390, height: 844, lang: 'en', theme: 'light', label: '390x844 EN light' });
await firstPaintClearance(browser, { width: 430, height: 844, lang: 'en', theme: 'light', label: '430x844 EN light' });
await firstPaintClearance(browser, { width: 390, height: 844, lang: 'ar', theme: 'dark', label: '390x844 AR dark' });
await firstPaintClearance(browser, { width: 411, height: 914, lang: 'en', theme: 'light', label: '411x914 EN light (tall phone)' });

// 2. Size display + list view + staging-from-viewer (one session, 390 EN light)
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await mockGitHub(page);
  await page.addInitScript(() => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: 'en', themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'valid-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await sleep(400);
  const sizes = await page.evaluate(() => [...document.querySelectorAll('.repo-card')].map((c) => ({ name: c.querySelector('h3')?.textContent?.trim(), size: c.querySelector('.repo-meta')?.textContent?.trim() })));
  const azr = sizes.find((s) => s.name === 'test-azr-upload');
  const orchard = sizes.find((s) => s.name === 'golden-orchard');
  const shop = sizes.find((s) => s.name === 'shop-');
  check('sub-KB repo shows "<1 KB", never "0 B"', azr?.size?.includes('<1 KB') && !azr?.size?.includes('0 B'), JSON.stringify(azr));
  check('1.7 MB repo shows "1.7 MB"', orchard?.size?.includes('1.7 MB'), JSON.stringify(orchard));
  check('251 KB repo shows "251 KB"', shop?.size?.includes('251 KB'), JSON.stringify(shop));

  // List view: max-scroll clearance
  await page.locator('.view-toggle button').nth(1).click().catch(() => {});
  await sleep(400);
  const listClear = await page.evaluate(async () => {
    window.scrollTo(0, document.body.scrollHeight);
    await new Promise((r) => setTimeout(r, 300));
    const cards = [...document.querySelectorAll('.repo-card')];
    const last = cards[cards.length - 1];
    const tab = document.querySelector('.tabbar');
    return Math.round(tab.getBoundingClientRect().top - last.getBoundingClientRect().bottom);
  });
  check('home list view: last card clears tab bar at max scroll', listClear > 0, `clearance=${listClear}px`);

  // Staging from the file viewer must close the viewer and show Upload Centre
  await page.locator('.view-toggle button').nth(0).click().catch(() => {});
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(400);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  await page.setInputFiles('input[type="file"] >> nth=0', TEST_UPLOAD);
  await page.waitForSelector('.uc-row', { timeout: 10000 });
  const staged = await page.evaluate(() => ({
    viewerOpen: !!document.querySelector('.fv-card'),
    ucMounted: !!document.querySelector('.upload-centre'),
    rows: document.querySelectorAll('.uc-row').length,
    badge: document.querySelector('.tab-badge')?.textContent,
  }));
  check('staging from file viewer closes the viewer', !staged.viewerOpen, JSON.stringify(staged));
  check('staging from file viewer mounts the Upload Centre with 1 row', staged.ucMounted && staged.rows === 1, JSON.stringify(staged));
  check('staging from file viewer shows badge 1', staged.badge === '1', JSON.stringify(staged));
  await ctx.close();
}

// 3. Built bundle contains the round-16 code
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('built bundle contains "<1 KB" (formatRepoSize)', bundle.includes('<1 KB'));
  check('built bundle is the current build', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY16: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
