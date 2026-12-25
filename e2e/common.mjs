// 화면 검사들이 함께 쓰는 것: 시험용 서버를 띄우고, 화면 없는 Chrome 으로 휴대폰 크기의 창을 연다.
// 켜져 있는 다른 서버나 그 자료에는 손대지 않는다 — 화면 파일도 자료도 임시 폴더에 따로 만든다.
import { chromium } from 'playwright-core';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SHOTS = path.join(ROOT, 'e2e/shots');
export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gyeot-e2e-'));
export const DIST = path.join(TMP, 'dist');
const node = process.execPath;

/** 지금 소스로 화면을 새로 만든다 */
export function build() {
  const r = spawnSync(node, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', DIST, '--logLevel', 'error'], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) throw new Error('화면을 만들지 못했습니다');
}

export async function startServer(port, env = {}) {
  const base = `http://127.0.0.1:${port}`;
  const full = {
    ...process.env, PORT: String(port), HTTPS_PORT: '0', DATA_DIR: path.join(TMP, `data-${port}`), DIST_DIR: DIST, BOT_SERVER: base,
    QUIET: '1', BACKUP_HOUR: '-1', ...env,
  };
  const child = spawn(node, ['--import', 'tsx', 'server/index.ts'], { cwd: ROOT, env: full, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (b) => String(b).includes('http://') && resolve());
    child.on('exit', (code) => reject(new Error(`서버가 뜨지 않았습니다 (${code})`)));
  });
  return { base, env: full, child };
}

export const startBots = (server, ...args) =>
  spawn(node, ['--import', 'tsx', 'server/tools/bots.ts', ...args], { cwd: ROOT, env: server.env, stdio: 'inherit' });

/** Chrome 자리: CHROME_PATH 를 주면 그것을, 아니면 설치된 Chrome 을 쓴다 */
export const chromeOptions = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' };

export const launch = () =>
  chromium.launch({
    ...chromeOptions,
    headless: true,
    // 소리는 실제 스피커 대신 가상 장치로 낸다. 그러지 않으면 화면 없는 Chrome 에서 재생 시간이 흐르지 않는다
    args: ['--disable-audio-output', '--use-fake-device-for-media-stream=device-count=2', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });

export function reporter() {
  const results = [];
  const ok = (name, cond, detail = '') => {
    results.push([name, !!cond]);
    console.log(`${cond ? '✓' : '✗'} ${name} ${cond ? '' : detail}`);
  };
  const finish = () => {
    console.log(`\n통과 ${results.filter((r) => r[1]).length} / ${results.length}`);
    return results.length > 0 && results.every((r) => r[1]) ? 0 : 1;
  };
  return { ok, finish, results };
}

/** 휴대폰 크기의 창 하나. 저마다 다른 사람이다 */
export async function openPhone(browser, base, name, lat, lng, errors) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    geolocation: { latitude: lat, longitude: lng, accuracy: 12 }, permissions: ['geolocation', 'camera', 'microphone', 'notifications', 'clipboard-read', 'clipboard-write'], locale: 'ko-KR',
  });
  const page = await ctx.newPage();
  page.on('console', (m) => m.type() === 'error' && errors.push(`${name}: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(base);
  return page;
}

export async function enterCode(page, phone) {
  await page.fill('#phone', phone);
  await page.tap('.onboarding .btn');
  await page.waitForSelector('.dev-note b');
  await page.fill('#code', await page.locator('.dev-note b').innerText());
}

export async function join(page, phone, nickname) {
  await enterCode(page, phone);
  await page.fill('#birth', '19950505');
  await page.locator('.consent-all input').tap();
  await page.tap('.onboarding .btn');
  await page.fill('#nickname', nickname);
  await page.tap('.onboarding .btn');
  await page.waitForSelector('.map .me-dot', { timeout: 15000 });
}

/** 그 사람의 로그인 열쇠. 화면 코드는 읽을 수 없는 쿠키라 브라우저 바깥에서 꺼낸다 */
export const tokenOf = async (page) => (await page.context().cookies()).find((k) => k.name.endsWith('gyeot'))?.value;

export const PIN = '482913';
/** 운영자 화면은 2단계 비밀번호를 정해야 열린다 */
export async function openAdmin(page, server) {
  await page.locator('.admin-entry').tap();
  await page.locator('.admin-gate .btn').tap();
  await page.locator('.sheet .pin-input').nth(0).fill(PIN);
  await page.locator('.sheet .pin-input').nth(1).fill(PIN);
  const tool = spawnSync(node, ['--import', 'tsx', 'server/tools/admin.ts', 'code'], { cwd: ROOT, env: server.env, encoding: 'utf8' });
  await page.locator('.sheet .setup-code').fill(/\d{8}/.exec(tool.stdout)[0]);
  await page.screenshot({ path: path.join(SHOTS, '47-운영자-비밀번호.png') });
  await page.locator('.sheet .btn.primary').tap();
  await page.waitForSelector('.admin-tabs', { timeout: 8000 });
}

export const cleanup = () => fs.rmSync(TMP, { recursive: true, force: true });
