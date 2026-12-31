// 화면 검사 4: 대화방 기능 — 검색, 전달, 공지, 부르기, 투표, 번역.
import path from 'node:path';
import fs from 'node:fs';
import { io } from 'socket.io-client';
import { SHOTS, build, cleanup, join, launch, openPhone, reporter, startServer, tokenOf } from './common.mjs';

fs.mkdirSync(SHOTS, { recursive: true });
build();
const server = await startServer(3130, { NODE_ENV: 'test', TRANSLATE_PROVIDER: 'test', NO_LIMITS: '1' });
const { ok, finish } = reporter();
const browser = await launch();
const errors = [];
const HERE = { lat: 37.5665, lng: 126.978 };
const shot = (page, file) => page.screenshot({ path: path.join(SHOTS, file) });
const phone = (name) => openPhone(browser, server.base, name, HERE.lat, HERE.lng, errors);
const tab = (page, n) => page.locator('.tabbar button').nth(n).tap();
const seen = (loc, ms = 8000) => loc.first().waitFor({ timeout: ms }).then(() => true, () => false);
const gone = (loc, ms = 8000) => loc.first().waitFor({ state: 'detached', timeout: ms }).then(() => true, () => false);
const say = async (page, text) => {
  await page.fill('.composer textarea', text);
  await page.tap('.send[aria-label="보내기"]');
};
async function wire(page) {
  const s = io(server.base, { auth: { token: await tokenOf(page) }, transports: ['websocket'], forceNew: true });
  const init = await new Promise((r) => s.once('init', r));
  return { s, init, ask: (e, d = {}) => s.emitWithAck(e, d) };
}
const openRoom = async (page, name) => {
  await tab(page, 1);
  await page.locator('.rows .row', { hasText: name }).first().tap();
  await page.waitForSelector('.room');
};
/** 말풍선의 메뉴를 연다 (길게 누르기 대신 오른쪽 단추) */
const menuOf = async (page, text) => {
  const body = page.locator('.msg:not(.pending) .msg-body', { hasText: text }).last();
  await body.waitFor();
  await body.dispatchEvent('pointerdown');
  await body.dispatchEvent('contextmenu');
  await body.dispatchEvent('pointerup');
  await page.waitForSelector('.msg-sheet');
  await page.waitForTimeout(250);
};
const pickMenu = (page, label) => page.locator('.msg-sheet .sheet-menu button', { hasText: label }).click();
const roomMenu = async (page, label) => {
  await page.tap('.room-head:not(.find-head) [aria-label="더 보기"]');
  await page.locator('.menu button', { hasText: label }).tap();
};

