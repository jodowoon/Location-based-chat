// 혼자서도 앱을 시험해 볼 수 있게 가짜 사용자를 지도에 풀어 놓는다.
//   npm run bots                      서울시청 주변에 8명
//   npm run bots -- 35.8242,127.1480  전주 한옥마을 주변에 8명
//   npm run bots -- 35.8242,127.1480 20
//   npm run bots -- near 12           진짜 사람이 접속하면 그 사람 주변으로 모인다 (휴대폰으로 시험할 때)
// 봇은 걸어 다니고, 말을 걸면 답하고, 친구 요청을 받아 준다. 통화는 받지 못한다(거절한다).
import fs from 'node:fs';
import path from 'node:path';
import { io } from 'socket.io-client';
import { DATA_DIR, PORT } from '../config';

const BASE = process.env.BOT_SERVER ?? `http://127.0.0.1:${PORT}`;
const [at = '37.5665,126.9780', countArg = '8'] = process.argv.slice(2);
const NEAR = at === 'near';
let [lat0, lng0] = NEAR ? [37.5665, 126.978] : at.split(',').map(Number);
/** 봇이 흩어지는 넓이. 사람 곁으로 모일 때는 첫 화면에 다 보이도록 좁게 */
const SPREAD = NEAR ? 0.4 : 1;
const botIds = new Set<string>();
const movers: (() => void)[] = [];
const count = Math.min(200, Number(countArg) || 8);

const NAMES = ['하늘', '민트초코', '산책러', '밤공기', '라떼한잔', '도토리', '새벽달', '고양이집사', '파도', '초록우산', '보리', '여름밤'];
const BIOS = ['동네 산책 좋아해요', '커피 마실 분?', '퇴근하고 한강 가는 중', '맛집 추천 받아요', '', '러닝 같이 해요', '책 읽는 중', '심심해요 말 걸어 주세요'];
const TAGS = [['커피', '산책'], ['맛집', '영화'], ['러닝', '운동'], ['반려묘', '독서'], ['음악', '게임', '커피'], ['여행', '사진']];
const STATUSES = ['커피 마시는 중', '', '산책하러 나왔어요', '', '', '점심 뭐 먹지'];
const REPLIES = ['안녕하세요! 반가워요', '오 근처에 계시네요', '저도 방금 지도 보고 있었어요', '오늘 날씨 좋죠?', 'ㅎㅎ 네 맞아요', '어디 가시는 길이에요?'];
const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];

const saveFile = path.join(DATA_DIR, 'bots.json');
let tokens: string[] = [];
try {
  tokens = JSON.parse(fs.readFileSync(saveFile, 'utf8'));
} catch {
  /* 처음 실행 */
}

async function post(pathname: string, body: unknown) {
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as any;
  if (!res.ok) throw new Error(`${pathname} ${res.status} ${json.error ?? ''}`);
  return json;
}

/** 봇도 사람과 같은 길(휴대폰 인증)로 가입한다. 시험 모드에서만 된다 — 인증번호가 응답에 실려 오므로 */
async function register(i: number): Promise<string> {
  const phone = `0100000${String(i).padStart(4, '0')}`;
  const { devCode, requestId } = await post('/api/auth/request', { phone });
  if (!devCode) throw new Error('문자 시험 모드가 아니어서 봇을 만들 수 없어요');
  const verified = await post('/api/auth/verify', { phone, code: devCode, requestId });
  if (verified.token) return verified.token;
  const nickname = NAMES[i % NAMES.length] + (i >= NAMES.length ? Math.floor(i / NAMES.length) + 1 : '');
  const agree = { terms: true, privacy: true, location: true, age14: true };
  return (await post('/api/auth/signup', { ticket: verified.ticket, nickname, birthDate: '1995-05-05', agree })).token;
}

