// 나중에 더한 기능: 위치 공개 범위, 다시 보내기, 지우기·답장·공감, 음성, 지난 대화, 알림 설정, 기기 관리, 통화 이어받기, 동네 대화방, 관심사·상태, 오류 수집.
import type { MapDelta } from '../../../shared/types';
import { ADMIN_PHONE, JPEG, NODES, VOICE, befriend, check, connect, file, join, newPhone, openPushService, post, register, sleep, talk, tryConnect, until, type Client, type Stage } from './harness';

const HERE = { lat: 37.5665, lng: 126.978 };
const VIEW = { s: 37.55, w: 126.96, n: 37.58, e: 127.0, zoom: 15 };
const FAR_VIEW = { s: 33, w: 124, n: 39, e: 132, zoom: 7 };

/** 지금 이 사람의 지도에 보이는 사람들 */
async function mapOf(c: Client, view: object = VIEW): Promise<string[]> {
  c.socket.emit('map:view', { s: 10, w: 10, n: 10.1, e: 10.1, zoom: 7 }); // 처음부터 다시 받게
  await sleep(60);
  const before = c.seen('map:delta').length;
  c.socket.emit('map:view', view);
  const start = Date.now();
  while (Date.now() - start < 2000) {
    const list = c.seen('map:delta').slice(before) as MapDelta[];
    if (list.length) return list[0].up.map((u) => u.id);
    await sleep(20);
  }
  return [];
}
const crowdOf = async (c: Client) => {
  const before = c.seen('map:clusters').length;
  c.socket.emit('map:view', FAR_VIEW);
  await sleep(250);
  return (c.seen('map:clusters')[before]?.clusters ?? []).reduce((n: number, x: number[]) => n + x[2], 0) as number;
};
const nearOf = async (c: Client, extra: object = {}) => ((await c.ask('people:nearby', { ...HERE, ...extra })).people ?? []).map((p: any) => p.user.id) as string[];

