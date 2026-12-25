// 실제 푸시 확인: Chrome 이 구독하고 → 서버가 브라우저 회사의 푸시 서비스로 보내고 → 서비스 워커가 알림을 띄우는 데까지.
// 휴대폰에서 쓰는 주소(https://와이파이 주소)로 연다 — 설치한 인증서를 믿는 기기처럼, 이 서버의 인증서만 믿게 해 둔다.
// 바깥 서비스를 거치므로 자동 검사에는 넣지 않고 손으로 돌린다: npm run e2e:push
import { chromium } from 'playwright-core';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { io } from 'socket.io-client';
import { TMP, build, chromeOptions, cleanup, reporter, startServer, tokenOf } from './common.mjs';

build();
const server = await startServer(3101, { HTTPS_PORT: '3102' });
const local = server.base; // 말을 거는 쪽은 이 컴퓨터에서
const ip = Object.values(os.networkInterfaces()).flat().find((n) => n.family === 'IPv4' && !n.internal)?.address ?? '127.0.0.1';
const BASE = `https://${ip}:3102`;
const spki = await new Promise((resolve) => {
  const s = tls.connect({ host: ip, port: 3102, rejectUnauthorized: false }, () => {
    const key = new crypto.X509Certificate(s.getPeerCertificate().raw).publicKey.export({ type: 'spki', format: 'der' });
    s.end();
    resolve(crypto.createHash('sha256').update(key).digest('base64'));
  });
});
const post = async (p, body) => (await fetch(local + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const { ok, finish } = reporter();
// 푸시는 시크릿 창에서 되지 않아 임시 프로필을 따로 만든다
const ctx = await chromium.launchPersistentContext(path.join(TMP, 'profile'), {
  ...chromeOptions, headless: true, viewport: { width: 390, height: 844 }, locale: 'ko-KR',
  geolocation: { latitude: 37.5665, longitude: 126.978 }, permissions: ['geolocation', 'notifications'],
  args: ['--use-mock-keychain', '--password-store=basic', `--ignore-certificate-errors-spki-list=${spki}`],
});
try {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const logs = []; page.on('console', (m) => logs.push(m.text()));
  await page.goto(BASE);
  console.log('  접속한 주소:', page.url());
  await page.fill('#phone', '010-5555-0001'); await page.click('.onboarding .btn');
  await page.fill('#code', await page.locator('.dev-note b').innerText());
  await page.fill('#birth', '19950505'); await page.locator('.consent-all input').click(); await page.click('.onboarding .btn');
  await page.fill('#nickname', '도운'); await page.click('.onboarding .btn');
  await page.waitForSelector('.tabbar');
  await page.locator('.tabbar button').nth(3).click();
  await page.locator('.switch-row input').first().click();
  const on = await page.waitForFunction(() => document.querySelector('.switch-row input')?.checked, null, { timeout: 20000 }).then(() => true).catch(() => false);
  ok('알림을 켜면 이 기기가 푸시 서비스에 구독된다', on, logs.slice(-3).join(' | '));
  if (on) {
    const endpoint = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.endpoint);
    console.log('  구독 주소 호스트:', new URL(endpoint).host);
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    // 다른 사람이 말을 건다
    const s1 = await post('/api/auth/request', { phone: '01055550002' });
    const v1 = await post('/api/auth/verify', { phone: '01055550002', code: s1.devCode, requestId: s1.requestId });
    const b = await post('/api/auth/signup', { ticket: v1.ticket, nickname: '나래', birthDate: '1995-05-05', agree: { terms: true, privacy: true, location: true, age14: true } });
    const sock = io(local, { auth: { token: b.token }, transports: ['websocket'] });
    await new Promise((r) => sock.once('init', r));
    // A 의 id 는 지도에서 찾는다
    await new Promise((r) => setTimeout(r, 1500));
    sock.emit('map:view', { s: 37.5, w: 126.9, n: 37.6, e: 127.05, zoom: 15 });
    const delta = await new Promise((r) => sock.once('map:delta', r));
    const target = delta.up.find((u) => u.p?.nickname === '도운');
    const opened = await sock.emitWithAck('room:open', { peerId: target.id });
    const sent = await sock.emitWithAck('msg:send', { roomId: opened.room.id, body: '푸시 알림 시험이에요' });
    ok('상대가 대화를 보냈다', sent.ok === true);
    const notes = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      for (let i = 0; i < 80; i++) {
        const list = await reg.getNotifications();
        if (list.length) return list.map((n) => ({ title: n.title, body: n.body, tag: n.tag, url: n.data?.url }));
        await new Promise((r) => setTimeout(r, 250));
      }
      return [];
    });
    ok('앱을 보지 않을 때 말을 걸면 푸시 알림이 뜬다', notes.length === 1 && notes[0].title === '나래' && notes[0].body === '푸시 알림 시험이에요', JSON.stringify(notes));
    console.log('  알림:', JSON.stringify(notes));
    const badge = await page.evaluate(() => 'setAppBadge' in navigator);
    console.log('  앱 아이콘 개수 표시를 지원하는 브라우저:', badge);
    // 전화도 알림으로 온다
    // (전화는 서로 말한 뒤에만 걸 수 있으므로 받는 쪽도 다른 연결로 한마디 한다)
    const mine = io(local, { auth: { token: await tokenOf(page) }, transports: ['websocket'] });
    await new Promise((r) => mine.once('init', r));
    await mine.emitWithAck('msg:send', { roomId: opened.room.id, body: '네, 잘 왔어요' });
    mine.close();
    await new Promise((r) => setTimeout(r, 800)); // 화면을 보고 있던 연결이 사라진 것을 서버가 알 때까지
    const invited = await sock.emitWithAck('call:invite', { peerId: target.id, kind: 'audio' });
    const callNotes = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      for (let i = 0; i < 80; i++) {
        const list = (await reg.getNotifications()).filter((n) => String(n.tag).startsWith('call:'));
        if (list.length) return list.map((n) => ({ title: n.title, body: n.body, tag: n.tag, sticky: n.requireInteraction }));
        await new Promise((r) => setTimeout(r, 250));
      }
      return [];
    });
    ok('앱을 보지 않을 때 전화가 오면 푸시 알림이 뜬다', invited.ok === true && callNotes.length === 1 && callNotes[0].title === '나래', JSON.stringify(callNotes));
    console.log('  전화 알림:', JSON.stringify(callNotes));
    sock.emit('call:end', { callId: invited.callId });
    sock.close();
  }
} catch (e) { ok('실행', false, String(e?.message ?? e).slice(0, 300)); }
await ctx.close();
server.child.kill();
const code = finish();
setTimeout(() => {
  cleanup();
  process.exit(code);
}, 1500);