function startBot(token: string, i: number) {
  const socket = io(BASE, { auth: { token }, transports: ['websocket'] });
  let lat = 0;
  let lng = 0;
  const place = () => {
    lat = lat0 + (Math.random() - 0.5) * 0.012 * SPREAD;
    lng = lng0 + (Math.random() - 0.5) * 0.015 * SPREAD;
  };
  place();
  movers.push(place);
  let heading = Math.random() * Math.PI * 2;
  const speed = 0.8 + Math.random() * 1.2; // 초속 m — 걷는 속도
  let meId = '';

  socket.on('init', (p: { me: { id: string; bio: string; tags: string[]; needsConsent: boolean } }) => {
    meId = p.me.id;
    botIds.add(meId);
    // 약관이 바뀌었으면 봇도 다시 동의해야 쓸 수 있다
    if (p.me.needsConsent) socket.emit('consent:agree', { agree: { terms: true, privacy: true, location: true, age14: true }, birthDate: '1995-05-05' });
    if (!p.me.bio) socket.emit('profile:update', { bio: BIOS[i % BIOS.length] });
    if (!p.me.tags.length) socket.emit('profile:update', { tags: TAGS[i % TAGS.length] });
    if (STATUSES[i % STATUSES.length]) socket.emit('profile:update', { status: STATUSES[i % STATUSES.length] });
  });
  socket.on('connect_error', (e) => console.error(`봇 ${i}: ${e.message}`));

  setInterval(() => {
    heading += (Math.random() - 0.5) * 0.5;
    // 너무 멀리 가면 출발점 쪽으로 돌아온다
    if (Math.hypot(lat - lat0, lng - lng0) > 0.01 * SPREAD) heading = Math.atan2(lat0 - lat, lng0 - lng);
    lat += (Math.sin(heading) * speed) / 111_000;
    lng += (Math.cos(heading) * speed) / (111_000 * Math.cos((lat * Math.PI) / 180));
    socket.emit('loc:update', { lat, lng });
  }, 1000);

  socket.on('msg:new', ({ message }: { message: { roomId: string; senderId: string; kind: string } }) => {
    if (message.senderId === meId || message.kind === 'system') return;
    socket.emit('msg:read', { roomId: message.roomId });
    setTimeout(() => socket.emit('typing', { roomId: message.roomId }), 500);
    setTimeout(() => socket.emit('msg:send', { roomId: message.roomId, body: pick(REPLIES) }), 1800 + Math.random() * 1200);
  });
  socket.on('friend:request', ({ from }: { from: { id: string } }) => {
    setTimeout(() => socket.emit('friend:accept', { userId: from.id }), 1500);
  });
  socket.on('call:incoming', ({ callId }: { callId: string }) => {
    setTimeout(() => socket.emit('call:reject', { callId }), 4000);
  });
}

for (let i = 0; i < count; i++) {
  if (!tokens[i]) tokens[i] = await register(i);
  startBot(tokens[i], i);
}

// 사람 곁으로: 봇 아닌 사람이 지도에 나타나면 그 사람 주변으로 옮겨 간다
if (NEAR) {
  const watcher = io(BASE, { auth: { token: tokens[0] }, transports: ['websocket'] });
  // 온 나라를 한꺼번에 확대해 볼 수는 없다. 멀리서 숫자 묶음을 보고, 묶음마다 조금씩 좁혀 가며 들여다본다
  let clusters: [number, number, number][] = [];
  watcher.on('map:clusters', (d: { clusters: typeof clusters }) => (clusters = d.clusters));
  const look = async (lat: number, lng: number, half: number): Promise<void> => {
    const close = half < 0.2;
    clusters = [];
    watcher.emit('map:view', { s: lat - half, w: lng - half, n: lat + half, e: lng + half, zoom: close ? 15 : 5 });
    await new Promise((r) => setTimeout(r, 700));
    // 서버는 화면을 여섯 칸으로 나눠 묶는다. 묶음의 가운데에서 한 칸 안에 그 사람들이 있다
    if (!close) for (const [y, x] of clusters.slice(0, 6)) await look(y, x, half / 3);
  };
  const patrol = async () => {
    await look(36, 128, 4.2);
    setTimeout(patrol, 10_000);
  };
  const gather = (id: string, lat: number, lng: number) => {
    if (botIds.has(id) || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (Math.hypot(lat - lat0, lng - lng0) < 0.006) return; // 이미 곁에 있다
    lat0 = lat;
    lng0 = lng;
    for (const move of movers) move();
    console.log(`사람이 ${lat.toFixed(4)}, ${lng.toFixed(4)} 에 있어 그 주변으로 모였어요`);
  };
  watcher.once('init', () => setTimeout(patrol, 3000));
  watcher.on('map:delta', (d: { up?: { id: string; lat: number; lng: number; on: boolean }[]; mv?: (string | number)[] }) => {
    for (const u of d.up ?? []) if (u.on) gather(u.id, u.lat, u.lng);
    const mv = d.mv ?? [];
    for (let i = 0; i + 2 < mv.length; i += 3) gather(String(mv[i]), Number(mv[i + 1]), Number(mv[i + 2]));
  });
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(saveFile, JSON.stringify(tokens));
console.log(NEAR ? `봇 ${count}명이 사람을 기다리고 있어요. 누가 접속하면 그 주변으로 모입니다. 멈추려면 Ctrl+C` : `봇 ${count}명이 ${lat0}, ${lng0} 주변을 걷고 있어요. 멈추려면 Ctrl+C`);
