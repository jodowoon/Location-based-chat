import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MENTION_MAX, MESSAGE_MAX, TRANSLATE_LANGS, parsePoll, type E2eKey, type GroupMember, type ReplyRef } from '../../../shared/types';
import { RISK_TEXT, riskOf } from '../../../shared/risk';
import * as e2e from '../e2e';
import Secret from '../components/Secret';
import {
  acceptFriend,
  blockUser,
  cancelFriendRequest,
  declineFriend,
  leaveRoom,
  muteRoom,
  react,
  requestFriend,
  sendMessage,
  sendPhoto,
  sendSecret,
  sendVoice,
  setNotice,
  translateMessage,
} from '../actions';
import { startCall } from '../call';
import Avatar from '../components/Avatar';
import ForwardSheet from '../components/ForwardSheet';
import MembersSheet from '../components/MembersSheet';
import MessageSheet from '../components/MessageSheet';
import Poll from '../components/Poll';
import PollSheet from '../components/PollSheet';
import { Recorder, VoiceBubble } from '../components/Voice';
import { useBack } from '../back';
import { retryMedia, useMedia } from '../media';
import { retry } from '../outbox';
import { canRecord } from '../voice';
import {
  IconAlert, IconBack, IconBellOff, IconClose, IconDown, IconForward, IconImage, IconLock, IconMic, IconMore, IconPhone, IconPin, IconSearch, IconSend, IconSmile, IconUp,
  IconUserPlus, IconVideo,
} from '../icons';
import { getLang } from '../lang';
import { closeRoomAlerts } from '../push';
import { ask, loadAll, loadOlder, send } from '../socket';
import { closeRoom, confirmDialog, dropUnsent, friendStateOf, openPhoto, openProfile, openReport, openSheet, patchRoom, serverNow, toast, useStore, type AnyMessage } from '../store';
import { callText, copyText, emojiOnly, faceOf, fmtDay, fmtTime, nameOf, parseCall, previewOf, richParts } from '../util';

const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;

/** 그 글이 있는 곳으로 가서 잠깐 밝힌다. 화면에 없으면 false */
function showMessage(id: number): boolean {
  const el = document.getElementById(`m${id}`);
  if (!el) return false;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash');
  requestAnimationFrame(() => el.classList.add('flash'));
  return true;
}

/** 번역한 글. wait: 받는 중 */
type Translated = Record<number, { text?: string; wait?: boolean }>;

const EMOJI = [...'😀😂🥹😊😍🥰😘😎🤔😅😭😡🥺😴🤗🙏👍👏🙌👋💪🫶❤️💜🔥✨🎉☕🍺🍜🌙'.matchAll(/\p{Extended_Pictographic}\uFE0F?/gu)].map((m) => m[0]);