export async function extra({ peek, servers }: Stage) {
  console.log('위치 공개 범위');
  const a = await join('가온');
  const f = await join('나린'); // a 의 친구
  const s = await join('다온'); // 모르는 사람
  const af = await befriend(a, f);
  check('처음에는 모두에게 공개로 시작한다', a.init.me.visibility === 'all');
  for (const c of [a, f, s]) c.socket.emit('loc:update', HERE);
  await sleep(500);
  check('모두에게 공개하면 친구도 모르는 사람도 본다', (await mapOf(f)).includes(a.id) && (await mapOf(s)).includes(a.id));

  const toFriends = await a.ask('profile:update', { visibility: 'friends' });
  await sleep(500);
  check('친구에게만 공개로 바꿀 수 있다', toFriends.me?.visibility === 'friends');
  check('친구에게만 공개하면 친구 지도에는 보인다', (await mapOf(f)).includes(a.id));
  check('친구에게만 공개하면 모르는 사람 지도에는 보이지 않는다', !(await mapOf(s)).includes(a.id));
  check('친구에게만 공개하면 주변 목록에서도 친구만 본다', (await nearOf(f)).includes(a.id) && !(await nearOf(s)).includes(a.id));
  check('축소했을 때의 사람 수에도 세지 않는다', (await crowdOf(f)) === 2 && (await crowdOf(s)) === 1, [await crowdOf(f), await crowdOf(s)]);
  a.socket.emit('loc:update', { lat: 37.5667, lng: 126.9782 });
  await sleep(500);
  check('움직인 뒤에도 모르는 사람에게는 보이지 않는다', (await mapOf(f)).includes(a.id) && !(await mapOf(s)).includes(a.id));

  await mapOf(f);
  await f.ask('friend:remove', { userId: a.id });
  await sleep(1200);
  check('친구를 끊으면 보고 있던 지도에서 곧바로 사라진다', f.seen('map:delta').some((d: MapDelta) => d.rm.includes(a.id)) && !(await mapOf(f)).includes(a.id));
  await a.ask('friend:request', { userId: f.id });
  await f.ask('friend:accept', { userId: a.id });
  await sleep(400);
  check('다시 친구가 되면 다시 보인다', (await mapOf(f)).includes(a.id));

  await a.ask('profile:update', { visibility: 'none' });
  await sleep(500);
  a.socket.emit('loc:update', HERE);
  await sleep(500);
  check('비공개로 바꾸면 친구에게도 보이지 않고, 보낸 위치도 받지 않는다', !(await mapOf(f)).includes(a.id) && !(await mapOf(s)).includes(a.id) && !(await nearOf(f)).includes(a.id));
  check('비공개로 바꾼 것을 기기에 알려 위치 보내기를 멈추게 한다', a.seen('loc:stopped').length === 1);
  const open = await peek.get('SELECT COUNT(*) AS c FROM location_logs WHERE user_id = $1 AND ended_at IS NULL', a.id);
  check('비공개로 바꾸면 위치 수집 기록이 닫힌다', open.c === 0, open);
  check('없는 공개 범위는 받지 않는다', (await a.ask('profile:update', { visibility: 'everyone' })).ok === false);
  await a.ask('profile:update', { visibility: 'all' });
  a.socket.emit('loc:update', HERE);
  await sleep(500);
  check('다시 모두에게 공개하면 모두에게 보인다', (await mapOf(s)).includes(a.id));

  console.log('관심사와 상태');
  await a.ask('profile:update', { tags: ['커피', '러닝', '없는것'], status: '한강에서 커피 마시는 중' });
  await sleep(400);
  const pa = (await f.ask('user:get', { id: a.id })).user;
  check('관심사와 상태를 적으면 상대에게 보인다', pa.tags.join() === '커피,러닝' && pa.status === '한강에서 커피 마시는 중' && pa.statusUntil > Date.now() + 23 * 3600_000, pa);
  check('관심사로 지도를 거를 수 있다', (await mapOf(s, { ...VIEW, tags: ['커피'] })).join() === a.id && (await mapOf(s, { ...VIEW, tags: ['등산'] })).length === 0);
  check('관심사로 주변 목록도 거를 수 있다', (await nearOf(s, { tags: ['러닝'] })).join() === a.id);
  check('관심사는 다섯 개까지, 상태는 스무 글자까지', (await a.ask('profile:update', { tags: ['커피', '맛집', '산책', '러닝', '등산', '독서'] })).ok === false && (await a.ask('profile:update', { status: '가'.repeat(21) })).ok === false);
  check('상태에도 부적절한 말은 쓸 수 없다', (await a.ask('profile:update', { status: '씨발' })).ok === false);
  await peek.run('UPDATE users SET status_until = 1 WHERE id = $1', a.id);
  check('24시간이 지난 상태는 보이지 않는다', (await f.ask('user:get', { id: a.id })).user.status === '');
  const near = await s.ask('people:nearby', { lat: 37.57, lng: 126.978 });
  check('주변 목록은 가까운 차례로 거리와 함께 온다', near.people.length === 2 && near.people.every((p: any) => p.distance > 300 && p.distance < 500) && near.people.every((p: any, i: number) => !i || p.distance >= near.people[i - 1].distance), near.people);

  console.log('다시 보내기');
  const cid = 'aaaaaaaa-0001';
  const m1 = await a.ask('msg:send', { roomId: af, body: '한 번만 가야 해요', clientId: cid });
  const m2 = await a.ask('msg:send', { roomId: af, body: '한 번만 가야 해요', clientId: cid });
  await sleep(150);
  check('같은 메시지를 다시 보내도 한 번만 올라간다', m1.message.id === m2.message.id && f.seen('msg:new').filter((d) => d.message.body === '한 번만 가야 해요').length === 1);
  const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => a.ask('msg:send', { roomId: af, body: `차례 ${i}` })));
  const order = burst.map((r) => r.message.id);
  check('한꺼번에 보내도 보낸 차례대로 올라간다', order.every((id, i) => !i || id > order[i - 1]), order);

  console.log('답장, 공감, 지우기');
  const rp = await f.ask('msg:send', { roomId: af, body: '알겠어요', replyTo: m1.message.id });
  check('답장에는 원래 메시지가 함께 온다', rp.message.replyTo?.id === m1.message.id && rp.message.replyTo.body === '한 번만 가야 해요' && rp.message.replyTo.senderId === a.id, rp.message);
  const other = await talk(a, s);
  const foreign = await a.ask('msg:send', { roomId: other, body: '다른 방', replyTo: m1.message.id });
  check('다른 방의 메시지에는 답장할 수 없다 (내용이 새지 않는다)', foreign.ok && !foreign.message.replyTo);
  await f.ask('msg:react', { id: m1.message.id, emoji: '❤️' });
  const r1 = await until(a, 'msg:reacted', (d) => d.id === m1.message.id);
  check('공감이 상대에게 바로 보인다', r1?.reactions['❤️']?.join() === f.id, r1);
  await f.ask('msg:react', { id: m1.message.id, emoji: '👍' });
  const hist = (await a.ask('room:history', { roomId: af })).messages.find((m: any) => m.id === m1.message.id);
  check('한 사람은 공감을 하나만 남긴다', JSON.stringify(hist.reactions) === JSON.stringify({ '👍': [f.id] }), hist.reactions);
  await f.ask('msg:react', { id: m1.message.id, emoji: '👍' });
  check('다시 누르면 공감이 사라진다', !(await a.ask('room:history', { roomId: af })).messages.find((m: any) => m.id === m1.message.id).reactions);
  check('남의 방 메시지에는 공감할 수 없다', (await s.ask('msg:react', { id: m1.message.id, emoji: '👍' })).ok === false && (await f.ask('msg:react', { id: m1.message.id, emoji: '💣' })).ok === false);

  check('남의 메시지는 지울 수 없다', (await f.ask('msg:delete', { id: m1.message.id })).ok === false);
  const pic = await a.ask('msg:send', { roomId: af, kind: 'image', data: JPEG });
  check('사진은 로그인한 대화 상대만 열 수 있다', (await file(pic.message.body, f.token)).status === 200 && (await file(pic.message.body)).status === 401 && (await file(pic.message.body, s.token)).status === 404);
  check('사진은 기기나 중간 서버에 남지 않게 보낸다', (await file(pic.message.body, a.token)).headers.get('cache-control') === 'private, no-store');
  await a.ask('msg:delete', { id: pic.message.id });
  await a.ask('msg:delete', { id: m1.message.id });
  const del = await until(f, 'msg:deleted', (d) => d.id === m1.message.id);
  await sleep(150);
  const left = (await f.ask('room:history', { roomId: af })).messages;
  check('지우면 상대 화면에서도 지워진다', !!del && left.find((m: any) => m.id === m1.message.id)?.kind === 'deleted' && left.find((m: any) => m.id === m1.message.id).body === '');
  check('답장 속에 남은 원래 글도 지워진다', left.find((m: any) => m.id === rp.message.id).replyTo?.body === '' && left.find((m: any) => m.id === rp.message.id).replyTo?.kind === 'deleted');
  check('사진을 지우면 파일도 사라진다', (await file(pic.message.body, a.token)).status === 404);

  console.log('음성 메시지와 지난 대화');
  const v = await a.ask('msg:send', { roomId: af, kind: 'voice', data: VOICE, sec: 7 });
  const heard = v.ok ? await file(v.message.body, f.token) : null;
  check('음성 메시지를 보내고 들을 수 있다', v.message?.sec === 7 && heard?.status === 200 && heard.headers.get('content-type') === 'audio/webm', v);
  check('음성인 척하는 다른 파일은 받지 않는다', (await a.ask('msg:send', { roomId: af, kind: 'voice', data: `data:audio/webm;base64,${Buffer.from('MZ not audio').toString('base64')}`, sec: 1 })).ok === false);
  const h = await a.ask('room:history', { roomId: af, limit: 5 });
  const older = await a.ask('room:history', { roomId: af, limit: 5, before: h.messages[0].id });
  check('지난 대화를 나눠서 이어 불러온다', h.messages.length === 5 && h.more === true && older.messages.length === 5 && older.messages[4].id < h.messages[0].id);
  const last = await a.ask('room:history', { roomId: af, limit: 60 });
  check('더 없으면 없다고 알려 준다', last.more === false && last.messages.length > 10);

  console.log('알림 설정');
  const push = await openPushService(3989);
  const heardBy = (p: string) => push.pushed.filter((x) => x.path === p);
  await f.ask('push:subscribe', push.subFor('/f'));
  f.socket.emit('app:visible', { visible: false });
  await sleep(150);
  await a.ask('msg:send', { roomId: af, body: '내용이 보이는 알림' });
  await sleep(500);
  check('알림에 안 읽은 개수가 함께 간다', heardBy('/f').at(-1)?.body?.body === '내용이 보이는 알림' && heardBy('/f').at(-1)?.body.badge >= 1, heardBy('/f').at(-1)?.body);
  await f.ask('profile:update', { notify: { preview: false } });
  await a.ask('msg:send', { roomId: af, body: '비밀 이야기' });
  await sleep(500);
  const hiddenPush = heardBy('/f').at(-1)?.body;
  check('내용을 숨기면 보낸 사람도 내용도 알림에 나가지 않는다', hiddenPush?.title === '곁' && hiddenPush.body === '새 메시지가 왔어요' && !JSON.stringify(hiddenPush).includes('비밀') && !JSON.stringify(hiddenPush).includes('가온'), hiddenPush);
  await f.ask('room:mute', { roomId: af, muted: true });
  push.pushed.length = 0;
  await a.ask('msg:send', { roomId: af, body: '알림 끈 방' });
  await sleep(400);
  check('알림을 끈 대화방은 푸시가 오지 않는다', push.pushed.length === 0);
  const f2 = await connect(f.token, f.id);
  check('알림을 끈 것은 다시 접속해도 그대로다', f2.init.rooms.find((r) => r.id === af)?.muted === true);
  await f.ask('room:mute', { roomId: af, muted: false });
  f2.socket.emit('app:visible', { visible: false });
  const now = new Date(Date.now() + 9 * 3600_000);
  const min = now.getUTCHours() * 60 + now.getUTCMinutes();
  await f.ask('profile:update', { notify: { quiet: { on: true, from: (min + 1430) % 1440, to: (min + 10) % 1440, tz: 'Asia/Seoul' } } });
  await a.ask('msg:send', { roomId: af, body: '방해 금지' });
  await a.ask('call:end', { callId: (await a.ask('call:invite', { peerId: f.id, kind: 'audio' })).callId });
  await sleep(500);
  check('방해 금지 시간에는 대화도 전화도 푸시로 울리지 않는다', push.pushed.length === 0, push.pushed.map((x) => x.body));
  await f.ask('profile:update', { notify: { quiet: { on: true, from: (min + 60) % 1440, to: (min + 120) % 1440, tz: 'Asia/Seoul' } } });
  await a.ask('msg:send', { roomId: af, body: '방해 금지 아님' });
  await sleep(500);
  check('방해 금지 시간이 아니면 다시 온다', push.pushed.length === 1);
  check('이상한 시간대는 받지 않고 원래 것을 쓴다', (await f.ask('profile:update', { notify: { quiet: { tz: 'Mars/Base' } } })).me.notify.quiet.tz === 'Asia/Seoul');

  console.log('로그인 기기 관리');
  const phone = newPhone();
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
  const g1 = await register('라온', phone, undefined, IPHONE);
  const g2 = await register('라온', phone, undefined, 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36');
  const g3 = await register('라온', phone);
  const d1 = await connect(g1.token, g1.me.id);
  const d2 = await connect(g2.token, g2.me.id);
  await d2.ask('push:subscribe', push.subFor('/d2'));
  const devs = (await d1.ask('device:list')).devices;
  check('로그인한 기기를 볼 수 있다', devs.length === 3 && devs[0].current && devs[0].name === '아이폰 Safari' && devs.some((d: any) => d.name === '안드로이드 Chrome' && !d.current), devs);
  await d1.ask('device:remove', { id: devs.find((d: any) => d.name.startsWith('안드로이드')).id });
  await sleep(400);
  check('다른 기기를 로그아웃시키면 곧바로 끊기고 다시 들어올 수 없다', d2.socket.disconnected && d2.seen('session:ended').length === 1 && !!(await tryConnect(g2.token)));
  check('로그아웃한 기기로는 푸시도 가지 않는다', (await peek.get('SELECT COUNT(*) AS c FROM push_subs WHERE user_id = $1', g1.me.id)).c === 0);
  const rest = await d1.ask('device:remove', { others: true });
  check('지금 기기만 남기고 모두 로그아웃할 수 있다', rest.devices.length === 1 && rest.devices[0].current && !!(await tryConnect(g3.token)) && d1.socket.connected);
  check('남의 기기는 로그아웃시킬 수 없다', (await s.ask('device:remove', { id: rest.devices[0].id })).ok && d1.socket.connected && !(await tryConnect(g1.token)));
  await peek.run('UPDATE sessions SET last_seen_at = 1 WHERE user_id = $1', g1.me.id);
  check('90일 동안 쓰지 않은 로그인은 만료된다', !!(await tryConnect(g1.token)));

  console.log('통화 중 다시 연결');
  const p = await join('마루');
  const q = await join('바다');
  await talk(p, q);
  await sleep(100); // 접속 기록은 0.025초마다 묶여 적힌다
  const inv = await p.ask('call:invite', { peerId: q.id, kind: 'audio' });
  const call: string = inv.callId;
  check('서로 말한 사이에 전화가 이어진다', !!call && (await q.ask('call:accept', { callId: call })).ok, inv);
  q.socket.disconnect();
  check('통화 중 상대 연결이 끊기면 끝내지 않고 알려 준다', (await p.waitFor('call:gone'))?.callId === call && p.seen('call:closed').length === 0);
  const q2 = await connect(q.token, q.id);
  const resumed = await q2.ask('call:resume', { callId: call });
  check('다시 붙으면 하던 통화를 이어받는다', resumed.ok && !!(await p.waitFor('call:back')), resumed);
  p.socket.emit('call:signal', { callId: call, data: { sdp: 'restart' } });
  check('이어받은 뒤에는 새 연결로 연결 정보가 온다', (await q2.waitFor('call:signal'))?.data.sdp === 'restart');
  await sleep(2600);
  check('돌아왔으면 시간이 지나도 끊기지 않는다', p.seen('call:closed').length === 0);
  check('남의 통화는 이어받을 수 없다', (await s.ask('call:resume', { callId: call })).ok === false);
  q2.socket.disconnect();
  const lost = await until(p, 'call:closed', (d) => d.callId === call, 6000);
  check('끝내 돌아오지 않으면 통화를 끝낸다', lost?.reason === 'lost', lost);
  const p2 = await connect(q.token, q.id);
  check('끝난 통화는 이어받을 수 없다', (await p2.ask('call:resume', { callId: call })).code === 'call_over');

  console.log('동네 대화방');
  const made = await p.ask('group:create', { ...HERE, title: '시청 앞 산책' });
  const gid: string = made.room?.id;
  check('동네 대화방을 만들 수 있다', made.ok && made.room.kind === 'group' && made.room.title === '시청 앞 산책' && made.room.ownerId === p.id && made.room.memberCount === 1, made);
  const spot = await peek.get('SELECT lat, lng FROM rooms WHERE id = $1', gid);
  check('만든 사람의 정확한 위치는 저장하지 않는다', spot.lat === 37.57 && spot.lng === 126.98, spot);
  const found = (await s.ask('group:nearby', HERE)).groups;
  check('근처 사람이 찾을 수 있고 위치 대신 거리만 온다', found.length === 1 && found[0].id === gid && found[0].distance <= 800 && !('lat' in found[0]) && found[0].joined === false, found);
  const FAR = { lat: 37.65, lng: 126.978 };
  check('먼 곳에서는 찾을 수도 들어갈 수도 없다', (await s.ask('group:nearby', FAR)).groups.length === 0 && (await s.ask('group:join', { roomId: gid, ...FAR })).ok === false);
  check('들어오지 않은 사람은 읽지도 쓰지도 못한다', (await s.ask('room:history', { roomId: gid })).ok === false && (await s.ask('msg:send', { roomId: gid, body: '끼어들기' })).ok === false);
  await p.ask('msg:send', { roomId: gid, body: '아무도 없을 때 한 말' });
  await sleep(20);
  const joined = await s.ask('group:join', { roomId: gid, ...HERE });
  await a.ask('group:join', { roomId: gid, ...HERE });
  await p2.ask('group:join', { roomId: gid, ...HERE });
  const hello = await until(p, 'msg:new', (d) => d.message.kind === 'system' && d.message.body.includes('다온'));
  check('들어오면 모두에게 알려진다', joined.ok && !!hello && !!(await until(p, 'room:meta', (d) => d.memberCount === 4)));
  check('들어오기 전의 대화는 보이지 않는다', !(await s.ask('room:history', { roomId: gid })).messages.some((m: any) => m.body === '아무도 없을 때 한 말'));
  await s.ask('msg:send', { roomId: gid, body: '모두 안녕하세요' });
  const g = await until(a, 'msg:new', (d) => d.message.body === '모두 안녕하세요');
  check('한 말이 모두에게 간다', g?.from.nickname === '다온' && g.patch.id === gid && !!(await until(p, 'msg:new', (d) => d.message.body === '모두 안녕하세요')) && !!(await until(p2, 'msg:new', (d) => d.message.body === '모두 안녕하세요')));
  check('같이 들어와 있다고 전화를 걸거나 친구가 될 수는 없다', (await s.ask('call:invite', { peerId: p.id, kind: 'audio' })).code === 'chat_first' && (await s.ask('friend:request', { userId: p.id })).ok === false);
  check('들어온 사람을 볼 수 있다', (await a.ask('group:members', { roomId: gid })).members.map((m: any) => m.nickname).join() === '마루,다온,가온,바다');
  await a.ask('block', { userId: s.id });
  await sleep(200);
  await s.ask('msg:send', { roomId: gid, body: '차단당한 사람의 말' });
  await a.ask('msg:send', { roomId: gid, body: '차단한 사람의 말' });
  await sleep(200);
  const sees = async (c: Client, text: string) => c.seen('msg:new').some((d) => d.message.body === text) || (await c.ask('room:history', { roomId: gid })).messages.some((m: any) => m.body === text);
  check('차단한 사이는 동네 대화방에서도 서로의 말이 보이지 않는다', !(await sees(a, '차단당한 사람의 말')) && !(await sees(s, '차단한 사람의 말')) && (await sees(p, '차단당한 사람의 말')) && (await sees(p, '차단한 사람의 말')));
  const rep = await p2.ask('report', { userId: s.id, reason: 'spam', roomId: gid });
  const evidence = JSON.parse((await peek.get('SELECT evidence FROM reports WHERE target_id = $1', s.id)).evidence);
  check('동네 대화방에서 신고하면 그 사람의 말만 붙는다', rep.ok && evidence.length >= 2 && evidence.every((m: any) => m.senderId === s.id), evidence);
  const names = async (c: Client) => ((await c.ask('room:history', { roomId: gid })).users ?? []).map((u: any) => u.id);
  check('지난 대화를 읽으면 말한 사람의 이름이 함께 오고, 차단한 사람은 빠진다', (await names(p2)).includes(s.id) && !(await names(a)).includes(s.id), await names(a));
  check('방장이 아니면 내보낼 수 없다', (await a.ask('group:kick', { roomId: gid, userId: p2.id })).ok === false);
  await p.ask('group:kick', { roomId: gid, userId: s.id });
  check('방장이 내보내면 방에서 빠지고 다시 들어올 수 없다', (await until(s, 'room:deleted', (d) => d.roomId === gid))?.kicked === true && (await s.ask('group:join', { roomId: gid, ...HERE })).ok === false && (await s.ask('group:nearby', HERE)).groups.length === 0);
  await p.ask('room:leave', { roomId: gid });
  check('방장이 나가면 먼저 들어온 사람이 이어받는다', !!(await until(a, 'room:meta', (d) => d.ownerId === a.id && d.memberCount === 2)) && (await p.ask('room:history', { roomId: gid })).ok === false);
  await a.ask('room:leave', { roomId: gid });
  await p2.ask('room:leave', { roomId: gid });
  check('모두 나가면 방이 사라진다', !(await peek.get('SELECT 1 AS x FROM rooms WHERE id = $1', gid)));
  check('방 이름에도 부적절한 말은 쓸 수 없다', (await p.ask('group:create', { ...HERE, title: '씨발방' })).ok === false);

  console.log('화면 오류 수집');
  const oops = { message: "TypeError: Cannot read 'x' of undefined", stack: 'at Room (https://gyeot.example/assets/a.js?token=secret:1:2)\n01012345678', screen: 'chat' };
  await post('/api/client-error', oops);
  await post('/api/client-error', oops);
  const admin = await register('운영자', ADMIN_PHONE);
  const adm = await connect(admin.token, admin.me.id);
  const errs = (await adm.ask('admin:errors')).errors;
  check('같은 오류는 한 줄로 모인다', errs.length === 1 && errs[0].count === 2, errs);
  check('오류에 섞인 주소 뒷부분과 전화번호는 지워진다', !errs[0].stack.includes('secret') && !errs[0].stack.includes('01012345678'), errs[0].stack);
  check('운영자가 아니면 오류를 볼 수 없다', (await s.ask('admin:errors')).ok === false);
  check('확인한 오류를 지울 수 있다', (await adm.ask('admin:error-clear', { id: errs[0].id })).errors.length === 0);
  let refused = 0;
  for (let i = 0; i < 12 * NODES * 3; i++) if ((await post('/api/client-error', { message: `e${i}` })).status === 429) refused++;
  check('한곳에서 오류를 쏟아 내면 막는다', refused > 0, refused);

  if (NODES > 1) {
    console.log('서버 한 대가 통째로 멈췄을 때');
    // 접속 기록은 잠깐 모아서 적히므로 적힐 때까지 기다린다
    const nodeOf = async (c: Client): Promise<string | undefined> => {
      for (let i = 0; i < 60; i++) {
        const row = await peek.get('SELECT node FROM online WHERE socket_id = $1', c.socket.id!);
        if (row) return row.node;
        await sleep(50);
      }
    };
    const x = await join('살아남은이');
    let y = await join('멈춘쪽이');
    for (let i = 0; i < 6 && (await nodeOf(x)) === (await nodeOf(y)); i++) {
      y.socket.close();
      y = await connect(y.token, y.id);
    }
    const [nx, ny] = [await nodeOf(x), await nodeOf(y)];
    check('두 사람이 서로 다른 서버에 붙어 있다', !!nx && !!ny && nx !== ny, [nx, ny]);
    const room = await talk(x, y);
    const sentAt = Date.now();
    const across = await Promise.all([until(x, 'msg:new', (d) => d.message.roomId === room, 1000), until(y, 'msg:new', (d) => d.message.roomId === room, 1000)]);
    check('다른 서버에 붙은 사람에게도 대화가 바로 간다', across.every(Boolean), [across.map(Boolean), Date.now() - sentAt]);
    y.socket.io.opts.reconnection = false;
    const dead = servers[Number(ny!.slice(1)) - 1];
    const pids = (await peek.all<{ pid: number }>('SELECT pid FROM worker_stats WHERE node = $1', ny!)).map((r) => r.pid);
    for (const pid of [dead.pid!, ...pids]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 주 프로세스를 따라 이미 끝났다 */
      }
    }
    const off = await until(x, 'user:online', (d) => d.id === y.id && d.on === false, 25_000);
    check('남은 서버가 알아채고 그쪽 사람들의 접속을 정리한다', !!off && (await peek.get('SELECT COUNT(*) AS c FROM online WHERE node = $1', ny!)).c === 0);
  }
  push.close();
  for (const c of [a, f, f2, s, d1, p, p2, adm]) c.socket.close();
}
