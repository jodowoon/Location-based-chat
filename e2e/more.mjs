// 화면 검사 2: 나중에 더한 기능들. 위치 공개 범위, 답장·공감·삭제, 음성, 끊김과 다시 보내기, 통화 재연결, 주변 목록, 동네 대화방, 기기 관리.
import fs from 'node:fs';
import path from 'node:path';
import { PIN, SHOTS, build, cleanup, enterCode, join, launch, openAdmin, openPhone, reporter, startServer, tokenOf } from './common.mjs';

fs.mkdirSync(SHOTS, { recursive: true });
build();
const server = await startServer(3110, { ADMIN_PHONES: '010-6666-0009' });
const { ok, finish } = reporter();
const browser = await launch();
const errors = [];
const shot = (page, file) => page.screenshot({ path: path.join(SHOTS, file) });
const phone = (name, lat, lng) => openPhone(browser, server.base, name, lat, lng, errors);
const tab = (page, n) => page.locator('.tabbar button').nth(n).tap();
const say = async (page, text) => {
  await page.fill('.composer textarea', text);
  await page.tap('.send');
};
const bubble = (page, text) => page.locator('.msg', { has: page.locator('.bubble', { hasText: text }) }).last();
const gone = (page, sel, ms = 6000) => page.waitForSelector(sel, { state: 'detached', timeout: ms }).then(() => true, () => false);
const seen = (loc, ms = 6000) => loc.first().waitFor({ timeout: ms }).then(() => true, () => false);
const pinOf = (page, name) => page.locator('.pin', { has: page.locator('.pin-card b', { hasText: name }) });
/** 말풍선을 0.6초 누르고 있는다 */
async function hold(page, loc) {
  const target = loc.locator('.bubble, .photo-bubble').first();
  await target.scrollIntoViewIfNeeded();
  const b = await target.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const at = [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at });
  await page.waitForTimeout(620);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForSelector('.msg-sheet');
  await page.waitForTimeout(320);
}
const offline = (page, off) => page.context().setOffline(off);

