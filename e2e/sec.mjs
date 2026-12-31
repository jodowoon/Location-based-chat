// 화면 검사 5: 보안 — 비밀 메시지, 조심 안내, 앱 잠금, 인증 앱, 패스키, 내 위치를 본 사람.
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { io } from 'socket.io-client';
import { SHOTS, build, cleanup, enterCode, join, launch, openPhone, reporter, startServer, tokenOf } from './common.mjs';

fs.mkdirSync(SHOTS, { recursive: true });
build();
const server = await startServer(3131, { NODE_ENV: 'test', NO_LIMITS: '1', LOC_VIEW_FLUSH_MS: '300' });
// 패스키는 이름 주소에서만 된다
const base = server.base.replace('127.0.0.1', 'localhost');
const { ok, finish } = reporter();
const browser = await launch();
const errors = [];
const HERE = { lat: 37.5665, lng: 126.978 };
const PIN = '739154';
const shot = (page, file) => page.screenshot({ path: path.join(SHOTS, file) });
const phone = async (name) => {
  const page = await openPhone(browser, base, name, HERE.lat, HERE.lng, errors);
  page.setDefaultTimeout(12000);
  return page;
};
const tab = (page, n) => page.locator('.tabbar button').nth(n).tap();
const seen = (loc, ms = 8000) => loc.first().waitFor({ timeout: ms }).then(() => true, () => false);
const gone = (loc, ms = 8000) => loc.first().waitFor({ state: 'detached', timeout: ms }).then(() => true, () => false);
const say = async (page, text) => {
  await page.fill('.composer textarea', text);
  await page.tap('.send[aria-label="보내기"]');
};
async function wire(page) {
  const s = io(base, { auth: { token: await tokenOf(page) }, transports: ['websocket'], forceNew: true });
  const init = await new Promise((r) => s.once('init', r));
  return { s, init, ask: (e, d = {}) => s.emitWithAck(e, d) };
}
const openRoom = async (page, name) => {
  await tab(page, 1);
  await page.locator('.rows .row', { hasText: name }).first().tap();
  await page.waitForSelector('.room');
};
const roomMenu = async (page, label) => {
  await page.tap('.room-head:not(.find-head) [aria-label="더 보기"]');
  await page.locator('.menu button', { hasText: label }).tap();
};
const setting = async (page, label) => {
  await tab(page, 3);
  await page.locator('.devices-entry', { hasText: label }).tap();
  await page.waitForSelector('.sheet');
  await page.waitForTimeout(300);
};
/** 인증 앱이 하는 계산 */
function totp(secret, step) {
  const bits = [...secret.replace(/\s/g, '')].map((ch) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const at = h[19] & 15;
  return String((h.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, '0');
}
const stepNow = () => Math.floor(Date.now() / 30000);
/** 지문 인식기를 흉내 낸다 */
async function fingerprint(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

try {
  const a = await phone('A');
  await join(a, '010-7777-0201', '가온');
  const b = await phone('B');
  await join(b, '010-7777-0202', '바다');
  const [wa, wb] = [await wire(a), await wire(b)];
  const idB = wb.init.me.id;
  const ab = (await wa.ask('room:open', { peerId: idB })).room.id;
  await wa.ask('msg:send', { roomId: ab, body: '안녕하세요' });
  await wb.ask('msg:send', { roomId: ab, body: '반가워요' });

  console.log('비밀 메시지');
  await openRoom(a, '바다');
  await openRoom(b, '가온');
  ok('새로 가입한 상대는 새 계정이라고 보인다', await seen(a.locator('.room-head .tag.new')));
  await a.tap('.composer [aria-label="비밀 메시지"]');
  ok('비밀 메시지를 켜면 안내가 보인다', await seen(a.locator('.secret-bar')));
  await say(a, '우리 집 현관 번호는 4821이야');
  ok('보낸 사람 화면에 풀린 글이 보인다', await seen(a.locator('.bubble.secret[data-secret="open"]', { hasText: '현관 번호는 4821' })));
  ok('받는 사람 화면에서도 풀린다', await seen(b.locator('.bubble.secret[data-secret="open"]', { hasText: '현관 번호는 4821' })));
  await shot(a, '80-비밀-메시지.png');
  const stored = (await wa.ask('room:history', { roomId: ab })).messages?.find((m) => m.kind === 'secret');
  ok('서버가 가진 것은 잠긴 글뿐이다', !!stored && !stored.body.includes('4821') && !stored.body.includes('현관') && JSON.parse(stored.body).ct.length > 20, stored?.body?.slice(0, 80));
  await tab(b, 1).catch(() => undefined);
  await b.tap('.composer [aria-label="비밀 메시지"]');
  await say(b, '알겠어, 비밀로 할게');
  ok('답도 비밀 메시지로 오간다', await seen(a.locator('.bubble.secret[data-secret="open"]', { hasText: '비밀로 할게' })));
  await a.tap('[aria-label="뒤로"]');
  ok('대화 목록에는 내용이 보이지 않는다', await seen(a.locator('.rows .row', { hasText: '비밀 메시지' })) && !(await a.locator('.rows').innerText()).includes('비밀로 할게'));
  await openRoom(a, '바다');
  await roomMenu(a, '안전 번호');
  await a.waitForSelector('.safety-number');
  const numA = await a.locator('.safety-number').innerText();
  await shot(a, '81-안전-번호.png');
  await a.locator('.safety-sheet .btn').tap();
  await roomMenu(b, '안전 번호');
  await b.waitForSelector('.safety-number');
  ok('두 사람의 안전 번호가 같다', /^(\d{5} ){5}\d{5}$/.test(numA) && numA === (await b.locator('.safety-number').innerText()), numA);
  await b.locator('.safety-sheet .btn').tap();

  // 다른 기기로 들어온 바다
  const b2 = await phone('B2');
  await enterCode(b2, '010-7777-0202');
  await b2.waitForSelector('.map .me-dot', { timeout: 15000 });
  await openRoom(b2, '가온');
  ok('새 기기에서는 앞서 받은 비밀 메시지를 볼 수 없다', await seen(b2.locator('.bubble.secret[data-secret="closed"]', { hasText: '이 기기로 들어오기 전' })) && !(await b2.locator('.room-list').innerText()).includes('4821'));
  await a.tap('.composer [aria-label="비밀 메시지"]'); // 방에 다시 들어와 꺼져 있던 것을 켠다
  ok('상대의 기기가 바뀌면 먼저 알려 준다', await seen(a.locator('.dialog', { hasText: '기기가 바뀌었어요' })));
  await shot(a, '82-기기-변경.png');
  await a.locator('.dialog .btn', { hasText: '계속 보내기' }).tap();
  await say(a, '새 휴대폰이구나');
  ok('그 뒤로 보낸 것은 두 기기 모두에서 풀린다', (await seen(b2.locator('.bubble.secret[data-secret="open"]', { hasText: '새 휴대폰이구나' }))) && (await seen(b.locator('.bubble.secret[data-secret="open"]', { hasText: '새 휴대폰이구나' }))));
  await a.tap('.composer [aria-label="비밀 메시지"]');
  await b2.context().close();

  console.log('조심 안내');
  await b.locator('.toast button', { hasText: '닫기' }).tap().catch(() => undefined);
  await say(b, '급해서 그런데 계좌번호 보낼게 30만원만 입금해줘');
  ok('비밀 메시지로 보낸 돈 이야기에도 받는 사람에게 조심하라고 알린다', await seen(a.locator('.risk-bar', { hasText: '돈이나 계좌' })));
  await shot(a, '83-조심-안내.png');
  await a.tap('.risk-bar [aria-label="안내 닫기"]');
  ok('안내는 닫을 수 있다', await gone(a.locator('.risk-bar')));
  ok('보낸 사람에게는 안내가 뜨지 않는다', (await b.locator('.risk-bar').count()) === 0);
  await b.tap('.composer [aria-label="비밀 메시지"]'); // 보통 글로
  await say(b, '카톡 아이디 알려줘');
  ok('다른 메신저로 옮기자는 말에도 알린다', await seen(a.locator('.risk-bar', { hasText: '다른 메신저' })));
  await a.tap('[aria-label="뒤로"]');
  await b.tap('[aria-label="뒤로"]');

  console.log('내 위치를 본 사람');
  await tab(b, 0);
  await b.waitForTimeout(1500);
  await setting(a, '내 위치를 본 사람');
  ok('내 핀을 본 사람과 위치를 내보낸 시간이 보인다', (await seen(a.locator('.loc-day .row', { hasText: '바다' }))) && (await a.locator('.loc-span').innerText()).includes('지금 위치를 내보내고'));
  await shot(a, '84-위치를-본-사람.png');
  await a.locator('.scrim').first().tap({ position: { x: 20, y: 20 } });

  console.log('앱 잠금');
  await setting(a, '앱 잠금');
  await a.locator('.sheet .pin-input').nth(0).fill('246810');
  await a.locator('.sheet .pin-input').nth(1).fill('246810');
  await a.locator('.sheet .btn.primary').tap();
  ok('앱 잠금을 켠다', await seen(a.locator('.devices-entry', { hasText: '앱을 열 때 번호를 물어요' })));
  await a.reload();
  ok('앱을 다시 열면 잠겨 있다', await seen(a.locator('.lock-screen')));
  await shot(a, '85-앱-잠금.png');
  await a.fill('.lock-screen .code', '111111');
  ok('틀린 번호로는 풀리지 않는다', await seen(a.locator('.lock-note', { hasText: '4번 더 틀리면' })) && (await a.locator('.lock-screen').count()) === 1);
  await a.fill('.lock-screen .code', '246810');
  ok('맞는 번호로 풀린다', await gone(a.locator('.lock-screen')));
  await setting(a, '앱 잠금');
  await a.locator('.sheet .pin-input').fill('246810');
  await a.locator('.sheet .link.danger').tap();
  await gone(a.locator('.sheet'));
  await a.reload();
  await a.waitForSelector('.map .me-dot', { timeout: 15000 });
  ok('잠금을 끄면 다시 묻지 않는다', (await a.locator('.lock-screen').count()) === 0);

  console.log('인증 앱');
  await setting(a, '2단계 인증');
  await a.locator('.sheet .pin-input').nth(0).fill(PIN);
  await a.locator('.sheet .pin-input').nth(1).fill(PIN);
  await a.locator('.sheet form .btn.primary').tap();
  await gone(a.locator('.sheet'));
  await setting(a, '2단계 인증');
  await a.locator('.sheet .pin-input').first().fill(PIN);
  await a.locator('.strong-item', { hasText: '인증 앱' }).locator('.chip', { hasText: '잇기' }).tap();
  await a.waitForSelector('.totp-secret');
  const secret = (await a.locator('.totp-secret').innerText()).replace(/\s/g, '');
  await a.locator('.totp-secret').scrollIntoViewIfNeeded();
  await shot(a, '86-인증-앱.png');
  const step = stepNow();
  await a.fill('.totp-code', totp(secret, step));
  await a.locator('.totp-setup .btn.primary').tap();
  ok('인증 앱의 코드를 맞히면 이어진다', await seen(a.locator('.strong-item', { hasText: '이어져 있어요' })));
  await a.locator('.scrim').first().tap({ position: { x: 20, y: 20 } });
  ok('설정에 인증 앱으로 확인한다고 보인다', await seen(a.locator('.devices-entry', { hasText: '인증 앱으로 확인해요' })));
  const a2 = await phone('A2');
  await enterCode(a2, '010-7777-0201');
  ok('새 기기에서는 인증 앱의 코드를 묻는다', await seen(a2.locator('h2', { hasText: '인증 앱의 코드' })));
  await a2.fill('#pin', PIN);
  ok('여섯 자리 비밀번호로는 들어올 수 없다', await seen(a2.locator('.form-error')) && (await a2.locator('.map').count()) === 0);
  await shot(a2, '87-인증-앱-로그인.png');
  await a2.fill('#pin', totp(secret, Math.max(step + 1, stepNow())));
  ok('인증 앱의 코드로 들어온다', await a2.waitForSelector('.map .me-dot', { timeout: 15000 }).then(() => true, () => false));
  await a2.context().close();

  console.log('패스키');
  const key = await fingerprint(b);
  await setting(b, '2단계 인증');
  await b.locator('.sheet .pin-input').nth(0).fill(PIN);
  await b.locator('.sheet .pin-input').nth(1).fill(PIN);
  await b.locator('.sheet form .btn.primary').tap();
  await gone(b.locator('.sheet'));
  await setting(b, '2단계 인증');
  await b.locator('.sheet .pin-input').first().fill(PIN);
  await b.locator('.strong-item', { hasText: '패스키' }).locator('.chip', { hasText: '이 기기 등록' }).tap();
  ok('이 기기의 지문으로 패스키를 등록한다', await seen(b.locator('.passkeys .row')), await b.locator('.strong').innerText().catch(() => ''));
  await b.locator('.passkeys').scrollIntoViewIfNeeded();
  await shot(b, '88-패스키.png');
  await b.locator('.toast button', { hasText: '닫기' }).first().tap().catch(() => undefined);
  await b.locator('.scrim').first().tap({ position: { x: 20, y: 20 } });
  await gone(b.locator('.sheet'));
  const { credentials } = await key.cdp.send('WebAuthn.getCredentials', { authenticatorId: key.authenticatorId });
  const b3 = await phone('B3');
  const key3 = await fingerprint(b3);
  // 같은 사람의 패스키가 다른 기기에도 있다 (기기끼리 동기화된 패스키처럼)
  for (const c of credentials) await key3.cdp.send('WebAuthn.addCredential', { authenticatorId: key3.authenticatorId, credential: c });
  await enterCode(b3, '010-7777-0202');
  ok('새 기기에서는 패스키로 확인하라고 한다', await seen(b3.locator('.passkey-btn')) && (await b3.locator('form[hidden]').count()) === 1);
  await shot(b3, '89-패스키-로그인.png');
  await b3.tap('.passkey-btn');
  ok('패스키로 들어온다', await b3.waitForSelector('.map .me-dot', { timeout: 15000 }).then(() => true, () => false), await b3.locator('.onboarding').innerText().catch(() => ''));
  // 패스키가 없는 기기
  const b4 = await phone('B4');
  await fingerprint(b4);
  await enterCode(b4, '010-7777-0202');
  await b4.waitForSelector('.passkey-btn');
  await b4.tap('.passkey-btn');
  await b4.waitForTimeout(2500);
  ok('패스키가 없는 기기는 들어올 수 없다', (await b4.locator('.map').count()) === 0);
  await b3.context().close();
  await b4.context().close();
  for (let i = 0; i < 3; i++) await b.locator('.toast button', { hasText: '닫기' }).first().tap({ timeout: 1500 }).catch(() => undefined);
  await setting(b, '2단계 인증');
  await b.locator('.sheet .pin-input').first().fill(PIN);
  await b.locator('.passkeys .chip', { hasText: '지우기' }).tap();
  ok('패스키를 지울 수 있다', await gone(b.locator('.passkeys .row')));

  const real = errors.filter((e) => !/Failed to load resource|ERR_|net::/.test(e));
  ok('화면 오류가 없다', real.length === 0, real.join(' / '));
  wa.s.close();
  wb.s.close();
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
