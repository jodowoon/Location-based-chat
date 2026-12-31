// 화면 검사: 화면 없는 Chrome 두세 대로 실제 사용자처럼 가입·지도·대화·통화·운영까지 눌러 본다. npm run e2e
import fs from 'node:fs';
import path from 'node:path';
import { SHOTS as OUT, build, cleanup, launch, openAdmin, reporter, startBots, startServer } from './common.mjs';

fs.mkdirSync(OUT, { recursive: true });
build();
const server = await startServer(3100, { ADMIN_PHONES: '010-5555-0009' });
const BASE = server.base;
const bots = startBots(server, '37.5665,126.9780', '14');
const { ok, finish } = reporter();
const browser = await launch();
const errors = [];
async function phone(name, lat, lng) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    geolocation: { latitude: lat, longitude: lng, accuracy: 12 }, permissions: ['geolocation', 'camera', 'microphone', 'notifications'], locale: 'ko-KR',
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(BASE);
  return page;
}
const shot = (page, file) => page.screenshot({ path: path.join(OUT, file) });
async function verifyPhone(page, phone) {
  await page.fill('#phone', phone);
  await page.tap('.onboarding .btn');
  await page.waitForSelector('.dev-note b');
  const code = await page.locator('.dev-note b').innerText();
  return code;
}
async function signup(page, phone, nickname, shots = false) {
  if (shots) { await page.fill('#phone', phone); await page.waitForTimeout(200); await shot(page, '01-시작-번호입력.png'); }
  const code = await verifyPhone(page, phone);
  if (shots) { await page.waitForTimeout(300); await shot(page, '01b-인증번호.png'); }
  await page.fill('#code', code); // 6자리를 채우면 바로 확인된다
  await page.waitForSelector('#birth');
  if (shots) {
    await page.fill('#birth', `${new Date().getFullYear() - 10}0101`);
    ok('만 14세 미만 생년월일이면 안내가 뜨고 넘어갈 수 없다', /14세 미만/.test(await page.locator('.consent .form-error').innerText()));
    await page.locator('.consent-all input').tap();
    ok('나이가 안 되면 모두 동의해도 버튼이 잠겨 있다', await page.locator('.onboarding .btn').isDisabled());
    await page.locator('.consent-all input').tap();
    await page.fill('#birth', '19950505');
    ok('약관에 동의하기 전에는 넘어갈 수 없다', await page.locator('.onboarding .btn').isDisabled());
    await page.locator('.consent-list li button').nth(2).tap();
    await page.waitForSelector('.legal-body h3', { timeout: 8000 });
    ok('위치기반서비스 약관을 읽을 수 있다', /위치/.test(await page.locator('.legal .room-head h2').innerText()) && (await page.locator('.legal-body h3').count()) >= 9);
    await page.waitForTimeout(300); await shot(page, '17-약관보기.png');
    await page.tap('.legal [aria-label="닫기"]');
  } else await page.fill('#birth', '19950505');
  await page.locator('.consent-all input').tap();
  if (shots) { await page.waitForTimeout(300); await shot(page, '16-약관동의.png'); }
  await page.tap('.onboarding .btn');
  await page.waitForSelector('#nickname');
  await page.fill('#nickname', nickname);
  if (shots) { await page.waitForTimeout(300); await shot(page, '01c-닉네임.png'); }
  await page.tap('.onboarding .btn');
}

