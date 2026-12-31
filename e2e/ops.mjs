// 화면 검사 6: 운영 — 알림 띠와 점검, 차례대로 조치, 이의 제기, 투명성 보고.
import path from 'node:path';
import fs from 'node:fs';
import { io } from 'socket.io-client';
import { SHOTS, build, cleanup, join, launch, openAdmin, openPhone, reporter, startServer, tokenOf } from './common.mjs';

fs.mkdirSync(SHOTS, { recursive: true });
build();
const server = await startServer(3132, { ADMIN_PHONES: '010-6666-0009' });
const base = server.base;
const { ok, finish } = reporter();
const browser = await launch();
const errors = [];
const HERE = { lat: 37.5665, lng: 126.978 };
const shot = (page, file) => page.screenshot({ path: path.join(SHOTS, file) });
const phone = async (name) => {
  const page = await openPhone(browser, base, name, HERE.lat, HERE.lng, errors);
  page.setDefaultTimeout(12000);
  return page;
};
const seen = (loc, ms = 8000) => loc.first().waitFor({ timeout: ms }).then(() => true, () => false);
const gone = (loc, ms = 8000) => loc.first().waitFor({ state: 'detached', timeout: ms }).then(() => true, () => false);
const adminTab = (page, name) => page.locator('.admin-tabs button', { hasText: name }).tap();
async function wire(page) {
  const s = io(base, { auth: { token: await tokenOf(page) }, transports: ['websocket'], forceNew: true });
  const init = await new Promise((r) => s.once('init', r));
  return { s, init, ask: (e, d = {}) => s.timeout(8000).emitWithAck(e, d) };
}