try {
  const a = await phone('A', 37.5665, 126.978);
  await join(a, '010-6666-0001', '도운');
  const b = await phone('B', 37.5668, 126.9783);
  await join(b, '010-6666-0002', '나래');
  await b.locator('.map-chips button').first().waitFor();

  // ── 관심사·상태
  await tab(a, 3);
  await a.locator('.field input').nth(2).fill('커피 마시는 중');
  for (const t of ['커피', '산책', '사진', '영화', '독서']) await a.locator('.tag-picker button', { hasText: t }).first().tap();
  await a.locator('.tag-picker button', { hasText: '게임' }).tap();
  ok('관심사는 다섯 개까지만 골라진다', (await a.locator('.tag-picker .on').count()) === 5 && /5개까지/.test(await a.locator('.toast').last().innerText()));
  await a.tap('.profile-edit .btn.primary');
  await a.waitForTimeout(600);
  await shot(a, '30-내정보-관심사.png');
  await pinOf(b, '도운').first().waitFor({ timeout: 8000 });
  ok('상태가 상대 지도에 보인다', await seen(b.locator('.pin-card i', { hasText: '커피 마시는 중' })));
  await b.locator('.map-chips button').nth(2).tap();
  await b.locator('.sheet .tag-picker button', { hasText: '게임' }).tap();
  await b.waitForTimeout(300);
  await shot(b, '31-관심사-거르기.png');
  await b.locator('.sheet-actions .btn.primary').tap();
  ok('다른 관심사로 거르면 지도에서 빠진다', await gone(b, '.map .pin'));
  await b.locator('.map-chips button').nth(2).tap();
  await b.locator('.sheet-actions .btn.ghost').tap();
  await b.locator('.sheet-actions .btn.primary').tap();
  ok('모두 보기로 바꾸면 다시 보인다', await seen(pinOf(b, '도운')));

  // ── 내 주변
  await b.locator('.map-chips button').nth(1).tap();
  ok('내 주변 목록에 가까운 사람이 거리와 함께 나온다', (await seen(b.locator('.people .row', { hasText: '도운' }))) && /\d+m/.test(await b.locator('.people .row').first().innerText()));
  await b.waitForTimeout(300);
  await shot(b, '32-내주변.png');
  await b.locator('.people .row', { hasText: '도운' }).tap();
  await b.waitForSelector('.profile-sheet .tag-list');
  await b.waitForTimeout(400);
  ok('프로필에 상태와 관심사가 보인다', /커피 마시는 중/.test(await b.locator('.status-bubble').innerText()) && (await b.locator('.profile-sheet .tag-list li').count()) === 5);
  await shot(b, '33-프로필-상태관심사.png');
  await b.tap('.profile-sheet .btn.primary');
  await b.waitForSelector('.room');

  // ── 대화: 링크, 공감, 답장, 복사, 삭제
  await say(b, '여기 어때요? https://example.com/cafe?id=1. 가 봤어요');
  await tab(a, 1);
  await a.locator('.rows .row', { hasText: '나래' }).tap();
  const link = a.locator('.bubble a');
  ok('주소는 눌러서 열 수 있는 링크가 된다', (await seen(link)) && (await link.getAttribute('href')) === 'https://example.com/cafe?id=1' && /noopener/.test(await link.getAttribute('rel')));
  await hold(a, bubble(a, '여기 어때요'));
  await shot(a, '34-메시지-메뉴.png');
  ok('남의 메시지에는 삭제가 없다', (await a.locator('.sheet-menu button', { hasText: '삭제' }).count()) === 0);
  await a.locator('.react-row button').first().tap();
  ok('공감이 상대에게 바로 보인다', await seen(b.locator('.reactions button')));
  await hold(a, bubble(a, '여기 어때요'));
  await a.locator('.sheet-menu button', { hasText: '복사' }).tap();
  await a.waitForTimeout(300);
  ok('메시지를 복사할 수 있다', /여기 어때요/.test(await a.evaluate(() => navigator.clipboard.readText())));
  await hold(a, bubble(a, '여기 어때요'));
  await a.locator('.sheet-menu button', { hasText: '답장' }).tap();
  await a.waitForSelector('.reply-bar');
  await say(a, '좋아 보여요');
  ok('답장에 원래 메시지가 함께 보인다', await seen(b.locator('.quote', { hasText: '여기 어때요' })));
  await say(a, '잘못 보낸 말');
  await seen(bubble(b, '잘못 보낸 말'));
  await hold(a, bubble(a, '잘못 보낸 말'));
  await a.locator('.sheet-menu button', { hasText: '삭제' }).tap();
  await a.tap('.dialog .btn.danger');
  ok('보낸 메시지를 삭제하면 상대에게서도 지워진다', (await seen(b.locator('.bubble.deleted'))) && (await b.locator('.bubble', { hasText: '잘못 보낸 말' }).count()) === 0);

  // ── 음성
  await a.locator('.send.mic').tap();
  await a.waitForSelector('.recorder .rec-state.on');
  await a.waitForTimeout(2300);
  await shot(a, '35-음성-녹음.png');
  await a.tap('.recorder .send');
  const voice = b.locator('.bubble.voice button:not(:disabled)');
  ok('음성 메시지를 녹음해 보낼 수 있다', await seen(voice, 8000));
  await voice.tap();
  ok('받은 음성을 들을 수 있다', await b.waitForFunction(() => { const x = document.querySelector('.bubble.voice audio'); return x && x.currentTime > 0.2; }, null, { timeout: 5000 }).then(() => true, () => false));
  await a.locator('.send.mic').tap();
  await a.waitForSelector('.recorder .rec-state.on');
  await a.tap('[aria-label="녹음 취소"]');
  await a.waitForTimeout(400);
  ok('녹음을 취소하면 보내지 않는다', (await a.locator('.bubble.voice').count()) === 1 && (await a.locator('.recorder').count()) === 0);

  // ── 받은 사진: 열쇠가 있어야 열린다
  const pic = await a.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 900; c.height = 600;
    const g = c.getContext('2d'); g.fillStyle = '#8b74f0'; g.fillRect(0, 0, 900, 600); g.fillStyle = '#ffd9a0'; g.beginPath(); g.arc(640, 220, 90, 0, 7); g.fill();
    return c.toDataURL('image/png').split(',')[1];
  });
  const paths = [];
  b.on('request', (r) => r.url().includes('/uploads/chat/') && paths.push(r.url()));
  await a.setInputFiles('.composer input[type=file]', { name: 'p.png', mimeType: 'image/png', buffer: Buffer.from(pic, 'base64') });
  ok('상대는 받은 사진을 볼 수 있다', await b.waitForFunction(() => { const i = document.querySelector('.photo-bubble img'); return i && i.naturalWidth > 0 && i.src.startsWith('blob:'); }, null, { timeout: 8000 }).then(() => true, () => false));
  ok('사진 주소만 알아서는 열 수 없다', paths.length > 0 && (await fetch(paths[0])).status === 401, String(paths.length));

  // ── 끊김과 다시 보내기
  await offline(a, true);
  await a.waitForFunction(() => document.querySelector('.room-peer small').textContent.includes('다시 연결'), null, { timeout: 60000 }).catch(() => {});
  await say(a, '끊긴 동안 쓴 말');
  await say(a, '그다음 말');
  await a.waitForTimeout(500);
  await shot(a, '36-연결끊김.png');
  ok('끊긴 동안 쓴 메시지는 사라지지 않고 기다린다', (await a.locator('.msg.pending, .msg.failed').count()) === 2);
  await offline(a, false);
  await a.reload();
  await a.waitForSelector('.tabbar', { timeout: 15000 });
  await seen(bubble(b, '그다음 말'), 15000);
  const texts = (await b.locator('.msg:not(.mine) .bubble').allInnerTexts()).filter((t) => /끊긴 동안|그다음/.test(t));
  ok('다시 연결되면 쓴 차례대로 한 번씩만 올라간다(앱을 껐다 켜도)', texts.length === 2 && /끊긴 동안/.test(texts[0]) && /그다음/.test(texts[1]), JSON.stringify(texts));

  // ── 통화 중 끊김, 카메라 전환
  await a.locator('.tabbar button').nth(1).tap();
  await a.locator('.rows .row', { hasText: '나래' }).tap();
  await a.waitForSelector('.room');
  await a.locator('button[aria-label="영상통화"]').tap();
  await b.tap('.call-btn.accept');
  await a.waitForSelector('.call-active', { timeout: 15000 });
  await b.waitForSelector('.call-active', { timeout: 15000 });
  const flip = a.locator('.call-btn', { hasText: '카메라 전환' });
  await seen(flip);
  await a.waitForTimeout(600);
  await shot(a, '37-통화-카메라전환.png');
  await flip.tap();
  ok('통화 중에 앞뒤 카메라를 바꿀 수 있다', (await seen(a.locator('.call-local.rear'))) && (await a.locator('.call-active').count()) === 1);
  await a.waitForTimeout(800);
  // 서버와의 연결만 끊었다가 되살린다
  const drop = () => a.evaluate(() => new Promise((r) => { window.dispatchEvent(new Event('offline')); setTimeout(r, 50); }));
  await drop();
  await offline(a, true);
  await a.waitForTimeout(1500);
  await offline(a, false);
  await a.waitForTimeout(6000);
  const moving = await b.evaluate(async () => { const v = document.querySelector('.call-remote'); const t = v.currentTime; await new Promise((r) => setTimeout(r, 900)); return v.currentTime > t; });
  ok('통화 중에 잠깐 끊겨도 통화가 이어진다', (await a.locator('.call-active').count()) === 1 && (await b.locator('.call-active').count()) === 1 && moving);
  ok('다시 이어지면 "다시 연결하는 중"이 사라진다', !/다시 연결/.test((await a.locator('.call-who p').innerText()) + (await b.locator('.call-who p').innerText())), await b.locator('.call-who p').innerText());
  await a.tap('.call-btn.decline');
  await gone(b, '.call');
  await a.locator('button[aria-label="영상통화"]').tap();
  await b.tap('.call-btn.accept');
  await b.waitForSelector('.call-active', { timeout: 15000 });
  await a.reload();
  ok('앱을 닫으면 상대의 통화도 바로 끝난다', await gone(b, '.call'));

  // ── 지난 대화, 알림 끄기
  await a.waitForSelector('.tabbar', { timeout: 15000 });
  const many = await tokenOf(a);
  ok('로그인 열쇠는 화면의 코드가 읽을 수 없다', /^[0-9a-f]{64}$/.test(many) && !(await a.evaluate(() => document.cookie + JSON.stringify(localStorage))).includes(many));
  const { io } = await import('socket.io-client');
  const bot = io(server.base, { auth: { token: many }, transports: ['websocket'] });
  const init = await new Promise((r) => bot.once('init', r));
  const roomId = init.rooms[0].id;
  for (let i = 0; i < 75; i++) {
    const r = await bot.emitWithAck('msg:send', { roomId, body: `지난 이야기 ${i + 1}` });
    if (!r.ok) { await new Promise((x) => setTimeout(x, 1500)); i--; }
  }
  bot.close();
  await b.reload();
  await b.waitForSelector('.tabbar', { timeout: 15000 });
  await tab(b, 1);
  await b.locator('.rows .row', { hasText: '도운' }).tap();
  await seen(bubble(b, '지난 이야기 75'));
  const had = await b.locator('.msg').count();
  await b.locator('.room-list').evaluate((el) => (el.scrollTop = 0));
  await b.waitForTimeout(1200);
  const mid = await b.locator('.room-list').evaluate((el) => el.scrollTop);
  ok('위로 올리면 지난 대화를 더 불러오고 보던 자리를 지킨다', (await b.locator('.msg').count()) > had && mid > 200, `${had} → ${await b.locator('.msg').count()}, ${mid}`);
  await b.tap('.room-head [aria-label="더 보기"]');
  await b.locator('.menu button', { hasText: '알림 끄기' }).tap();
  await b.tap('[aria-label="뒤로"]');
  await tab(b, 0);
  await b.waitForTimeout(3500);
  await tab(a, 1);
  await a.locator('.rows .row', { hasText: '나래' }).tap();
  await say(a, '조용히 보내기');
  await b.waitForTimeout(900);
  ok('알림을 끈 대화방은 알림 띠가 뜨지 않고 개수만 쌓인다', (await b.locator('.toast-message').count()) === 0 && (await b.locator('.tabbar .badge').count()) === 1);
  await a.tap('[aria-label="뒤로"]');

  // ── 동네 대화방
  await tab(a, 0);
  await a.locator('.map-chips button').nth(1).tap();
  await a.locator('.sheet .seg button').nth(1).tap();
  await a.fill('.new-group input', '시청 앞 산책');
  await a.waitForTimeout(300);
  await a.tap('.new-group .btn');
  await a.waitForSelector('.room');
  ok('동네 대화방을 만들면 바로 들어간다', /시청 앞 산책/.test(await a.locator('.room-peer').innerText()));
  await b.locator('.map-chips button').nth(1).tap();
  await b.locator('.sheet .seg button').nth(1).tap();
  await seen(b.locator('.groups .row', { hasText: '시청 앞 산책' }));
  await b.waitForTimeout(300);
  await shot(b, '38-동네대화방-목록.png');
  await b.locator('.groups .chip').first().tap();
  await b.waitForSelector('.room');
  await say(b, '저도 산책 좋아해요');
  await say(a, '반가워요! 광장에서 봐요');
  ok('단체방에서는 보낸 사람 이름이 보인다', (await seen(a.locator('.msg-name', { hasText: '나래' }))) && (await seen(a.locator('.room-notice', { hasText: '나래 님이 들어왔어요' }))));
  ok('단체방에는 통화 단추가 없다', (await a.locator('.room-head [aria-label="음성통화"]').count()) === 0);
  await a.waitForTimeout(400);
  await shot(a, '39-동네대화방.png');
  await a.tap('.room-peer');
  await a.locator('.members .chip').waitFor();
  await a.waitForTimeout(300);
  await shot(a, '40-들어온사람.png');
  await a.locator('.members .chip').tap();
  await a.tap('.dialog .btn.danger');
  ok('방장이 내보내면 상대는 방에서 나오고 이유를 안다', (await gone(b, '.room')) && /나오게 됐어요/.test(await b.locator('.toast').last().innerText()));
  await a.locator('.sheet').waitFor();
  await a.touchscreen.tap(195, 60);
  await a.tap('[aria-label="뒤로"]');

  // ── 위치 공개 범위
  await a.locator('.map-chips button').first().tap();
  await a.waitForTimeout(400);
  await shot(a, '41-위치공개범위.png');
  await seen(pinOf(b, '도운'));
  await a.locator('.picks button').nth(1).tap();
  ok('친구에게만 공개하면 친구가 아닌 사람의 지도에서 사라진다', await gone(b, '.map .pin'));
  ok('지도에 지금 공개 범위가 보인다', /친구에게만 공개/.test(await a.locator('.map-chips button').first().innerText()));
  await a.waitForTimeout(400);
  await shot(a, '42-친구에게만.png');
  await b.locator('.tabbar button').nth(1).tap();
  await b.locator('.rows .row', { hasText: '도운' }).tap();
  await b.tap('.friend-bar .chip');
  await tab(a, 2);
  await a.locator('.row .chip', { hasText: '수락' }).tap();
  await b.waitForSelector('.room-head .tag');
  await b.tap('[aria-label="뒤로"]');
  await tab(b, 0);
  ok('친구가 되면 지도에 다시 보인다', await seen(pinOf(b, '도운'), 8000));
  await tab(a, 3);
  await a.locator('.visibility-card').scrollIntoViewIfNeeded();
  await a.waitForTimeout(300);
  await shot(a, '43-내정보-공개범위.png');
  await a.locator('.picks button').nth(2).tap();
  ok('비공개로 바꾸면 친구에게도 보이지 않는다', await gone(b, '.map .pin'));
  await a.reload();
  await a.waitForSelector('.tabbar', { timeout: 15000 });
  await a.waitForTimeout(2500);
  ok('다시 열어도 비공개가 그대로다', (await b.locator('.map .pin').count()) === 0 && /비공개/.test(await a.locator('.map-chips button').first().innerText()));
  await a.locator('.map-chips button').first().tap();
  await a.locator('.picks button').first().tap();
  ok('모두에게 공개로 되돌리면 다시 보인다', await seen(pinOf(b, '도운'), 8000));

  // ── 알림 설정과 기기 관리
  await tab(a, 3);
  await a.locator('.switches input[role=switch]').nth(1).tap();
  await a.locator('.switches input[role=switch]').nth(2).tap();
  await a.waitForSelector('.quiet-times');
  await a.locator('.quiet-times input').first().fill('22:30');
  await a.waitForTimeout(600);
  await a.locator('.switches').scrollIntoViewIfNeeded();
  await shot(a, '44-알림설정.png');
  await a.reload();
  await a.waitForSelector('.tabbar', { timeout: 15000 });
  await tab(a, 3);
  ok('알림 내용 숨기기와 방해 금지 시간이 저장된다', !(await a.locator('.switches input[role=switch]').nth(1).isChecked()) && (await a.locator('.quiet-times input').first().inputValue()) === '22:30');
  const a2 = await phone('A2', 37.5665, 126.978);
  await enterCode(a2, '010-6666-0001');
  await a2.waitForSelector('.tabbar', { timeout: 15000 });
  await a.locator('.devices-entry', { hasText: '로그인한 기기' }).tap();
  await a.waitForSelector('.devices .chip');
  await a.waitForTimeout(300);
  await shot(a, '45-로그인기기.png');
  await a.locator('.devices .chip').first().tap();
  ok('다른 기기를 로그아웃시키면 그 기기는 처음 화면으로 간다', await seen(a2.locator('#phone')));
  ok('내 기기는 그대로 쓸 수 있다', await a.waitForFunction(() => document.querySelectorAll('.devices .row').length === 1, null, { timeout: 5000 }).then(() => true, () => false));
  await a.touchscreen.tap(195, 60);

  // ── 화면 오류 수집
  await b.evaluate(() => setTimeout(() => { throw new Error('시험으로 낸 오류'); }, 0));
  const c = await phone('C', 37.6, 127.1);
  await join(c, '010-6666-0009', '운영자');
  await tab(c, 3);
  await openAdmin(c, server);
  await c.locator('.admin-tabs button', { hasText: '오류' }).tap();
  ok('사용자 화면에서 난 오류를 운영자가 볼 수 있다', await seen(c.locator('.error-list li', { hasText: '시험으로 낸 오류' })));
  await c.waitForTimeout(300);
  await shot(c, '46-운영자-오류.png');
  await c.locator('.error-list li', { hasText: '시험으로 낸 오류' }).locator('.chip').tap();
  ok('확인한 오류를 지울 수 있다', await gone(c, '.error-list li:has-text("시험으로 낸 오류")'));

  // ── 2단계 비밀번호: 새 기기에서 같은 번호로 들어오려 한다
  const d = await phone('D', 37.6, 127.1);
  await enterCode(d, '010-6666-0009');
  await d.waitForSelector('#pin');
  await d.waitForTimeout(300);
  await shot(d, '47-2단계-비밀번호.png');
  ok('문자 인증을 마쳐도 2단계 비밀번호를 물어본다', (await d.locator('.tabbar').count()) === 0);
  await d.fill('#pin', '100200');
  ok('틀리면 몇 번 남았는지 알려 준다', await seen(d.locator('.form-error', { hasText: '4번 더' })));
  await d.fill('#pin', PIN);
  await d.waitForSelector('.map .me-dot', { timeout: 15000 });
  ok('맞으면 들어온다', true);
  ok('쓰던 기기에 보안 알림이 뜬다', await seen(c.locator('.toast', { hasText: '새 기기' })));
  await shot(c, '48-보안-알림.png');
  await c.locator('.toast-actions button').first().tap();
  ok('보안 알림에서 로그인한 기기를 바로 볼 수 있다', await seen(c.locator('.devices .row').nth(1)) && (await c.locator('.admin').count()) === 0);
  await c.waitForTimeout(300);
  await c.locator('.scrim').dispatchEvent('click');
  await c.locator('.devices-entry').first().scrollIntoViewIfNeeded();
  await c.locator('.devices-entry').first().tap();
  await c.waitForTimeout(400);
  await shot(c, '49-비밀번호-바꾸기.png');
} catch (e) {
  ok('시나리오 실행', false, String(e?.stack ?? e).slice(0, 700));
  for (const [i, ctx] of browser.contexts().entries()) await shot(ctx.pages()[0], `실패-${i}.png`).catch(() => {});
} finally {
  await browser.close();
  server.child.kill();
}
const odd = [...new Set(errors)].filter((e) => !/시험으로 낸 오류|ERR_INTERNET_DISCONNECTED/.test(e));
if (odd.length) console.log('브라우저 오류:\n' + odd.slice(0, 12).join('\n'));
const code = finish();
setTimeout(() => {
  cleanup();
  process.exit(code);
}, 1500);