try {
  const a = await phone('A', 37.5665, 126.978);
  await a.waitForSelector('.onboarding');
  await a.waitForTimeout(400);
  // 틀린 인증번호
  const realCode = await verifyPhone(a, '010-7777-1234');
  await a.fill('#code', realCode === '000000' ? '111111' : '000000');
  await a.waitForSelector('.form-error');
  ok('틀린 인증번호는 받지 않는다', /맞지 않아요/.test(await a.locator('.form-error').innerText()));
  await a.locator('.onboarding-links button').nth(1).tap();
  await a.fill('#phone', '');
  await signup(a, '010-5555-0001', '도운', true);
  await a.waitForSelector('.map .pin', { timeout: 15000 });
  await a.waitForTimeout(2500);
  ok('지도에 내 위치가 표시된다', await a.locator('.me-dot').count() === 1);
  const pins16 = await a.locator('.map .pin').count();
  ok('확대 상태에서 주변 사람이 보인다', pins16 > 0, String(pins16));
  ok('충분히 확대하면 프로필(이름)이 펼쳐진다', await a.locator('.pin-card').first().isVisible());
  await shot(a, '02-지도-프로필.png');

  // 움직임: 1.5초 사이에 핀 위치가 바뀌는가
  const pos = () => a.evaluate(() => [...document.querySelectorAll('.pin-wrap')].map((e) => e.style.transform).join('|'));
  const p1 = await pos(); await a.waitForTimeout(1600); const p2 = await pos();
  ok('사람들이 지도에서 실시간으로 움직인다', p1 !== p2);

  // 축소: 프로필이 접히고, 더 축소하면 묶음
  await a.tap('[aria-label="축소"]'); await a.tap('[aria-label="축소"]'); await a.waitForTimeout(1200);
  ok('조금 축소하면 프로필이 접히고 사람만 보인다', (await a.locator('.map .pin').count()) > 0 && !(await a.locator('.pin-card').first().isVisible()));
  await shot(a, '03-지도-사람.png');
  for (let i = 0; i < 3; i++) await a.tap('[aria-label="축소"]');
  await a.waitForSelector('.cluster', { timeout: 5000 });
  ok('많이 축소하면 사람 수 묶음으로 바뀐다', (await a.locator('.map .pin').count()) === 0);
  await a.waitForTimeout(800);
  await shot(a, '04-지도-묶음.png');

  // 지역 검색
  await a.fill('.search input', '부산역');
  await a.waitForSelector('.search-results button', { timeout: 12000 }).catch(() => {});
  const found = await a.locator('.search-results button').count();
  ok('다른 지역을 검색할 수 있다', found > 0);
  if (found) {
    await shot(a, '05-검색.png');
    await a.locator('.search-results button').first().tap();
    await a.waitForTimeout(1500);
    const hint = await a.locator('.map-hint').innerText();
    ok('검색한 지역으로 지도가 이동한다', /없어요/.test(hint), hint);
  }
  await a.tap('[aria-label="내 위치로"]');
  await a.waitForSelector('.map .pin', { timeout: 8000 });
  await a.waitForTimeout(1500);

  // 프로필 → 대화
  // 사람들은 돌아다니므로 단추나 화면 끝에 가리지 않은 사람을 고른다
  const findSpot = () => a.evaluate(() => {
    for (const el of document.querySelectorAll('.map .pin')) {
      const b = el.getBoundingClientRect();
      const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
      if (x > 30 && x < 320 && y > 190 && y < 690 && document.elementFromPoint(x, y)?.closest('.pin') === el) return { x, y };
    }
    return null;
  });
  let spot = await findSpot();
  for (let i = 0; i < 20 && !spot; i++) { await a.waitForTimeout(1000); spot = await findSpot(); }
  await a.touchscreen.tap(spot.x, spot.y);
  await a.waitForSelector('.profile-sheet');
  await a.waitForTimeout(500);
  await shot(a, '06-프로필.png');
  await a.tap('.profile-sheet .btn.primary');
  await a.waitForSelector('.room');
  ok('대화 전에는 친구 추가가 잠겨 있다', /서로 한 번씩/.test(await a.locator('.friend-bar').innerText()));
  await a.fill('.composer textarea', '안녕하세요, 근처에 계시네요!');
  await a.tap('.send');
  await a.waitForSelector('.msg:not(.mine) .bubble:not(.typing)', { timeout: 8000 });
  ok('보낸 대화에 상대가 답한다', true);
  await a.waitForSelector('.friend-bar.open', { timeout: 4000 });
  ok('서로 대화가 오가면 친구 추가가 열린다', true);
  await a.waitForTimeout(600);
  await shot(a, '07-대화방.png');

  // 이모티콘, 사진, 부적절한 말
  await a.tap('.composer [aria-label="이모티콘"]');
  await a.locator('.emoji-panel button').nth(3).tap();
  await a.locator('.emoji-panel button').nth(22).tap();
  await a.tap('.send');
  await a.waitForSelector('.msg.mine .bubble.big', { timeout: 5000 });
  ok('이모티콘을 골라 보낼 수 있다(이모티콘만 보내면 크게 보인다)', true);
  const pic = await a.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 1600; c.height = 1200;
    const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 1200); sky.addColorStop(0, '#ffb37a'); sky.addColorStop(0.55, '#c86fd8'); sky.addColorStop(1, '#3b2a8c');
    g.fillStyle = sky; g.fillRect(0, 0, 1600, 1200);
    g.fillStyle = '#fff3d6'; g.beginPath(); g.arc(1150, 420, 130, 0, 7); g.fill();
    g.fillStyle = '#231650'; g.beginPath(); g.moveTo(0, 1200); g.lineTo(0, 860); g.lineTo(380, 620); g.lineTo(700, 880); g.lineTo(1020, 700); g.lineTo(1600, 940); g.lineTo(1600, 1200); g.fill();
    return c.toDataURL('image/png').split(',')[1];
  });
  await a.setInputFiles('.composer input[type=file]', { name: 'sunset.png', mimeType: 'image/png', buffer: Buffer.from(pic, 'base64') });
  await a.waitForSelector('.msg.mine:not(.pending) .photo-bubble img', { timeout: 8000 });
  await a.waitForTimeout(600);
  const photoInfo = await a.evaluate(async () => {
    const img = document.querySelector('.msg.mine .photo-bubble img');
    return { w: img.naturalWidth, src: img.src.slice(0, 23), size: (img.src.length * 3) / 4 };
  });
  ok('사진을 보내면 줄어든 크기로 대화에 올라간다', photoInfo.w > 0 && photoInfo.w <= 1280 && photoInfo.src.startsWith('data:image/jpeg') && photoInfo.size < 480000, JSON.stringify(photoInfo));
  await a.fill('.composer textarea', '아 씨발 깜짝이야');
  await a.tap('.send');
  await a.waitForSelector('.msg-why', { timeout: 5000 });
  ok('친구가 아닌 사람에게 욕설을 보내면 보내지지 않고 까닭을 알려 준다', /쓸 수 없는 말/.test(await a.locator('.msg-why').last().innerText()));
  await a.waitForTimeout(300);
  await shot(a, '08b-욕설-막힘.png');
  await a.waitForTimeout(500);
  await shot(a, '18-대화-사진이모티콘.png');
  await a.locator('.photo-bubble').first().tap();
  await a.waitForSelector('.viewer img');
  ok('사진을 누르면 크게 볼 수 있다', true);
  await a.tap('.viewer');
  await a.tap('.friend-bar .chip');
  await a.waitForSelector('.room-head .tag', { timeout: 6000 });
  ok('친구 요청이 수락되면 친구가 된다', true);
  await a.tap('[aria-label="뒤로"]');
  await a.locator('.tabbar button').nth(1).tap();
  await a.waitForSelector('.rows .row');
  ok('채팅 목록에 대화방이 생긴다', (await a.locator('.rows .row').count()) === 1);

  await a.waitForTimeout(3500);
  await shot(a, '08-채팅목록.png');
  await a.locator('.tabbar button').nth(2).tap();
  await a.waitForSelector('.rows .row');
  ok('친구 목록에 추가된다', (await a.locator('.rows .row').count()) === 1);
  await shot(a, '09-친구.png');

  // 내 정보: 소개 30자, 사진
  await a.locator('.tabbar button').nth(3).tap();
  const bio = a.locator('.field input').nth(1);
  await bio.fill('가'.repeat(40));
  ok('소개는 30자를 넘겨 쓸 수 없다', (await bio.inputValue()).length <= 30, await bio.inputValue());
  await bio.fill('전주에서 산책 중이에요');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFklEQVR42mP8z8Dwn4EIwDiqkL4KAV6SF/n6i7ZHAAAAAElFTkSuQmCC', 'base64');
  await a.setInputFiles('input[type=file]', { name: 'me.png', mimeType: 'image/png', buffer: png });
  await a.waitForSelector('.photo .avatar-face img', { timeout: 6000 });
  ok('프로필 사진을 올릴 수 있다', true);
  await a.tap('.profile-edit .btn.primary');
  await a.waitForTimeout(800);
  await shot(a, '10-내정보.png');

  // 두 번째 휴대폰과 영상통화
  const b = await phone('B', 37.56655, 126.97805);
  await signup(b, '010-5555-0002', '나래');
  await b.waitForSelector('.map .me-dot', { timeout: 15000 });
  await a.locator('.tabbar button').nth(0).tap();
  const bPin = a.locator('.pin', { has: a.locator('.pin-card b', { hasText: '나래' }) });
  await bPin.first().waitFor({ timeout: 8000 });
  ok('새로 접속한 사람이 내 지도에 바로 나타난다', true);
  // 걸어 다니는 봇의 핀이 그 위에 겹쳐 있을 수 있어 자리가 아니라 그 핀을 누른다
  await bPin.first().dispatchEvent('click');
  await a.waitForSelector('.profile-sheet');
  // 대화를 나누기 전에는 통화가 잠겨 있다
  ok('대화 전에는 프로필의 통화 버튼이 잠겨 있고 이유가 적혀 있다', (await a.locator('.profile-calls.locked').count()) === 1 && /대화를 나눈 뒤/.test(await a.locator('.profile-note').innerText()), await a.locator('.profile-note').innerText());
  await a.waitForTimeout(500);
  await a.locator('.profile-calls .btn').nth(1).tap({ force: true });
  await a.waitForTimeout(700);
  ok('잠긴 통화 버튼을 누르면 안내만 나오고 전화는 걸리지 않는다', (await a.locator('.call').count()) === 0 && (await b.locator('.call').count()) === 0 && (await a.locator('.toast', { hasText: '대화를 나눈 뒤' }).count()) > 0, await a.locator('.toasts').innerText());
  await shot(a, '20-통화-잠김.png');
  await a.tap('.profile-sheet .btn.primary');
  await a.waitForSelector('.room');
  ok('대화방에서도 대화 전에는 통화 버튼이 잠겨 있다', (await a.locator('.room-head .icon-btn.locked, .room header .icon-btn.locked, .icon-btn.locked').count()) === 2);
  await a.fill('.composer textarea', '안녕하세요');
  await a.tap('.send');
  await a.waitForTimeout(400);
  ok('나만 말한 상태에서는 아직 잠겨 있다', (await a.locator('.icon-btn.locked').count()) === 2);
  await shot(a, '21-대화방-통화-잠김.png');
  await b.locator('.tabbar button').nth(1).tap();
  await b.locator('.rows .row', { hasText: '도운' }).tap();
  await b.waitForSelector('.room');
  await b.fill('.composer textarea', '네 안녕하세요');
  await b.tap('.send');
  await a.waitForFunction(() => document.querySelectorAll('.icon-btn.locked').length === 0, null, { timeout: 5000 });
  ok('상대가 답하면 통화 버튼이 열린다', true);
  await b.locator('button[aria-label="뒤로"]').first().tap();
  await b.locator('.tabbar button').nth(0).tap();
  await a.locator('button[aria-label="영상통화"]').tap();
  await b.waitForSelector('.call-incoming', { timeout: 8000 });
  await a.waitForSelector('.call-outgoing');
  await b.waitForTimeout(700);
  ok('전화를 걸면 상대에게 수락/거절 화면이 뜬다', (await b.locator('.call-btn.accept').count()) === 1);
  ok('수락 전에는 연결되지 않고 기다린다', /기다리는 중/.test(await a.locator('.call-who p').innerText()));
  await shot(b, '11-통화-받는화면.png');
  await shot(a, '12-통화-거는화면.png');
  await b.tap('.call-btn.accept');
  await a.waitForSelector('.call-active', { timeout: 15000 });
  await b.waitForSelector('.call-active', { timeout: 15000 });
  await a.waitForTimeout(1500);
  const playing = await a.evaluate(() => { const v = document.querySelector('.call-remote'); return v.videoWidth > 0 && !v.paused; });
  ok('수락하면 영상통화가 연결되어 상대 화면이 나온다', playing);
  await shot(a, '13-영상통화.png');
  await a.tap('.call-btn.decline');
  await b.waitForSelector('.call', { state: 'detached', timeout: 5000 });
  ok('끊으면 양쪽 모두 통화가 끝난다', true);
  await a.locator('button[aria-label="뒤로"]').first().tap();
  await a.locator('.tabbar button').nth(0).tap();

  // 음성통화 거절
  await b.waitForTimeout(3500);
  const aPin = b.locator('.pin', { has: b.locator('.pin-card b', { hasText: '도운' }) });
  await aPin.first().waitFor({ timeout: 8000 });
  await aPin.first().tap({ force: true });
  await b.locator('.profile-calls .btn').nth(0).tap();
  await a.waitForSelector('.call-incoming', { timeout: 8000 });
  await a.waitForTimeout(500);
  await shot(a, '14-음성통화-받는화면.png');
  await a.tap('.call-btn.decline');
  await b.waitForSelector('.call', { state: 'detached', timeout: 5000 });
  ok('거절하면 통화가 연결되지 않는다', true);

  // 받지 못한 전화 → 통화 기록
  await b.waitForTimeout(3500);
  await aPin.first().tap({ force: true });
  await b.locator('.profile-calls .btn').nth(0).tap();
  await a.waitForSelector('.call-incoming', { timeout: 8000 });
  await b.tap('.call-btn.decline');
  await a.waitForSelector('.call', { state: 'detached', timeout: 5000 });
  await a.locator('.tabbar button').nth(1).tap();
  const rowB = a.locator('.rows .row', { hasText: '나래' });
  await rowB.waitFor({ timeout: 5000 });
  ok('받지 못한 전화가 채팅 목록에 안 읽음으로 남는다', /부재중 음성통화/.test(await rowB.innerText()) && (await rowB.locator('.badge').count()) === 1, await rowB.innerText());
  await rowB.tap();
  await a.waitForSelector('.call-log.missed');
  const logs = await a.locator('.call-log').allInnerTexts();
  ok('대화방에 통화 기록(통화함·거절·부재중)이 남는다', logs.length === 3 && /영상통화 00:0/.test(logs[0]) && /거절/.test(logs[1]) && /부재중/.test(logs[2]) && /다시 걸기/.test(logs[2]), JSON.stringify(logs));
  await a.fill('.composer textarea', '아까 전화 못 받았어요');
  await a.tap('.send');
  await a.waitForTimeout(500);
  await shot(a, '19-통화기록.png');

  // 신고
  await a.tap('.room-head [aria-label="더 보기"]');
  await a.locator('.menu button', { hasText: '신고' }).tap();
  await a.waitForSelector('.report-sheet');
  ok('사유를 고르기 전에는 신고할 수 없다', await a.locator('.report-sheet .btn').isDisabled());
  await a.locator('.choices button').nth(0).tap();
  await a.fill('.report-sheet textarea', '시험 신고입니다');
  await a.locator('.check-row input').uncheck();
  await a.waitForTimeout(300);
  await shot(a, '20-신고.png');
  await a.tap('.report-sheet .btn');
  await a.waitForSelector('.report-sheet', { state: 'detached', timeout: 5000 });
  ok('대화방에서 상대를 신고할 수 있다', true);
  await a.tap('[aria-label="뒤로"]');

  // 운영자: 현황 → 신고 처리(정지) → 사진 검수
  const c = await phone('C', 37.57, 126.99);
  await signup(c, '010-5555-0009', '운영자');
  await c.waitForSelector('.tabbar', { timeout: 15000 });
  await c.locator('.tabbar button').nth(3).tap();
  await openAdmin(c, server);
  await c.waitForSelector('.stat-grid dd');
  await c.waitForTimeout(5500);
  const statText = await c.locator('.stat-grid').innerText();
  const workerRows = await c.locator('.admin-table tbody tr').count();
  ok('운영자는 접속자 수와 서버 프로세스 상태를 볼 수 있다', /지금 접속\s*1[5-9]/.test(statText) && workerRows >= 2, statText.replace(/\n/g, ' ') + ' / 프로세스 ' + workerRows);
  await shot(c, '21-운영자-현황.png');
  await c.locator('.admin-tabs button', { hasText: '신고' }).tap();
  await c.locator('.admin-body .row').first().tap();
  await c.waitForSelector('.evidence li');
  const evText = await c.locator('.evidence').innerText();
  ok('신고에 그때의 대화와 통화 기록이 붙어 있다', /전화 못 받았어요/.test(evText) && /통화/.test(evText), evText.slice(0, 200));
  await c.waitForTimeout(300);
  await shot(c, '22-운영자-신고.png');
  await c.locator('.action-row .chip', { hasText: '7일 정지' }).tap();
  await c.tap('.dialog .btn.danger');
  await b.waitForSelector('text=이용이 제한된 계정이에요', { timeout: 6000 });
  ok('정지하면 그 사람의 화면이 곧바로 이용 제한 안내로 바뀐다', /욕설/.test(await b.locator('.onboarding .lead').innerText()));
  await shot(b, '24-이용제한.png');
  await b.locator('.onboarding button', { hasText: '처음 화면으로' }).tap();
  const bCode = await verifyPhone(b, '010-5555-0002');
  await b.fill('#code', bCode);
  await b.waitForSelector('text=이용이 제한된 계정이에요', { timeout: 6000 });
  ok('정지 기간에는 다시 로그인해도 들어올 수 없다', (await b.locator('.tabbar').count()) === 0);
  await c.locator('.admin-tabs button', { hasText: '사진' }).tap();
  await c.waitForSelector('.photo-grid li');
  ok('새 프로필 사진이 검수 목록에 올라온다', /도운/.test(await c.locator('.photo-grid').innerText()));
  await shot(c, '23-운영자-사진.png');
  await c.locator('.photo-grid li', { hasText: '도운' }).locator('.chip.danger').tap();
  await a.locator('.tabbar button').nth(3).tap();
  await a.waitForFunction(() => !document.querySelector('.photo .avatar-face img'), null, { timeout: 5000 });
  ok('운영자가 사진을 내리면 본인 프로필에서 바로 빠진다', true);
  await c.locator('.admin-tabs button', { hasText: '사용자' }).tap();
  await c.fill('.admin-search input', '나래');
  await c.tap('.admin-search .chip');
  await c.waitForFunction(() => { const r = document.querySelectorAll('.user-row'); return r.length === 1 && r[0].textContent.includes('나래'); }, null, { timeout: 5000 });
  ok('사용자를 찾아 정지 상태를 볼 수 있다', /까지 정지/.test(await c.locator('.user-row').first().innerText()), await c.locator('.user-row').first().innerText());
  await shot(c, '23b-운영자-사용자.png');

  // 어두운 화면
  await a.locator('.theme-card .seg button').nth(2).tap();
  ok('어두운 화면으로 바꿀 수 있다', (await a.evaluate(() => document.documentElement.dataset.theme)) === 'dark');
  await a.locator('.theme-card').scrollIntoViewIfNeeded();
  await a.waitForTimeout(400);
  await shot(a, '27-어두운-내정보.png');
  await a.locator('.tabbar button').nth(1).tap();
  await a.locator('.rows .row').last().tap();
  await a.waitForSelector('.photo-bubble img');
  await a.waitForTimeout(700);
  await shot(a, '26-어두운-대화.png');
  await a.tap('[aria-label="뒤로"]');
  await a.locator('.tabbar button').nth(0).tap();
  await a.waitForTimeout(1800);
  await shot(a, '25-어두운-지도.png');
  await a.reload();
  await a.waitForSelector('.tabbar', { timeout: 10000 });
  ok('고른 화면 모드는 다시 열어도 그대로다', (await a.evaluate(() => document.documentElement.dataset.theme)) === 'dark');
  await a.locator('.tabbar button').nth(3).tap();
  await a.locator('.theme-card .seg button').nth(1).tap();

  // 푸시 알림 켜기 (A)
  const pushSwitch = a.locator('.switch-row input').first();
  await pushSwitch.scrollIntoViewIfNeeded();
  await a.waitForTimeout(500);
  await shot(a, '15-내정보-알림과계정.png');
  // 푸시 구독은 시크릿 창에서는 막혀 있어 push.mjs(일반 프로필)에서 따로 확인한다

  // 로그아웃 → 같은 번호로 다시 로그인하면 친구가 그대로
  await a.locator('.card.account .chip').tap();
  await a.tap('.dialog .btn.primary');
  await a.waitForSelector('#phone', { timeout: 6000 });
  ok('로그아웃하면 처음 화면으로 돌아간다', true);
  const code2 = await verifyPhone(a, '010-5555-0001');
  await a.fill('#code', code2);
  await a.waitForSelector('.tabbar', { timeout: 8000 });
  ok('가입한 번호로 인증하면 닉네임을 다시 묻지 않고 로그인된다', (await a.locator('#nickname').count()) === 0);
  await a.locator('.tabbar button').nth(2).tap();
  await a.waitForSelector('.rows .row');
  ok('다시 로그인해도 친구가 그대로 있다', (await a.locator('.rows .row').count()) === 1);
  await a.locator('.tabbar button').nth(3).tap();
  ok('프로필도 그대로 있다', (await a.locator('.field input').nth(0).inputValue()) === '도운');
} catch (e) {
  ok('시나리오 실행', false, String(e?.message ?? e).slice(0, 400));
} finally {
  await browser.close();
  bots.kill();
  server.child.kill();
}
if (errors.length) console.log('브라우저 오류:\n' + [...new Set(errors)].slice(0, 12).join('\n'));
const code = finish();
setTimeout(() => {
  cleanup();
  process.exit(code);
}, 1500); // 서버가 자료 폴더를 놓을 시간을 준다