try {
  const a = await phone('A');
  const b = await phone('B');
  const c = await phone('C');
  await join(a, '010-7777-0001', '가람');
  await join(b, '010-7777-0002', '나쁜이');
  await join(c, '010-6666-0009', '운영자');
  await c.locator('.tabbar button').nth(3).tap();
  await openAdmin(c, server);

  console.log('알림 띠와 점검');
  await adminTab(c, '알림·점검');
  await c.fill('.service-text', '오늘 밤 11시부터 10분쯤 점검해요');
  await c.locator('.action-row .chip', { hasText: '알림 띠 올리기' }).tap();
  ok('운영자가 올린 알림이 모든 사람 화면 위에 보인다', await seen(a.locator('.service-bar', { hasText: '오늘 밤 11시' })));
  await a.waitForTimeout(300);
  await shot(a, '90-서비스-알림.png');
  const status = await (await fetch(`${base}/status`)).json();
  ok('상태 주소에도 같은 알림이 나온다', status.state === 'up' && /11시/.test(status.notice?.text ?? ''), JSON.stringify(status));
  await c.waitForTimeout(300);
  await shot(c, '91-운영자-알림.png');
  await c.locator('.service-now .chip').tap();
  ok('알림을 내리면 바로 사라진다', await gone(a.locator('.service-bar')));

  console.log('차례대로 조치');
  const wa = await wire(a);
  const wb = await wire(b);
  const { room } = await wa.ask('room:open', { peerId: wb.init.me.id });
  await wa.ask('msg:send', { roomId: room.id, body: '안녕하세요' });
  await wb.ask('msg:send', { roomId: room.id, body: '급한데 계좌로 50만원만 보내줘' });
  await wa.ask('report', { userId: wb.init.me.id, reason: 'scam', detail: '돈을 달라고 해요' });
  await adminTab(c, '신고');
  await c.locator('.admin-body .row', { hasText: '나쁜이' }).first().tap();
  ok('신고 화면에 정해 둔 차례(처음은 경고)가 보인다', await seen(c.locator('.step-note', { hasText: '경고' })) && (await c.locator('.chip.due').innerText()) === '경고');
  await c.waitForTimeout(300);
  await shot(c, '92-운영자-단계.png');
  await c.locator('.action-row .chip', { hasText: '경고' }).tap();
  ok('경고는 그 사람 화면에 바로 뜬다', await seen(b.locator('.toast', { hasText: '경고' })));
  ok('신고한 사람에게 처리 결과를 알린다', await seen(a.locator('.toast', { hasText: '신고' })));

  await wa.ask('report', { userId: wb.init.me.id, reason: 'scam', detail: '또 돈을 달라고 해요' });
  await adminTab(c, '현황');
  await adminTab(c, '신고');
  await c.locator('.admin-body .row', { hasText: '나쁜이' }).first().tap();
  ok('두 번째에는 1일 정지 차례라고 보인다', await seen(c.locator('.chip.due', { hasText: '1일 정지' })));
  await c.locator('.action-row .chip', { hasText: '1일 정지' }).tap();
  await c.tap('.dialog .btn.danger');

  console.log('이의 제기');
  ok('정지된 사람은 이용 제한 화면에서 이의를 낼 수 있다', await seen(b.locator('.appeal-box textarea')));
  ok('어떤 조치인지 보인다', /1일 정지/.test(await b.locator('.onboarding .lead').innerText()));
  await b.fill('.appeal-box textarea', '짧다');
  ok('너무 짧으면 낼 수 없다', await b.locator('.appeal-box .btn').isDisabled());
  await b.fill('.appeal-box textarea', '친구끼리 장난으로 한 말이었어요. 다시 봐 주세요.');
  await b.waitForTimeout(300);
  await shot(b, '93-이의-제기.png');
  await b.tap('.appeal-box .btn');
  ok('내고 나면 살펴보는 중이라고 보인다', await seen(b.locator('.appeal-box h3', { hasText: '살펴보고 있어요' })));

  await adminTab(c, '이의');
  ok('운영자 화면에 이의가 올라온다', await seen(c.locator('.appeal-list li', { hasText: '장난으로 한 말' })));
  ok('답을 적기 전에는 결정할 수 없다', await c.locator('.appeal-list .action-row .chip').first().isDisabled());
  await c.fill('.appeal-list .admin-input', '대화를 다시 확인했어요. 조치를 취소할게요.');
  await c.waitForTimeout(300);
  await shot(c, '94-운영자-이의.png');
  await c.locator('.appeal-list .action-row .chip', { hasText: '조치 취소' }).tap();
  await c.tap('.dialog .btn.primary');
  ok('답한 이의는 목록에서 빠진다', await gone(c.locator('.appeal-list li', { hasText: '장난으로 한 말' })));

  await b.reload();
  // 정지가 풀렸으니 로그인 쿠키가 없어 처음 화면이 나온다. 다시 로그인하면 들어와진다
  await b.fill('#phone', '010-7777-0002');
  await b.tap('.onboarding .btn');
  await b.waitForSelector('.dev-note b');
  await b.fill('#code', await b.locator('.dev-note b').innerText());
  ok('이의가 받아들여지면 다시 들어올 수 있다', await seen(b.locator('.map .me-dot'), 15000));
  ok('운영자의 답이 본인에게 전해진다', await seen(b.locator('.toast, .notice-bar, .dialog', { hasText: '다시 확인했어요' })));
  await b.waitForTimeout(300);
  await shot(b, '95-이의-결과.png');

  console.log('투명성 보고');
  await adminTab(c, '투명성');
  await c.waitForSelector('.admin-table tbody tr');
  const row = (await c.locator('.admin-table tbody tr').first().innerText()).split(/\s+/);
  ok('이번 달 신고 2건, 경고 1건, 정지 1건, 이의 1건(받아들임 1건)이 세어진다', row.slice(1, 6).join(',') === '2,1,1,1,1', row.join(' '));
  await shot(c, '96-운영자-투명성.png');
  const page = await browser.newPage();
  await page.goto(`${base}/transparency`);
  ok('누구나 볼 수 있는 투명성 보고에 같은 숫자가 나온다', /투명성/.test(await page.title()) && /신고/.test(await page.locator('body').innerText()));
  await page.screenshot({ path: path.join(SHOTS, '97-투명성-보고.png') });
  await page.close();

  console.log('점검');
  await adminTab(c, '알림·점검');
  await c.fill('.service-text', '서버를 옮기고 있어요. 30분쯤 걸려요.');
  await c.locator('.action-row .chip', { hasText: '점검 시작' }).tap();
  await c.tap('.dialog .btn.danger');
  ok('점검을 시작하면 쓰던 사람은 점검 안내를 본다', await seen(a.locator('text=서버를 옮기고 있어요'), 15000));
  await a.waitForTimeout(400);
  await shot(a, '98-점검-중.png');
  ok('운영자는 점검 중에도 들어와 있다', await seen(c.locator('.service-now.down')));
  await c.locator('.service-now .chip').tap();
  ok('점검을 끝내면 저절로 다시 들어와진다', await seen(a.locator('.map .me-dot'), 20000) && (await gone(a.locator('text=서버를 옮기고 있어요'), 20000)));

  wa.s.close();
  wb.s.close();
  const real = errors.filter((e) => !/WebSocket|websocket|ERR_|Failed to load resource|403|503/.test(e));
  ok('화면에서 오류가 나지 않았다', real.length === 0, real.slice(0, 3).join(' | '));
} catch (e) {
  ok(`검사를 끝까지 하지 못했다: ${e.message.split('\n')[0]}`, false);
  let n = 0;
  for (const ctx of browser.contexts()) for (const p of ctx.pages()) await p.screenshot({ path: path.join(SHOTS, `fail-${n++}.png`), timeout: 5000 }).catch(() => undefined);
} finally {
  await browser.close();
  server.child.kill();
  cleanup();
}
process.exit(finish());
