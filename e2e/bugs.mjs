// 화면 검사 3: 한 번 났던 문제가 다시 나지 않는지 본다. 뒤로 가기, 끊김, 동시에 건 전화, 로그아웃 뒤처리, 읽음, 자판, 위치 권한, 탈퇴.
import path from 'node:path';
import fs from 'node:fs';
import { io } from 'socket.io-client';
import { SHOTS, build, cleanup, enterCode, join, launch, openPhone, reporter, startServer, tokenOf } from './common.mjs';

fs.mkdirSync(SHOTS, { recursive: true });
build();
const server = await startServer(3120);
const { ok, finish } = reporter();
const browser = await launch();
const errors = [];
const HERE = [37.5665, 126.978];
const shot = (page, file) => page.screenshot({ path: path.join(SHOTS, file) });
const phone = (name) => openPhone(browser, server.base, name, ...HERE, errors);
const tab = (page, n) => page.locator('.tabbar button').nth(n).tap();
const seen = (loc, ms = 8000) => loc.first().waitFor({ timeout: ms }).then(() => true, () => false);
const gone = (page, sel, ms = 8000) => page.waitForSelector(sel, { state: 'detached', timeout: ms }).then(() => true, () => false);
const say = async (page, text) => {
  await page.fill('.composer textarea', text);
  await page.tap('.send');
};
const back = async (page) => {
  await page.evaluate(() => history.back());
  await page.waitForTimeout(350);
};
const hide = (page, hidden) =>
  page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { get: () => (h ? 'hidden' : 'visible'), configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
/** 화면 없이 그 계정으로 붙는다 */
async function wire(page) {
  const s = io(server.base, { auth: { token: await tokenOf(page) }, transports: ['websocket'], forceNew: true });
  const init = await new Promise((r) => s.once('init', r));
  return { s, init, ask: (e, d = {}) => s.emitWithAck(e, d) };
}

try {
  const a = await phone('A');
  await join(a, '010-7777-0001', '가온');
  const b = await phone('B');
  await join(b, '010-7777-0002', '바다');
  const wa = await wire(a);
  const wb = await wire(b);
  const idA = wa.init.me.id;
  const idB = wb.init.me.id;
  const roomId = (await wa.ask('room:open', { peerId: idB })).room.id;
  await wa.ask('msg:send', { roomId, body: '안녕하세요' });
  await wb.ask('msg:send', { roomId, body: '반가워요' });
  const openRoom = async (page, name) => {
    await tab(page, 1);
    await page.locator('.rows .row', { hasText: name }).tap();
    await page.waitForSelector('.room');
  };

  // ── 뒤로 가기
  await openRoom(a, '바다');
  await seen(a.locator('.bubble', { hasText: '반가워요' }));
  await a.tap('.room-peer');
  await a.waitForSelector('.profile-sheet');
  await a.waitForTimeout(200);
  await back(a);
  ok('뒤로 가기를 누르면 맨 위의 창부터 닫힌다', (await a.locator('.profile-sheet').count()) === 0 && (await a.locator('.room').count()) === 1);
  await a.tap('.room-head [aria-label="더 보기"]');
  await a.waitForTimeout(150);
  await back(a);
  ok('대화방의 메뉴도 뒤로 가기로 닫힌다', (await a.locator('.menu').count()) === 0 && (await a.locator('.room').count()) === 1);
  await back(a);
  ok('한 번 더 누르면 대화방에서 나온다', (await a.locator('.room').count()) === 0 && (await a.locator('.tabbar').count()) === 1);
  await openRoom(a, '바다');
  await a.tap('[aria-label="뒤로"]');
  await a.waitForTimeout(500);
  ok('화면의 단추로 닫으면 쌓아 둔 방문 기록도 함께 줄어든다', await a.evaluate(() => (history.state?.depth ?? 0) === 0));

  // ── 이모티콘 창이 열려도 마지막 대화가 보인다
  for (let i = 0; i < 25; i++) {
    const r = await wb.ask('msg:send', { roomId, body: `길게 쌓인 이야기 ${i + 1}` });
    if (!r.ok) { await new Promise((x) => setTimeout(x, 1200)); i--; }
  }
  await openRoom(a, '바다');
  await seen(a.locator('.bubble', { hasText: '이야기 25' }));
  await a.waitForTimeout(300);
  await a.tap('[aria-label="이모티콘"]');
  await a.waitForTimeout(400);
  const below = await a.locator('.room-list').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  ok('아래쪽 창이 열려 목록이 짧아져도 마지막 대화가 보인다', below < 4, String(below));
  await a.setViewportSize({ width: 390, height: 520 });
  await a.waitForTimeout(400);
  const below2 = await a.locator('.room-list').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  ok('자판이 올라와 화면이 낮아져도 마지막 대화가 보인다', below2 < 4, String(below2));
  await a.setViewportSize({ width: 390, height: 844 });
  await back(a);

  // ── 화면을 꺼 두었을 때는 읽은 것이 아니다
  const unreadOfA = async () => {
    const w = await wire(a);
    w.s.close();
    return w.init.rooms.find((r) => r.id === roomId).unread;
  };
  await a.waitForTimeout(300);
  await hide(a, true);
  await wb.ask('msg:send', { roomId, body: '화면 꺼진 동안 온 말' });
  await a.context().setOffline(true);
  await a.waitForTimeout(1200);
  await a.context().setOffline(false);
  await a.waitForTimeout(3000);
  ok('화면을 꺼 둔 채 다시 이어져도 읽음이 되지 않는다', (await unreadOfA()) === 1, String(await unreadOfA()));
  await hide(a, false);
  await a.waitForTimeout(500);
  ok('화면으로 돌아오면 읽음이 된다', (await unreadOfA()) === 0);

  // ── 서로 동시에 전화를 건다
  await openRoom(b, '가온');
  await a.waitForTimeout(300);
  for (const p of [a, b]) {
    await p.evaluate(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.gum = real;
      navigator.mediaDevices.getUserMedia = async (c) => {
        await new Promise((r) => setTimeout(r, window.gumWait ?? 0));
        return real(c);
      };
    });
  }
  await b.evaluate(() => (window.gumWait = 1500));
  await b.locator('.room-head [aria-label="음성통화"]').tap();
  await a.locator('.room-head [aria-label="음성통화"]').tap();
  const both = (await seen(a.locator('.call-active'), 15000)) && (await seen(b.locator('.call-active'), 15000));
  ok('서로 동시에 전화를 걸면 바로 이어진다', both);
  await a.waitForTimeout(400);
  await back(a);
  ok('통화 중에는 뒤로 가기로 끊기지 않는다', (await a.locator('.call-active').count()) === 1);
  await a.tap('.call-btn.decline');
  ok('한쪽이 끊으면 둘 다 끝난다', (await gone(a, '.call')) && (await gone(b, '.call')));

  // ── 수락을 두 번 누르기
  await b.evaluate(() => (window.gumWait = 700));
  const pcs = await b.evaluate(() => {
    window.pcs = 0;
    const Real = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Real {
      constructor(...x) { super(...x); window.pcs++; }
    };
    return window.pcs;
  });
  await a.locator('.room-head [aria-label="음성통화"]').tap();
  await b.waitForSelector('.call-btn.accept');
  await b.evaluate(() => { const x = document.querySelector('.call-btn.accept'); x.click(); x.click(); });
  ok('수락을 거듭 눌러도 통화가 하나만 이어진다', (await seen(b.locator('.call-active'), 15000)) && (await b.evaluate(() => window.pcs)) === pcs + 1);
  await b.evaluate(() => (window.gumWait = 0));

  // ── 통화 중에 다른 기기에서 로그아웃당하면
  await b.evaluate(() => {
    window.tracks = [];
    const real = window.gum;
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await real(c); window.tracks.push(...s.getTracks()); return s; };
  });
  await b.tap('.call-btn.decline');
  await gone(b, '.call');
  await b.locator('.room-head [aria-label="음성통화"]').tap();
  await a.tap('.call-btn.accept');
  await b.waitForSelector('.call-active', { timeout: 15000 });
  const others = (await wb.ask('device:list')).devices;
  const page = others.find((d) => d.current); // 화면 없는 연결도 같은 로그인을 쓴다
  ok('시험 준비: 기기 하나', others.length === 1 && !!page);
  const b2 = await phone('B2');
  await enterCode(b2, '010-7777-0002');
  await b2.waitForSelector('.tabbar', { timeout: 15000 });
  const wb2 = await wire(b2);
  const refused = await wb2.ask('device:remove', { others: true });
  ok('방금 들어온 기기는 쓰던 기기를 내보낼 수 없다', refused.code === 'new_device', JSON.stringify(refused));
  await b.evaluate(() => localStorage.setItem('locchat.outbox', '{}'));
  await b.evaluate(() => fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
  ok('로그인이 지워지면 처음 화면으로 간다', await seen(b.locator('#phone'), 12000));
  ok('통화와 마이크, 남은 글까지 함께 치운다', (await b.locator('.call').count()) === 0 && (await b.evaluate(() => window.tracks.every((t) => t.readyState === 'ended') && !localStorage.getItem('locchat.outbox'))));
  ok('상대의 통화도 끝난다', await gone(a, '.call', 40000));
  wb.s.close();

  // ── 서버가 연결을 끊어도 스스로 다시 붙는다
  await tab(b2, 3);
  server.child.kill();
  await a.waitForTimeout(1500);
  const again = await startServer(3120);
  server.child = again.child;
  await openRoom(b2, '가온').catch(() => {});
  ok('서버를 껐다 켜도 새로 고치지 않고 다시 이어진다', await b2.waitForFunction(() => !/다시 연결/.test(document.querySelector('.room-peer small')?.textContent ?? '다시 연결'), null, { timeout: 20000 }).then(() => true, () => false));
  await say(b2, '다시 이어졌어요');
  ok('다시 이어진 뒤에 보낸 글이 상대에게 간다', await seen(a.locator('.bubble', { hasText: '다시 이어졌어요' }), 15000));

  // ── 사진을 받다가 연결 때문에 실패했을 때
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await a.route('**/uploads/chat/**', (r) => r.abort());
  await b2.setInputFiles('.composer input[type=file]', { name: 'p.png', mimeType: 'image/png', buffer: png });
  const failed = a.locator('button.bubble.deleted', { hasText: '다시 받기' });
  ok('사진을 받지 못하면 사라졌다고 하지 않고 다시 받게 한다', await seen(failed, 10000));
  await a.unroute('**/uploads/chat/**');
  await failed.tap();
  ok('눌러서 다시 받을 수 있다', await seen(a.locator('.photo-bubble img')));

  // ── 꼭 읽어야 하는 알림
  await a.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.click()));
  const c = await phone('C');
  await enterCode(c, '010-7777-0001');
  await c.waitForSelector('.tabbar', { timeout: 15000 });
  await seen(a.locator('.toast', { hasText: '새 기기' }));
  await back(a);
  for (let i = 0; i < 4; i++) await say(b2, `알림 ${i}`);
  await seen(a.locator('.toast-message'));
  ok('보안 알림이 새 메시지 알림에 밀려 사라지지 않는다', (await a.locator('.toast', { hasText: '새 기기' }).count()) === 1);
  await a.locator('.toast', { hasText: '새 기기' }).locator('button', { hasText: '닫기' }).tap();

  // ── 위치 권한을 끄면
  await tab(a, 0);
  await back(b2);
  await tab(b2, 0);
  const pin = b2.locator('.pin', { has: b2.locator('.pin-card b', { hasText: '가온' }) });
  ok('시험 준비: 지도에 상대가 보인다', await seen(pin));
  await c.close();
  await a.evaluate(() => {
    window.denied = 0;
    const deny = (_ok, no) => { window.denied++; setTimeout(() => no({ code: 1, PERMISSION_DENIED: 1, message: '' }), 0); return 1; };
    navigator.geolocation.watchPosition = deny;
    navigator.geolocation.getCurrentPosition = deny;
    const now = Date.now;
    Date.now = () => now() + 120_000; // 위치를 확인한 지 2분이 지났다
  });
  ok('위치 권한을 끄면 상대의 지도에서 내려간다', await pin.waitFor({ state: 'detached', timeout: 25000 }).then(() => true, () => false), JSON.stringify([await a.evaluate(() => [window.denied, document.visibilityState, !!document.querySelector('.me-dot')]), await b2.locator('.pin').allInnerTexts()]));

  ok('내 지도에서도 예전 자리가 지워진다', await gone(a, '.me-dot'));

  // ── 로그아웃하면 다음 사람에게 남지 않는다
  await tab(b2, 3);
  await b2.locator('.account .chip').scrollIntoViewIfNeeded();
  await b2.locator('.account .chip').tap();
  await b2.tap('.dialog .btn.primary');
  ok('로그아웃하면 처음 화면으로 간다', await seen(b2.locator('#phone')));
  ok('로그아웃한 화면에 알림이 남지 않는다', (await b2.locator('.toast').count()) === 0);

  // ── 탈퇴: 2단계 비밀번호를 정했으면 물어본다
  const d = await phone('D');
  await join(d, '010-7777-0003', '라온');
  const wd = await wire(d);
  await wd.ask('pin:set', { pin: '739154' });
  await d.waitForTimeout(300);
  await tab(d, 3);
  await d.locator('.link.danger.center').tap();
  await d.locator('.sheet .pin-input').fill('111222');
  await d.locator('.sheet .btn.danger').tap();
  ok('탈퇴할 때 비밀번호가 틀리면 까닭을 알려 준다', await seen(d.locator('.sheet .field-error', { hasText: '맞지 않아요' })));
  await d.waitForTimeout(300);
  await shot(d, '50-탈퇴-비밀번호.png');
  // 초기화를 부탁받은 상태를 만들어 취소해 본다
  const post = async (p, body) => (await fetch(server.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const s = await post('/api/auth/request', { phone: '01077770003' });
  const v = await post('/api/auth/verify', { phone: '01077770003', code: s.devCode, requestId: s.requestId });
  await post('/api/auth/pin-reset', { ticket: v.pinTicket });
  await d.reload();
  await d.waitForSelector('.tabbar', { timeout: 15000 });
  ok('다시 열면 초기화 예정을 알려 준다', await seen(d.locator('.toast', { hasText: '풀려요' })));
  await d.locator('.toast', { hasText: '풀려요' }).locator('button', { hasText: '닫기' }).tap();
  await tab(d, 3);
  await d.locator('.devices-entry').first().scrollIntoViewIfNeeded();
  await d.locator('.devices-entry').first().tap();
  await d.waitForSelector('.pin-reset');
  await d.waitForTimeout(350);
  await shot(d, '51-초기화-취소.png');
  await d.tap('.pin-reset .btn');
  ok('초기화를 취소할 수 있다', await seen(d.locator('.toast', { hasText: '초기화를 취소했어요' })));
  wd.s.close();
  await d.locator('.link.danger.center').scrollIntoViewIfNeeded();
  await d.locator('.link.danger.center').tap();
  await d.locator('.sheet .pin-input').fill('739154');
  await d.locator('.sheet .btn.danger').tap();
  ok('비밀번호가 맞으면 탈퇴된다', await seen(d.locator('#phone')));

  // ── 엉뚱한 주소
  const e = await browser.newPage();
  await e.goto(`${server.base}/?legal=constructor`);
  ok('주소에 엉뚱한 값을 넣어도 화면이 열린다', await seen(e.locator('#phone')));
  void idA;
} catch (e) {
  ok('시나리오 실행', false, String(e?.stack ?? e).slice(0, 900));
  for (const [i, ctx] of browser.contexts().entries()) await shot(ctx.pages()[0], `실패-${i}.png`).catch(() => {});
} finally {
  await browser.close();
  server.child.kill();
}
const odd = [...new Set(errors)].filter((e) => !/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_REFUSED|ERR_FAILED|WebSocket/.test(e));
if (odd.length) console.log('브라우저 오류:\n' + odd.slice(0, 12).join('\n'));
const code = finish();
setTimeout(() => {
  cleanup();
  process.exit(code);
}, 1500);