try {
  const a = await phone('A');
  await join(a, '010-7777-0101', '가온');
  const b = await phone('B');
  await join(b, '010-7777-0102', '바다');
  const c = await phone('C');
  await join(c, '010-7777-0103', '다온');
  const [wa, wb, wc] = [await wire(a), await wire(b), await wire(c)];
  const idB = wb.init.me.id;
  const ab = (await wa.ask('room:open', { peerId: idB })).room.id;
  await wa.ask('msg:send', { roomId: ab, body: '안녕하세요' });
  await wb.ask('msg:send', { roomId: ab, body: 'Hello, nice to meet you' });
  const ac = (await wa.ask('room:open', { peerId: wc.init.me.id })).room.id;
  await wa.ask('msg:send', { roomId: ac, body: '다온님 안녕하세요' });
  const g = (await wa.ask('group:create', { title: '시청 앞 산책', ...HERE })).room.id;
  await wb.ask('group:join', { roomId: g, ...HERE });
  await wc.ask('group:join', { roomId: g, ...HERE });

  // ── 검색: 지난 대화까지 불러와 찾는다
  for (let i = 1; i <= 75; i++) await wa.ask('msg:send', { roomId: ab, body: i === 3 ? '주말에 한강 갈래요?' : i === 70 ? '한강 말고 남산은요?' : `이야기 ${i}` });
  await openRoom(a, '바다');
  await seen(a.locator('.bubble', { hasText: '이야기 75' }));
  await roomMenu(a, '대화 검색');
  await a.fill('.find-head input', '한강');
  ok('대화방 안에서 낱말을 찾는다 (지난 대화까지)', await seen(a.locator('.find-count', { hasText: '1/2' })), await a.locator('.find-count').innerText().catch(() => ''));
  ok('찾은 낱말에 표시가 된다', (await a.locator('.bubble mark', { hasText: '한강' }).count()) === 2);
  await a.waitForTimeout(600);
  const inView = (page, text) =>
    page.locator('.bubble', { hasText: text }).first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    });
  ok('가장 최근 결과가 먼저 보인다', await inView(a, '한강 말고 남산은요?'));
  await shot(a, '70-대화-검색.png');
  await a.tap('[aria-label="이전 결과"]');
  await a.waitForTimeout(900);
  ok('이전 결과로 올라간다', (await seen(a.locator('.find-count', { hasText: '2/2' }), 2000)) && (await inView(a, '주말에 한강 갈래요?')));
  await a.fill('.find-head input', '없는낱말');
  ok('없으면 없다고 알려 준다', await seen(a.locator('.find-count', { hasText: '없어요' }), 2000));
  await a.tap('[aria-label="검색 닫기"]');
  ok('검색을 닫으면 표시가 사라진다', (await a.locator('.bubble mark').count()) === 0 && (await a.locator('.find-head').count()) === 0);

  // ── 번역
  await menuOf(a, 'Hello, nice to meet you');
  await pickMenu(a, '번역');
  ok('받은 글을 번역해 본다', await seen(a.locator('.translated', { hasText: '[ko] Hello, nice to meet you' })));
  await shot(a, '71-번역.png');

  // ── 전달
  await menuOf(a, 'Hello, nice to meet you');
  await pickMenu(a, '전달');
  await a.waitForSelector('.sheet .pick');
  await a.locator('.sheet .row', { hasText: '다온' }).locator('.row-open').click();
  await a.locator('.sheet .row', { hasText: '시청 앞 산책' }).locator('.row-open').click();
  await shot(a, '72-전달.png');
  await a.locator('.sheet .btn.primary', { hasText: '2곳에 전달' }).click();
  ok('고른 대화방들로 전달된다', await seen(a.locator('.toast', { hasText: '2곳에 전달했어요' })));
  await a.tap('[aria-label="뒤로"]');
  await openRoom(c, '가온');
  ok('받은 쪽에 전달된 메시지라고 보인다', (await seen(c.locator('.bubble', { hasText: 'Hello, nice to meet you' }))) && (await c.locator('.fwd').count()) === 1);
  await c.tap('[aria-label="뒤로"]');

  // ── 부르기
  await openRoom(a, '시청 앞 산책');
  await openRoom(b, '시청 앞 산책');
  await a.locator('.composer textarea').pressSequentially('@바');
  ok('@ 를 치면 방에 있는 사람이 나온다', await seen(a.locator('.call-list button', { hasText: '바다' }), 4000));
  await a.locator('.call-list button', { hasText: '바다' }).click();
  ok('고르면 이름이 들어간다', (await a.inputValue('.composer textarea')) === '@바다 ');
  await a.locator('.composer textarea').pressSequentially('내일 오실 수 있어요?');
  await a.tap('.send[aria-label="보내기"]');
  ok('불린 사람에게 자기 이름이 눈에 띄게 보인다', await seen(b.locator('.bubble .at.me', { hasText: '@바다' })));
  ok('보낸 사람 화면에도 부른 이름이 표시된다', await seen(a.locator('.bubble .at', { hasText: '@바다' })));

  // ── 공지
  await say(a, '모임은 토요일 오전 10시, 시청 앞입니다');
  await seen(a.locator('.bubble', { hasText: '모임은 토요일' }));
  await menuOf(a, '모임은 토요일');
  await pickMenu(a, '공지로 걸기');
  ok('방장이 건 공지가 모두의 방 위에 걸린다', (await seen(a.locator('.notice-bar', { hasText: '모임은 토요일' }))) && (await seen(b.locator('.notice-bar', { hasText: '모임은 토요일' }))));
  await menuOf(b, '모임은 토요일');
  ok('방장이 아니면 공지로 거는 단추가 없다', (await b.locator('.msg-sheet button', { hasText: '공지로 걸기' }).count()) === 0 && (await b.locator('.notice-bar [aria-label="공지 내리기"]').count()) === 0);
  await b.locator('.scrim').click({ position: { x: 10, y: 10 } });

  // ── 투표
  await roomMenu(a, '투표 만들기');
  await a.fill('.poll-sheet .field input', '어디서 만날까요?');
  await a.fill('[aria-label="고를 것 1"]', '시청 앞');
  await a.fill('[aria-label="고를 것 2"]', '덕수궁');
  await a.locator('.poll-add').click();
  await a.fill('[aria-label="고를 것 3"]', '청계천');
  await shot(a, '73-투표-만들기.png');
  await a.locator('.poll-sheet .btn.primary').click();
  ok('투표를 만들면 방 사람들에게 보인다', (await seen(a.locator('.poll', { hasText: '어디서 만날까요?' }))) && (await seen(b.locator('.poll', { hasText: '어디서 만날까요?' }))));
  await b.locator('.poll li button', { hasText: '덕수궁' }).click();
  ok('고르면 내 표가 표시된다', await seen(b.locator('.poll li button[aria-pressed="true"]', { hasText: '덕수궁' })));
  ok('다른 사람 화면의 표 수가 바로 오른다', await seen(a.locator('.poll li button', { hasText: '덕수궁' }).locator('em', { hasText: '1' })));
  ok('다른 사람 화면에는 누가 골랐는지 표시되지 않는다', (await a.locator('.poll li button[aria-pressed="true"]').count()) === 0);
  await wc.ask('poll:vote', { id: (await wc.ask('room:history', { roomId: g })).messages.find((m) => m.kind === 'poll').id, choices: [1] });
  ok('참여한 사람 수가 보인다', await seen(a.locator('.poll-foot', { hasText: '2명 참여' })));
  await shot(a, '74-투표.png');
  await a.locator('.poll-foot .link').click();
  await a.locator('.dialog .btn', { hasText: '마감' }).click();
  ok('마감하면 더 고를 수 없다', (await seen(b.locator('.poll.closed'))) && (await b.locator('.poll li button').first().isDisabled()));

  // ── 공지 내리기, 목록 미리보기
  await a.tap('.notice-bar [aria-label="공지 내리기"]');
  await a.locator('.dialog .btn', { hasText: '내리기' }).click();
  ok('공지를 내리면 모두에게서 사라진다', (await gone(a.locator('.notice-bar'))) && (await gone(b.locator('.notice-bar'))));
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