export default function ChatRoom({ roomId }: { roomId: string }) {
  const room = useStore((s) => s.rooms[roomId]);
  const landed = useStore((s) => s.messages[roomId]);
  const unsent = useStore((s) => s.unsent);
  const more = useStore((s) => !!s.more[roomId]);
  const people = useStore((s) => s.people);
  const blocked = useStore((s) => s.blocked);
  const connected = useStore((s) => s.connected);
  const membersOpen = useStore((s) => s.sheet === 'members');
  const meId = useStore((s) => s.me?.id);
  const canTranslate = useStore((s) => s.canTranslate);
  const peerId = room?.peer?.id;
  const group = room?.kind === 'group';
  const online = useStore((s) => !!peerId && !!s.online[peerId]);
  const friendState = useStore((s) => (peerId ? friendStateOf(s, peerId) : 'none'));
  const canCall = useStore((s) => !!peerId && (!!room?.canFriend || !!s.friends[peerId]));
  const typing = useStore((s) => s.typing[roomId]);
  const typingUntil = typing?.until ?? 0;
  useStore((s) => s.clock);

  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [picked, setPicked] = useState<AnyMessage | null>(null);
  const [reply, setReply] = useState<ReplyRef | null>(null);
  const [recording, setRecording] = useState(false);
  const [forward, setForward] = useState<AnyMessage | null>(null);
  const [pollOpen, setPollOpen] = useState(false);
  /** 비밀 메시지로 쓰는 중이면 받는 기기들 */
  const [secret, setSecret] = useState<E2eKey[] | null>(null);
  const [safety, setSafety] = useState<string | null>(null);
  /** 조심하라는 안내를 닫은 메시지 */
  const [riskSeen, setRiskSeen] = useState(0);
  /** 이 기기에서 푼, 상대가 보낸 비밀 메시지. 조심 안내는 서버가 아니라 여기서 보므로 비밀 메시지에도 뜬다 */
  const [plain, setPlain] = useState<Record<number, string>>({});
  const onPlain = useRef((id: number, text: string) => setPlain((p) => (p[id] === text ? p : { ...p, [id]: text }))).current;
  const [translated, setTranslated] = useState<Translated>({});
  // 대화 검색
  const [finding, setFinding] = useState(false);
  const [find, setFind] = useState('');
  const [findAt, setFindAt] = useState(0);
  const [findLoading, setFindLoading] = useState(false);
  // 부르기(@): 단체방에 있는 사람들, 지금 고르는 중인 낱말, 이 글에서 부른 사람들
  const [members, setMembers] = useState<GroupMember[] | null>(null);
  const [calling, setCalling] = useState<string | null>(null);
  const called = useRef(new Map<string, string>());
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const lastTyping = useRef(0);
  const [, setTick] = useState(0);

  // 입력 중 표시는 3초 뒤 스스로 꺼진다
  useEffect(() => {
    if (typingUntil <= Date.now()) return;
    const t = setTimeout(() => setTick((n) => n + 1), typingUntil - Date.now() + 50);
    return () => clearTimeout(t);
  }, [typingUntil]);
  const peerTyping = typingUntil > Date.now();

  // 올라간 대화 뒤에 아직 보내는 중인 내 메시지를 잇는다
  const messages: AnyMessage[] | undefined = useMemo(() => landed && [...landed, ...unsent.filter((m) => m.roomId === roomId)], [landed, unsent, roomId]);

  // 새 대화가 오면 맨 아래로 — 단, 위로 올려 지난 대화를 읽는 중이면 그대로 둔다.
  // 위쪽에 지난 대화가 더 붙으면 늘어난 만큼 내려서 보던 자리를 지킨다.
  const count = messages?.length ?? 0;
  const firstId = landed?.[0]?.id;
  const before = useRef<{ id: number | undefined; height: number }>({ id: undefined, height: 0 });
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const was = before.current;
    if (was.id !== undefined && firstId !== undefined && firstId < was.id) el.scrollTop += el.scrollHeight - was.height;
    else if (stick.current) el.scrollTop = el.scrollHeight;
    before.current = { id: firstId, height: el.scrollHeight };
  }, [count, firstId, landed, peerTyping, friendState, room?.canFriend, reply]);

  // 자판이 올라오거나 이모티콘 창이 열려 목록이 짧아져도 맨 아래를 보고 있었다면 그대로 맨 아래를 본다
  const shown = !!room;
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const watch = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [shown]);

  // 검색어에 맞는 글들 (오래된 것부터). 가장 최근 것에서 시작해 위로 올라간다
  const q = find.trim().toLowerCase();
  const hits = useMemo(
    () =>
      q
        ? (landed ?? []).filter((m) => (m.kind === 'text' && m.body.toLowerCase().includes(q)) || (m.kind === 'poll' && (parsePoll(m.body)?.q ?? '').toLowerCase().includes(q))).map((m) => m.id)
        : [],
    [landed, q],
  );
  const hitId = hits.length ? hits[Math.min(hits.length - 1, Math.max(0, hits.length - 1 - findAt))] : undefined;
  useEffect(() => {
    if (hitId !== undefined) {
      stick.current = false;
      showMessage(hitId);
    }
  }, [hitId]);
  const closeFind = () => {
    setFinding(false);
    setFind('');
    setFindAt(0);
  };
  const openFind = async () => {
    setFinding(true);
    setFindLoading(true);
    await loadAll(roomId); // 서버에는 잠긴 글만 있어, 이 기기에 받아 둔 대화에서 찾는다
    setFindLoading(false);
  };

  useBack(menu, () => setMenu(false));
  useBack(finding, closeFind);
  useBack(!!forward, () => setForward(null));
  useBack(pollOpen, () => setPollOpen(false));
  useBack(emoji, () => setEmoji(false));
  useBack(recording, () => setRecording(false));
  useBack(!!picked, () => setPicked(null));

  // 화면으로 돌아오면 그동안 온 대화를 읽음 처리
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void closeRoomAlerts(roomId, peerId);
      send('msg:read', { roomId });
      patchRoom(roomId, { unread: 0 });
    };
    void closeRoomAlerts(roomId, peerId);
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [roomId, peerId]);

  if (!room) return null;
  const peer = room.peer;
  const risk = (() => {
    if (!peer || friendState === 'friends') return null;
    for (const m of (messages ?? []).slice(-12).reverse()) {
      if (m.senderId !== peer.id || m.id <= riskSeen) continue;
      const said = m.kind === 'text' ? m.body : m.kind === 'secret' ? plain[m.id] : undefined;
      const kind = said ? riskOf(said) : null;
      if (kind) return { id: m.id, kind };
    }
    return null;
  })();
  const title = nameOf(room);
  const owner = group && room.ownerId === meId;
  const notice = room.notice;
  /** 말한 사람. 단체방에서 이미 나간 사람은 이름을 모를 수 있다 */
  const person = (id: string) => (peer?.id === id ? peer : people[id]);
  const label = (id: string) => (id === meId ? '나' : (person(id)?.nickname ?? '나간 사람'));
  const toBottom = () => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };
  const takeReply = () => {
    const ref = reply ?? undefined;
    stick.current = true;
    setReply(null);
    return ref;
  };

  /** 비밀 메시지를 켠다: 두 사람의 기기 열쇠를 받아 오고, 상대 기기가 바뀌었으면 먼저 알린다 */
  const turnSecret = async () => {
    if (secret) return setSecret(null);
    if (!peer) return;
    if (!e2e.supported) return toast('이 브라우저에서는 비밀 메시지를 쓸 수 없어요', 'error');
    try {
      const keys = await e2e.keysOf(roomId);
      if (!keys.some((k) => k.userId === peer.id)) return toast(`${peer.nickname}님이 앱을 새로 열면 비밀 메시지를 보낼 수 있어요`);
      const on = () => {
        e2e.acceptPeer(keys, peer.id);
        setSecret(keys);
        inputRef.current?.focus();
      };
      if (e2e.peerChanged(keys, peer.id)) {
        confirmDialog({
          title: `${peer.nickname}님의 기기가 바뀌었어요`,
          body: '새 휴대폰으로 바꿨거나 다시 로그인했을 때 생기는 일이에요. 다만 누군가 끼어든 것일 수도 있으니, 걱정되면 대화방 메뉴의 안전 번호를 상대와 맞춰 보세요.',
          confirmLabel: '계속 보내기',
          onConfirm: on,
        });
      } else on();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const showSafety = async () => {
    try {
      const keys = await e2e.keysOf(roomId);
      if (!peer || !keys.some((k) => k.userId === peer.id)) return toast('상대가 앱을 새로 열면 안전 번호를 볼 수 있어요');
      setSafety(await e2e.safetyNumber(keys));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const submit = () => {
    const body = text.trim();
    if (!body) return;
    setText('');
    setEmoji(false);
    if (inputRef.current) inputRef.current.style.height = 'auto';
    if (secret) {
      // 보내지 못하면 쓴 글을 돌려놓는다
      void sendSecret(roomId, body, secret, takeReply()).then((ok) => !ok && setText((now) => now || body));
      inputRef.current?.focus();
      return;
    }
    const mentions = [...called.current].filter(([name]) => body.includes(`@${name}`)).map(([, id]) => id).slice(0, MENTION_MAX);
    called.current.clear();
    setCalling(null);
    sendMessage(roomId, body, takeReply(), mentions);
    inputRef.current?.focus();
  };

  /** 커서 앞의 '@낱말' 을 찾는다 */
  const watchCall = (value: string, caret: number) => {
    if (!group) return;
    const hit = /(?:^|\s)@([^\s@]{0,12})$/.exec(value.slice(0, caret));
    setCalling(hit ? hit[1] : null);
    if (hit && !members) ask<{ members: GroupMember[] }>('group:members', { roomId }).then((r) => setMembers(r.members), () => undefined);
  };
  const pickCall = (m: GroupMember) => {
    const el = inputRef.current;
    const caret = el?.selectionStart ?? text.length;
    const head = text.slice(0, caret).replace(/@[^\s@]*$/, `@${m.nickname} `);
    called.current.set(m.nickname, m.id);
    setCalling(null);
    onInput(head + text.slice(caret));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(head.length, head.length);
    });
  };
  const callList = calling === null ? [] : (members ?? []).filter((m) => m.id !== meId && m.nickname.toLowerCase().startsWith(calling.toLowerCase())).slice(0, 6);

  const jumpTo = async (id: number) => {
    stick.current = false;
    if (showMessage(id)) return;
    await loadAll(roomId);
    requestAnimationFrame(() => showMessage(id) || toast('지금은 볼 수 없는 메시지예요'));
  };

  const translate = async (m: AnyMessage) => {
    const to = getLang();
    setTranslated((t) => ({ ...t, [m.id]: { wait: true } }));
    try {
      const out = await translateMessage(m.id, to);
      setTranslated((t) => ({ ...t, [m.id]: { text: out } }));
    } catch (e) {
      setTranslated(({ [m.id]: _gone, ...rest }) => rest);
      toast((e as Error).message, 'error');
    }
  };

  const onInput = (value: string) => {
    setText(value);
    const el = inputRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
    }
    if (value && Date.now() - lastTyping.current > 2000) {
      lastTyping.current = Date.now();
      send('typing', { roomId });
    }
  };

  const now = serverNow();
  // 상대가 읽은 내 마지막 대화 — 그 아래에만 '읽음'을 붙인다
  let lastMineRead: number | undefined;
  for (const m of messages ?? []) {
    if (m.senderId === meId && !m.state && !group && m.createdAt <= room.peerReadAt) lastMineRead = m.id;
  }

  return (
    <section className="room" aria-label={group ? `${title} 대화방` : `${title}님과의 대화`}>
      {finding && (
        <header className="room-head find-head">
          <button className="icon-btn" aria-label="검색 닫기" onClick={closeFind}>
            <IconBack />
          </button>
          <input
            autoFocus
            type="search"
            value={find}
            placeholder="이 대화방에서 찾기"
            aria-label="대화 검색"
            enterKeyHint="search"
            onChange={(e) => {
              setFind(e.target.value);
              setFindAt(0);
            }}
            onKeyDown={(e) => e.key === 'Enter' && hits.length > 0 && setFindAt((n) => (n + 1) % hits.length)}
          />
          <span className="find-count" aria-live="polite">
            {findLoading ? '불러오는 중' : !q ? '' : hits.length ? `${Math.min(findAt, hits.length - 1) + 1}/${hits.length}` : '없어요'}
          </span>
          <button className="icon-btn" aria-label="이전 결과" disabled={findAt >= hits.length - 1} onClick={() => setFindAt((n) => n + 1)}>
            <IconUp size={22} />
          </button>
          <button className="icon-btn" aria-label="다음 결과" disabled={findAt <= 0 || !hits.length} onClick={() => setFindAt((n) => n - 1)}>
            <IconDown size={22} />
          </button>
        </header>
      )}
      <header className="room-head" hidden={finding}>
        <button className="icon-btn" aria-label="뒤로" onClick={closeRoom}>
          <IconBack />
        </button>
        <button className="room-peer" onClick={() => (peer ? openProfile(peer) : openSheet('members'))}>
          <Avatar user={faceOf(room)} size={38} online={online} square={group} />
          <span>
            <b>
              {title}
              {friendState === 'friends' && <span className="tag">친구</span>}
              {peer?.caution ? <span className="tag warn">주의</span> : peer?.fresh && <span className="tag new">새 계정</span>}
              {room.muted && <IconBellOff size={14} />}
            </b>
            <small>{!connected ? '다시 연결하는 중' : group ? `${room.memberCount}명` : online ? '접속 중' : '지금은 접속해 있지 않아요'}</small>
          </span>
        </button>
        {peer && (
          <>
            <button className={`icon-btn${canCall ? '' : ' locked'}`} aria-label="음성통화" aria-disabled={!canCall} onClick={() => startCall(peer, 'audio')}>
              <IconPhone size={22} />
            </button>
            <button className={`icon-btn${canCall ? '' : ' locked'}`} aria-label="영상통화" aria-disabled={!canCall} onClick={() => startCall(peer, 'video')}>
              <IconVideo size={23} />
            </button>
          </>
        )}
        <button className="icon-btn" aria-label="더 보기" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
          <IconMore />
        </button>
        {menu && (
          <>
            <div className="menu-scrim" onClick={() => setMenu(false)} />
            <div className="menu" role="menu">
              <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  void muteRoom(roomId, !room.muted);
                }}
              >
                {room.muted ? '알림 켜기' : '알림 끄기'}
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  void openFind();
                }}
              >
                대화 검색
              </button>
              {group && (
                <>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      setPollOpen(true);
                    }}
                  >
                    투표 만들기
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      openSheet('members');
                    }}
                  >
                    들어와 있는 사람
                  </button>
                </>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  confirmDialog({
                    title: '대화방을 나갈까요?',
                    body: group ? '나만 나가고 다른 사람들의 대화는 그대로 남아요.' : '나눈 대화가 두 사람 모두에게서 바로 지워져요.',
                    confirmLabel: '나가기',
                    danger: true,
                    onConfirm: () => leaveRoom(roomId),
                  });
                }}
              >
                대화방 나가기
              </button>
              {peer && (
                <>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      void showSafety();
                    }}
                  >
                    비밀 메시지 안전 번호
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      openReport(peer);
                    }}
                  >
                    신고
                  </button>
                  <button
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setMenu(false);
                      confirmDialog({
                        title: `${peer.nickname}님을 차단할까요?`,
                        body: '서로 지도에서 보이지 않고, 대화와 통화를 걸 수 없어요. 이 대화방도 지워져요.',
                        confirmLabel: '차단',
                        danger: true,
                        onConfirm: () => blockUser(peer),
                      });
                    }}
                  >
                    차단
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </header>

      {notice && (
        <div className="notice-bar">
          <button className="notice-open" onClick={() => void jumpTo(notice.id)}>
            <IconPin size={17} />
            <span>
              <b>공지</b>
              {notice.body}
            </span>
          </button>
          {owner && (
            <button
              className="icon-btn"
              aria-label="공지 내리기"
              onClick={() => confirmDialog({ title: '공지를 내릴까요?', body: '글은 대화에 그대로 남아요.', confirmLabel: '내리기', onConfirm: () => setNotice(roomId, null) })}
            >
              <IconClose size={18} />
            </button>
          )}
        </div>
      )}

      {peer && friendState !== 'friends' && (
        <div className={`friend-bar${room.canFriend ? ' open' : ''}`}>
          {friendState === 'received' ? (
            <>
              <span>{peer.nickname}님이 친구 요청을 보냈어요</span>
              <button className="chip ghost" onClick={() => declineFriend(peer.id)}>
                거절
              </button>
              <button className="chip" onClick={() => acceptFriend(peer.id)}>
                수락
              </button>
            </>
          ) : friendState === 'sent' ? (
            <>
              <span>친구 요청을 보냈어요. 상대가 수락하면 친구가 돼요</span>
              <button className="chip ghost" onClick={() => cancelFriendRequest(peer.id)}>
                요청 취소
              </button>
            </>
          ) : room.canFriend ? (
            <>
              <span>서로 대화를 나눴어요. 이제 친구로 추가할 수 있어요</span>
              <button className="chip" onClick={() => requestFriend(peer)}>
                <IconUserPlus size={16} /> 친구 추가
              </button>
            </>
          ) : (
            <>
              <IconLock size={15} />
              <span>서로 한 번씩 대화를 나누면 친구 추가와 통화를 할 수 있어요</span>
            </>
          )}
        </div>
      )}

      <div
        className="room-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (more && el.scrollTop < 240) void loadOlder(roomId);
        }}
      >
        <p className="room-rule">대화는 보낸 지 24시간이 지나면 사라져요</p>
        {more && <p className="room-rule">지난 대화를 불러오는 중이에요</p>}
        {!messages && <p className="room-empty">대화를 불러오는 중이에요</p>}
        {messages?.length === 0 && <p className="room-empty">{group ? '아직 나눈 대화가 없어요' : `${title}님에게 먼저 인사를 건네 보세요`}</p>}
        {messages?.map((m, i) => {
          const prev = messages[i - 1];
          const next = messages[i + 1];
          const mine = m.senderId === meId;
          const day = fmtDay(m.createdAt, now);
          const newDay = !prev || fmtDay(prev.createdAt, now) !== day;
          const minute = Math.floor(m.createdAt / 60_000);
          const key = m.clientId ?? m.id;
          if (m.kind === 'system') {
            return (
              <Fragment key={key}>
                {newDay && <p className="room-day">{day}</p>}
                <p className="room-notice">{m.body}</p>
              </Fragment>
            );
          }
          if (m.kind === 'call') {
            const log = parseCall(m.body);
            const missed = log && log.result === 'missed' && !mine;
            return (
              <Fragment key={key}>
                {newDay && <p className="room-day">{day}</p>}
                <p className={`call-log${missed ? ' missed' : ''}`}>
                  {log?.kind === 'video' ? <IconVideo size={15} /> : <IconPhone size={14} />}
                  <span>{log ? callText(log, mine) : '통화'}</span>
                  <time>{fmtTime(m.createdAt)}</time>
                  {missed && peer && (
                    <button className="link" onClick={() => startCall(peer, log.kind)}>
                      다시 걸기
                    </button>
                  )}
                </p>
              </Fragment>
            );
          }
          const sameGroup = (o: AnyMessage | undefined) =>
            !!o && !['call', 'system'].includes(o.kind) && o.senderId === m.senderId && Math.floor(o.createdAt / 60_000) === minute;
          const first = newDay || !sameGroup(prev);
          const last = !sameGroup(next);
          const who = person(m.senderId);
          return (
            <Fragment key={key}>
              {newDay && <p className="room-day">{day}</p>}
              {group && first && !mine && <p className="msg-name">{label(m.senderId)}</p>}
              <div
                id={`m${m.id}`}
                className={`msg${mine ? ' mine' : ''}${first ? ' first' : ''}${last ? ' last' : ''}${m.state === 'sending' ? ' pending' : ''}${m.state === 'failed' ? ' failed' : ''}`}
              >
                {!mine && (
                  <span className="msg-face">
                    {first && who && (
                      <button aria-label={`${who.nickname} 프로필`} onClick={() => openProfile(who)}>
                        <Avatar user={who} size={32} />
                      </button>
                    )}
                  </span>
                )}
                <Body
                  m={m}
                  mine={mine}
                  meId={meId}
                  from={label(m.senderId)}
                  replyName={m.replyTo ? label(m.replyTo.senderId) : ''}
                  replyHidden={!!m.replyTo && blocked.some((u) => u.id === m.replyTo!.senderId)}
                  find={q}
                  focused={m.id === hitId}
                  calls={(m.mentions ?? []).map((id) => `${id === meId ? '!' : ''}${id === meId ? (useStore.getState().me?.nickname ?? '') : (person(id)?.nickname ?? '')}`).join('\n')}
                  tr={translated[m.id]}
                  onPick={setPicked}
                  onLoad={toBottom}
                  onPlain={onPlain}
                />
                {m.state === 'failed' ? (
                  <span className="msg-failed">
                    <IconAlert size={15} />
                    <button onClick={() => retry(m.clientId!)}>다시 보내기</button>
                    <button onClick={() => dropUnsent(m.clientId!)}>지우기</button>
                  </span>
                ) : m.state === 'sending' && !connected ? (
                  <span className="msg-meta">연결되면 보내요</span>
                ) : (
                  last && (
                    <span className="msg-meta">
                      {m.id === lastMineRead && <em>읽음</em>}
                      <time>{fmtTime(m.createdAt)}</time>
                    </span>
                  )
                )}
              </div>
              {m.state === 'failed' && m.why && <p className="msg-why">{m.why}</p>}
            </Fragment>
          );
        })}
        {peerTyping && (
          <div className="msg first last">
            <span className="msg-face">
              {person(typing!.userId) && <Avatar user={person(typing!.userId)!} size={32} />}
            </span>
            <p className="bubble typing" aria-label={`${typing!.name}님이 입력 중`}>
              <i />
              <i />
              <i />
            </p>
          </div>
        )}
      </div>

      {emoji && (
        <div className="emoji-panel" role="group" aria-label="이모티콘">
          {EMOJI.map((e) => (
            <button
              key={e}
              type="button"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => text.length + e.length <= MESSAGE_MAX && onInput(text + e)}
            >
              {e}
            </button>
          ))}
        </div>
      )}
      {callList.length > 0 && (
        <ul className="call-list" aria-label="부를 사람">
          {callList.map((m) => (
            <li key={m.id}>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => pickCall(m)}>
                <Avatar user={m} size={28} />
                {m.nickname}
              </button>
            </li>
          ))}
        </ul>
      )}
      {reply && (
        <div className="reply-bar">
          <span>
            <b>{reply.senderId === meId ? '내 메시지에 답장' : `${label(reply.senderId)}님에게 답장`}</b>
            <small>{previewOf(reply, reply.senderId === meId)}</small>
          </span>
          <button className="icon-btn" aria-label="답장 취소" onClick={() => setReply(null)}>
            <IconClose size={19} />
          </button>
        </div>
      )}
      {risk && (
        <div className="risk-bar" role="status">
          <IconAlert size={18} />
          <span>{RISK_TEXT[risk.kind]}</span>
          <button className="icon-btn" aria-label="안내 닫기" onClick={() => setRiskSeen(risk.id)}>
            <IconClose size={17} />
          </button>
        </div>
      )}
      {secret && (
        <p className="secret-bar">
          <IconLock size={13} /> 비밀 메시지로 보내요. 두 사람의 기기에서만 읽을 수 있고 운영자도 볼 수 없어요.
        </p>
      )}
      {recording && <Recorder onDone={() => setRecording(false)} onSend={(data, sec) => sendVoice(roomId, data, sec, takeReply())} />}
      <form
        hidden={recording}
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            void sendPhoto(roomId, file, takeReply());
          }}
        />
        <button type="button" className="tool" aria-label="사진 보내기" onClick={() => fileRef.current?.click()}>
          <IconImage size={23} />
        </button>
        {peer && (
          <button type="button" className={`tool${secret ? ' on' : ''}`} aria-label="비밀 메시지" aria-pressed={!!secret} onClick={() => void turnSecret()}>
            <IconLock size={21} />
          </button>
        )}
        <button type="button" className={`tool${emoji ? ' on' : ''}`} aria-label="이모티콘" aria-expanded={emoji} onClick={() => setEmoji((v) => !v)}>
          <IconSmile size={23} />
        </button>
        <textarea
          ref={inputRef}
          rows={1}
          value={text}
          maxLength={MESSAGE_MAX}
          placeholder={secret ? '비밀 메시지 보내기' : '메시지 보내기'}
          aria-label="메시지"
          enterKeyHint={coarse ? 'enter' : 'send'}
          onChange={(e) => {
            onInput(e.target.value);
            watchCall(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={(e) => {
            // 컴퓨터에서는 Enter 로 보내고, 휴대폰에서는 줄바꿈 (한글 조합 중에는 보내지 않는다)
            if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {!text.trim() && canRecord() && !secret ? (
          <button
            type="button"
            className="send mic"
            aria-label="음성 메시지 녹음"
            onClick={() => {
              setEmoji(false);
              setRecording(true);
            }}
          >
            <IconMic size={21} />
          </button>
        ) : (
          <button className="send" aria-label="보내기" disabled={!text.trim()} onMouseDown={(e) => e.preventDefault()}>
            <IconSend size={21} />
          </button>
        )}
      </form>

      {membersOpen && group && <MembersSheet roomId={roomId} />}
      {picked && (
        <MessageSheet
          message={picked}
          onClose={() => setPicked(null)}
          onReply={() => {
            setReply({ id: picked.id, senderId: picked.senderId, kind: picked.kind, body: picked.body });
            inputRef.current?.focus();
          }}
          onForward={() => setForward(picked)}
          onTranslate={canTranslate ? () => void translate(picked) : undefined}
          onNotice={owner ? () => void setNotice(roomId, picked.id) : undefined}
          onCopy={async () => {
            const plain = meId ? await e2e.open(picked, meId).catch(() => null) : null;
            toast(plain !== null && (await copyText(plain)) ? '복사했어요' : '복사하지 못했어요');
          }}
        />
      )}
      {safety && (
        <div className="scrim" onClick={() => setSafety(null)}>
          <section className="sheet safety-sheet" role="dialog" aria-modal="true" aria-label="안전 번호" onClick={(e) => e.stopPropagation()}>
            <span className="sheet-grip" />
            <h2 className="sheet-title">안전 번호</h2>
            <p className="safety-number">{safety}</p>
            <p className="sheet-note">
              {peer?.nickname}님의 화면에도 같은 숫자가 보이면, 두 사람 사이에 끼어든 사람이 없다는 뜻이에요. 만나서 보거나 전화로 불러 맞춰 보세요. 어느 한쪽이
              기기를 바꾸면 숫자도 바뀌어요.
            </p>
            <button className="btn primary wide" onClick={() => setSafety(null)}>
              확인
            </button>
          </section>
        </div>
      )}
      {forward && <ForwardSheet message={forward} onClose={() => setForward(null)} />}
      {pollOpen && <PollSheet roomId={roomId} onClose={() => setPollOpen(false)} />}
    </section>
  );
}

interface BodyProps {
  m: AnyMessage;
  mine: boolean;
  meId: string | undefined;
  from: string;
  replyName: string;
  replyHidden: boolean;
  /** 검색어 */
  find: string;
  /** 지금 보고 있는 검색 결과다 */
  focused: boolean;
  /** 이 글에서 부른 이름들 (줄마다 하나, 나를 부른 것은 ! 로 시작) */
  calls: string;
  tr: Translated[number] | undefined;
  onPick: (m: AnyMessage) => void;
  onLoad: () => void;
  onPlain: (id: number, text: string) => void;
}

/** 말풍선 하나. 길게 누르거나(휴대폰) 오른쪽 단추를 누르면(컴퓨터) 메뉴가 나온다 */
const Body = memo(
  function Body({ m, mine, meId, from, replyName, replyHidden, find, focused, calls, tr, onPick, onLoad, onPlain }: BodyProps) {
    const timer = useRef(0);
    const held = useRef(false);
    const pickable = !m.state && m.kind !== 'deleted';
    const pick = () => {
      held.current = true;
      navigator.vibrate?.(12);
      onPick(m);
    };
    const cancel = () => clearTimeout(timer.current);
    useEffect(() => cancel, []);

    const r = m.replyTo;
    const goTo = () => r && showMessage(r.id);
    const names = calls ? calls.split('\n').filter((n) => n.replace('!', '')).map((n) => ({ name: n.replace(/^!/, ''), me: n.startsWith('!') })) : [];

    return (
      <div
        className="msg-body"
        {...(pickable && {
          onPointerDown: () => {
            held.current = false;
            cancel();
            timer.current = window.setTimeout(pick, 450);
          },
          onPointerUp: cancel,
          onPointerCancel: cancel,
          onPointerMove: (e: React.PointerEvent) => (Math.abs(e.movementX) > 3 || Math.abs(e.movementY) > 3) && cancel(),
          onContextMenu: (e: React.MouseEvent) => {
            e.preventDefault();
            cancel();
            if (!held.current) pick();
          },
          // 길게 눌러 메뉴를 연 손가락을 떼면서 사진이나 링크까지 열리지 않게
          onClickCapture: (e: React.MouseEvent) => {
            if (!held.current) return;
            held.current = false;
            e.preventDefault();
            e.stopPropagation();
          },
        })}
      >
        {r && (
          <button className="quote" onClick={goTo}>
            <b>{replyHidden ? '답장' : replyName}</b>
            <span>{replyHidden ? '볼 수 없는 메시지예요' : previewOf(r, r.senderId === meId)}</span>
          </button>
        )}
        {m.fwd && (
          <span className="fwd">
            <IconForward size={12} /> 전달된 메시지
          </span>
        )}
        {m.kind === 'secret' ? (
          <Secret m={m} meId={meId} onLoad={onLoad} onPlain={mine ? undefined : onPlain} />
        ) : m.kind === 'poll' ? (
          <Poll m={m} mine={mine} />
        ) : m.kind === 'image' ? (
          <Photo url={m.body} alt={mine ? '내가 보낸 사진' : `${from}님이 보낸 사진`} onLoad={onLoad} />
        ) : m.kind === 'voice' ? (
          <VoiceBubble url={m.body} sec={m.sec ?? 1} mine={mine} />
        ) : m.kind === 'deleted' ? (
          <p className="bubble deleted">삭제된 메시지예요</p>
        ) : (
          <p className={`bubble${emojiOnly(m.body) ? ' big' : ''}${focused ? ' found' : ''}`}>
            {richParts(m.body, names, find).map((x, i) => {
              const inner = x.hit ? <mark key={i}>{x.text}</mark> : x.text;
              return x.href ? (
                <a key={i} href={x.href} target="_blank" rel="noopener noreferrer nofollow" draggable={false}>
                  {inner}
                </a>
              ) : x.mention ? (
                <b key={i} className={`at${x.mention === 'me' ? ' me' : ''}`}>
                  {x.text}
                </b>
              ) : (
                inner
              );
            })}
          </p>
        )}
        {tr && (
          <p className="translated" lang={getLang()}>
            <small>{TRANSLATE_LANGS[getLang()]} 번역</small>
            {tr.wait ? '번역하는 중이에요' : tr.text}
          </p>
        )}
        {m.reactions && Object.keys(m.reactions).length > 0 && (
          <div className="reactions">
            {Object.entries(m.reactions).map(([e, ids]) => (
              <button key={e} aria-pressed={!!meId && ids.includes(meId)} aria-label={`${e} ${ids.length}명`} onClick={() => react(m.id, e)}>
                {e}
                {ids.length > 1 && <span>{ids.length}</span>}
              </button>
            ))}
          </div>
        )}
        {pickable && (
          <button className="msg-more" aria-label="메시지 메뉴" onClick={() => onPick(m)}>
            <IconMore size={16} />
          </button>
        )}
      </div>
    );
  },
  (a, b) =>
    a.m === b.m && a.meId === b.meId && a.from === b.from && a.replyName === b.replyName && a.replyHidden === b.replyHidden &&
    a.find === b.find && a.focused === b.focused && a.calls === b.calls && a.tr === b.tr,
);

function Photo({ url, alt, onLoad }: { url: string; alt: string; onLoad: () => void }) {
  const src = useMedia(url);
  if (src === 'gone') return <p className="bubble deleted">사라진 사진이에요</p>;
  if (src === 'error') {
    return (
      <button className="bubble deleted" onClick={retryMedia}>
        사진을 불러오지 못했어요. 눌러서 다시 받기
      </button>
    );
  }
  return (
    <button className="photo-bubble" aria-label="사진 크게 보기" onClick={() => openPhoto(url)}>
      {src ? <img src={src} alt={alt} draggable={false} onLoad={onLoad} /> : <span className="photo-wait" />}
    </button>
  );
}
