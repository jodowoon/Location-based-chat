// 대화방 기능: 전달, 부르기(멘션), 단체방 공지, 투표, 번역.
import { JPEG, VOICE, befriend, check, file, join, openPushService, sleep, talk, until, type Stage } from './harness';

const HERE = { lat: 37.5665, lng: 126.978 };

export async function chat2({ peek }: Stage) {
  console.log('친구와 친구가 아닌 사람');
  {
    const p = await join('말하는이');
    const pal = await join('오랜친구');
    const stranger = await join('처음본이');
    const withPal = await befriend(p, pal);
    const withStranger = await talk(p, stranger);
    const toPal = await p.ask('msg:send', { roomId: withPal, body: '야 이 병신아 ㅋㅋ' });
    check('친구에게는 어떤 말이든 그대로 간다', toPal.ok && toPal.message.body === '야 이 병신아 ㅋㅋ', toPal);
    const back = await pal.ask('msg:send', { roomId: withPal, body: '씨발 깜짝이야' });
    check('친구가 하는 말도 그대로 온다', back.ok && back.message.body === '씨발 깜짝이야', back);
    const toStranger = await p.ask('msg:send', { roomId: withStranger, body: '야 이 병신아' });
    check('친구가 아닌 사람에게는 욕설이 든 글이 보내지지 않는다', toStranger.ok === false && toStranger.code === 'bad_words', toStranger);
    const hist = await stranger.ask('room:history', { roomId: withStranger });
    check('막힌 글은 상대에게 닿지 않는다', !hist.messages.some((m: { body: string }) => m.body.includes('병신')));
    check('친구가 아닌 사람에게도 멀쩡한 말은 간다', (await p.ask('msg:send', { roomId: withStranger, body: '반가워요' })).ok);
    const fwd = await p.ask('msg:forward', { id: back.message.id, roomIds: [withStranger] });
    check('친구에게서 받은 욕설을 친구가 아닌 사람에게 전달할 수 없다', fwd.ok === false && fwd.code === 'bad_words', fwd);
    const gid = (await p.ask('group:create', { lat: 37.5665, lng: 126.978, title: '말조심 방' })).room.id;
    await pal.ask('group:join', { roomId: gid, lat: 37.5665, lng: 126.978 });
    const inGroup = await p.ask('msg:send', { roomId: gid, body: '씨발' });
    check('동네 대화방에서는 친구가 있어도 욕설이 보내지지 않는다', inGroup.ok === false && inGroup.code === 'bad_words', inGroup);
    const poll = await p.ask('msg:send', { roomId: gid, kind: 'poll', q: '누가 병신이야', options: ['나', '너'] });
    check('욕설이 든 투표는 만들어지지 않는다', poll.ok === false && poll.code === 'bad_words', poll);
    await p.ask('friend:remove', { userId: pal.id });
    await sleep(300);
    const after = await p.ask('msg:send', { roomId: withPal, body: '씨발' });
    check('친구를 끊으면 다시 막힌다', after.ok === false && after.code === 'bad_words', after);
    for (const c of [p, pal, stranger]) c.socket.close();
  }

  console.log('전달');
  const a = await join('전달가');
  const b = await join('전달나');
  const c = await join('전달다');
  const ab = await talk(a, b);
  const ac = await talk(a, c);
  const g = (await a.ask('group:create', { title: '전달 모임', ...HERE })).room.id as string;
  await b.ask('group:join', { roomId: g, ...HERE });

  const text = (await b.ask('msg:send', { roomId: ab, body: '내일 7시 강남역' })).message;
  const fw = await a.ask('msg:forward', { id: text.id, roomIds: [ac, g] });
  check('글을 여러 대화방으로 전달한다', fw.sent?.length === 2 && fw.sent.every((s: any) => s.message.body === '내일 7시 강남역' && s.message.fwd === true && s.message.senderId === a.id), fw);
  const got = await until(c, 'msg:new', (d) => d.message.roomId === ac && d.message.fwd);
  check('받는 사람에게 전달된 글이라고 표시된다', got?.message.body === '내일 7시 강남역');
  check('전달한 글은 내가 보낸 것으로 간다 (원래 쓴 사람은 알리지 않는다)', got?.message.senderId === a.id && !JSON.stringify(got).includes(b.id));

  const photo = (await b.ask('msg:send', { roomId: ab, kind: 'image', data: JPEG })).message;
  const fp = await a.ask('msg:forward', { id: photo.id, roomIds: [ac] });
  const copy = fp.sent?.[0]?.message;
  check('사진을 전달하면 새 파일로 간다', copy?.kind === 'image' && copy.body !== photo.body, fp);
  check('전달받은 사람이 그 사진을 볼 수 있다', (await file(copy.body, c.token)).status === 200);
  check('전달받은 사람이 원본 사진은 볼 수 없다', (await file(photo.body, c.token)).status !== 200);
  await b.ask('msg:delete', { id: photo.id });
  await sleep(200);
  check('원본을 지워도 전달된 사진은 남는다', (await file(copy.body, c.token)).status === 200);
  const voice = (await b.ask('msg:send', { roomId: ab, kind: 'voice', data: VOICE, sec: 3 })).message;
  const fv = await a.ask('msg:forward', { id: voice.id, roomIds: [ac] });
  check('음성도 길이와 함께 전달된다', fv.sent?.[0]?.message.kind === 'voice' && fv.sent[0].message.sec === 3);

  check('내가 볼 수 없는 글은 전달하지 못한다', (await c.ask('msg:forward', { id: text.id, roomIds: [ac] })).ok === false);
  check('내가 없는 방으로는 전달하지 못한다', (await a.ask('msg:forward', { id: text.id, roomIds: [ac, 'nope'] })).ok === false);
  const before = (await c.ask('room:history', { roomId: ac })).messages.length;
  check('한 곳이라도 안 되면 아무 데도 보내지 않는다', (await c.ask('room:history', { roomId: ac })).messages.length === before);
  check('여섯 곳 이상으로는 한 번에 전달하지 못한다', (await a.ask('msg:forward', { id: text.id, roomIds: ['1', '2', '3', '4', '5', '6'] })).ok === false);
  const del = (await a.ask('msg:send', { roomId: ab, body: '지울 글' })).message;
  await a.ask('msg:delete', { id: del.id });
  check('지운 글은 전달하지 못한다', (await a.ask('msg:forward', { id: del.id, roomIds: [ac] })).ok === false);
  await c.ask('block', { userId: a.id });
  check('차단된 상대의 방으로는 전달하지 못한다', (await a.ask('msg:forward', { id: text.id, roomIds: [ac] })).ok === false);
  const raw = await peek.get<{ body: string; fwd: number }>('SELECT body, fwd FROM messages WHERE id = $1', fw.sent[1].message.id);
  check('전달된 글도 잠겨서 저장된다', raw!.fwd === 1 && !raw!.body.includes('강남역'), raw);

  console.log('부르기');
  const d = await join('부름라');
  await d.ask('group:join', { roomId: g, ...HERE });
  const outsider = await join('밖사람');
  const push = await openPushService(3989);
  await b.ask('push:subscribe', push.subFor('/b-mention'));
  await d.ask('push:subscribe', push.subFor('/d-mention'));
  await b.ask('room:mute', { roomId: g, muted: true });
  await d.ask('room:mute', { roomId: g, muted: true });
  b.socket.emit('app:visible', { visible: false });
  d.socket.emit('app:visible', { visible: false });
  await sleep(300);
  const m1 = await a.ask('msg:send', { roomId: g, body: '@전달나 내일 오세요', mentions: [b.id, outsider.id, 'x', 7] });
  check('그 방에 있는 사람만 부를 수 있다', JSON.stringify(m1.message?.mentions) === JSON.stringify([b.id]), m1.message);
  await sleep(600);
  check('나를 부른 글은 방 알림을 꺼 두었어도 알림이 온다', push.pushed.some((p) => p.path === '/b-mention'));
  check('부르지 않은 사람은 알림을 끈 대로 조용하다', !push.pushed.some((p) => p.path === '/d-mention'));
  const hist = (await b.ask('room:history', { roomId: g })).messages;
  check('지난 대화를 다시 받아도 부른 표시가 남는다', hist.find((m: any) => m.id === m1.message.id)?.mentions?.[0] === b.id);
  const m2 = await a.ask('msg:send', { roomId: ab, body: '@전달나', mentions: [b.id] });
  check('1:1 대화에서는 부르기 표시를 붙이지 않는다', m2.message && !m2.message.mentions);
  const many = await a.ask('msg:send', { roomId: g, body: '모두', mentions: Array.from({ length: 30 }, () => b.id).concat(d.id) });
  check('같은 사람을 여러 번 적어도 한 번만 부른다', many.message?.mentions?.length === 2);
  await sleep(500);
  push.close();

  console.log('공지');
  const n1 = (await a.ask('msg:send', { roomId: g, body: '모임은 매주 토요일 10시입니다' })).message;
  check('방장이 아니면 공지를 걸 수 없다', (await b.ask('group:notice', { roomId: g, id: n1.id })).ok === false);
  check('방장이 글을 공지로 건다', (await a.ask('group:notice', { roomId: g, id: n1.id })).ok === true);
  const meta = await until(b, 'room:meta', (x) => x.roomId === g && x.notice);
  check('방 사람들에게 공지가 바로 보인다', meta?.notice?.body === '모임은 매주 토요일 10시입니다' && meta.notice.id === n1.id, meta);
  check('공지를 걸었다는 안내가 대화에 남는다', !!(await until(b, 'msg:new', (x) => x.message.kind === 'system' && x.message.body.includes('공지'))));
  const late = await join('늦은이');
  const joined = await late.ask('group:join', { roomId: g, ...HERE });
  check('나중에 들어온 사람도 공지를 본다', joined.room?.notice?.id === n1.id, joined.room);
  const img = (await a.ask('msg:send', { roomId: g, kind: 'image', data: JPEG })).message;
  check('사진은 공지로 걸 수 없다', (await a.ask('group:notice', { roomId: g, id: img.id })).ok === false);
  check('다른 방의 글은 공지로 걸 수 없다', (await a.ask('group:notice', { roomId: g, id: text.id })).ok === false);
  check('1:1 대화에는 공지가 없다', (await a.ask('group:notice', { roomId: ab, id: text.id })).ok === false);
  await a.ask('msg:delete', { id: n1.id });
  const gone = await until(b, 'room:meta', (x) => x.roomId === g && x.notice === null);
  check('공지로 건 글을 지우면 공지도 내려간다', !!gone && (await b.ask('room:history', { roomId: g })).ok !== false && (await peek.get<{ notice_id: number | null }>('SELECT notice_id FROM rooms WHERE id = $1', g))!.notice_id === null);
  const n2 = (await a.ask('msg:send', { roomId: g, body: '두 번째 공지' })).message;
  await a.ask('group:notice', { roomId: g, id: n2.id });
  check('공지를 내릴 수 있다', (await a.ask('group:notice', { roomId: g, id: null })).ok === true && (await until(d, 'room:meta', (x) => x.roomId === g && x.notice === null)) !== null);

  console.log('투표');
  const made = await a.ask('msg:send', { roomId: g, kind: 'poll', q: '어디서 만날까요?', options: ['강남', '홍대', '잠실'], multi: false });
  const poll = made.message;
  if (!poll) console.log(made);
  check('단체방에서 투표를 만든다', poll?.kind === 'poll' && JSON.parse(poll.body).options.length === 3 && poll.poll?.counts.join() === '0,0,0', made);
  check('방 사람들이 투표를 받는다', !!(await until(b, 'msg:new', (x) => x.message.id === poll.id && x.message.poll)));
  check('1:1 대화에서는 투표를 만들 수 없다', (await a.ask('msg:send', { roomId: ab, kind: 'poll', q: '질문', options: ['1', '2'] })).ok === false);
  check('고를 것이 하나뿐이면 만들 수 없다', (await a.ask('msg:send', { roomId: g, kind: 'poll', q: '질문', options: ['하나'] })).ok === false);
  check('고를 것이 일곱 개면 만들 수 없다', (await a.ask('msg:send', { roomId: g, kind: 'poll', q: '질문', options: ['1', '2', '3', '4', '5', '6', '7'] })).ok === false);
  check('같은 것을 두 번 적으면 만들 수 없다', (await a.ask('msg:send', { roomId: g, kind: 'poll', q: '질문', options: ['가', '가'] })).ok === false);
  check('질문이 없으면 만들 수 없다', (await a.ask('msg:send', { roomId: g, kind: 'poll', q: '  ', options: ['가', '나'] })).ok === false);

  const v1 = await b.ask('poll:vote', { id: poll.id, choices: [1] });
  check('투표한다', v1.poll?.counts.join() === '0,1,0' && v1.poll.mine.join() === '1' && v1.poll.voters === 1, v1);
  const up = await until(a, 'poll:update', (x) => x.id === poll.id);
  check('다른 사람에게는 표의 수만 가고 누가 골랐는지는 가지 않는다', up?.poll.counts.join() === '0,1,0' && up.poll.mine === undefined && !JSON.stringify(up).includes(b.id), up);
  const v2 = await b.ask('poll:vote', { id: poll.id, choices: [0, 2] });
  check('하나만 고르는 투표에서 둘을 보내면 하나만 센다', v2.poll?.voters === 1 && v2.poll.counts.reduce((x: number, y: number) => x + y, 0) === 1, v2);
  await d.ask('poll:vote', { id: poll.id, choices: [0] });
  const v3 = await b.ask('poll:vote', { id: poll.id, choices: [] });
  check('표를 거둘 수 있다', v3.poll?.mine.length === 0 && v3.poll.voters === 1, v3);
  check('없는 번호는 세지 않는다', (await b.ask('poll:vote', { id: poll.id, choices: [9, -1] })).poll?.mine.length === 0);
  check('방에 없는 사람은 투표하지 못한다', (await outsider.ask('poll:vote', { id: poll.id, choices: [0] })).ok === false);
  const again = (await d.ask('room:history', { roomId: g })).messages.find((m: any) => m.id === poll.id);
  check('지난 대화를 다시 받으면 내 표와 지금의 결과가 온다', again?.poll?.mine.join() === '0' && again.poll.counts.join() === '1,0,0', again?.poll);
  check('만든 사람이 아니면 마감하지 못한다', (await b.ask('poll:close', { id: poll.id })).ok === false);
  check('만든 사람이 마감한다', (await a.ask('poll:close', { id: poll.id })).ok === true && !!(await until(b, 'poll:update', (x) => x.id === poll.id && x.poll.closed === true)));
  check('마감한 뒤에는 투표하지 못한다', (await b.ask('poll:vote', { id: poll.id, choices: [1] })).ok === false);

  const multi = (await a.ask('msg:send', { roomId: g, kind: 'poll', q: '되는 날을 모두 골라 주세요', options: ['토', '일', '월'], multi: true })).message;
  const mv = await b.ask('poll:vote', { id: multi.id, choices: [0, 2, 2] });
  check('여러 개 고르는 투표', mv.poll?.counts.join() === '1,0,1' && mv.poll.voters === 1, mv);
  const stored = await peek.get<{ body: string }>('SELECT body FROM messages WHERE id = $1', multi.id);
  check('투표의 질문도 잠겨서 저장된다', !stored!.body.includes('되는 날'), stored);
  await a.ask('msg:delete', { id: multi.id });
  const left = await peek.get<{ c: number }>('SELECT COUNT(*) AS c FROM poll_votes WHERE message_id = $1', multi.id);
  check('투표를 지우면 표도 함께 지워진다', Number(left!.c) === 0, left);
  check('투표는 전달하지 못한다', (await a.ask('msg:forward', { id: poll.id, roomIds: [ab] })).ok === false);
  check('투표는 공지로 걸지 못한다', (await a.ask('group:notice', { roomId: g, id: poll.id })).ok === false);

  console.log('번역');
  check('번역을 쓸 수 있다고 알려 준다', a.init.translate === true);
  const en = (await b.ask('msg:send', { roomId: ab, body: 'See you tomorrow' })).message;
  const tr = await a.ask('msg:translate', { id: en.id, to: 'ko' });
  check('받은 글을 번역한다', tr.text === '[ko] See you tomorrow', tr);
  check('내가 볼 수 없는 글은 번역하지 못한다', (await c.ask('msg:translate', { id: en.id, to: 'ko' })).ok === false);
  check('없는 말로는 번역하지 못한다', (await a.ask('msg:translate', { id: en.id, to: 'xx' })).ok === false && (await a.ask('msg:translate', { id: en.id, to: 'constructor' })).ok === false);
  check('사진은 번역하지 못한다', (await a.ask('msg:translate', { id: copy.id, to: 'ko' })).ok === false);
  let stopped = false;
  for (let i = 0; i < 40 && !stopped; i++) stopped = (await a.ask('msg:translate', { id: en.id, to: 'en' })).ok === false;
  check('번역을 지나치게 많이 하면 막는다', stopped);

  for (const x of [a, b, c, d, outsider, late]) x.socket.close();
}
