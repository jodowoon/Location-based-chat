import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MESSAGE_MAX } from '../../../shared/types';
import {
  acceptFriend,
  blockUser,
  cancelFriendRequest,
  declineFriend,
  leaveRoom,
  requestFriend,
  sendMessage,
  sendPhoto,
} from '../actions';
import { startCall } from '../call';
import Avatar from '../components/Avatar';
import { IconBack, IconImage, IconLock, IconMore, IconPhone, IconSend, IconSmile, IconUserPlus, IconVideo } from '../icons';
import { send } from '../socket';
import { closeRoom, confirmDialog, friendStateOf, openPhoto, openProfile, openReport, patchRoom, serverNow, useStore } from '../store';
import { callText, emojiOnly, fmtDay, fmtTime, parseCall } from '../util';

const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;

const EMOJI = [...'😀😂🥹😊😍🥰😘😎🤔😅😭😡🥺😴🤗🙏👍👏🙌👋💪🫶❤️💜🔥✨🎉☕🍺🍜🌙'.matchAll(/\p{Extended_Pictographic}\uFE0F?/gu)].map((m) => m[0]);

export default function ChatRoom({ roomId }: { roomId: string }) {
  const room = useStore((s) => s.rooms[roomId]);
  const messages = useStore((s) => s.messages[roomId]);
  const meId = useStore((s) => s.me?.id);
  const online = useStore((s) => (room ? !!s.online[room.peer.id] : false));
  const friendState = useStore((s) => (room ? friendStateOf(s, room.peer.id) : 'none'));
  const canCall = useStore((s) => (room ? room.canFriend || !!s.friends[room.peer.id] : false));
  const typingUntil = useStore((s) => s.typing[roomId] ?? 0);
  useStore((s) => s.clock);

  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const [emoji, setEmoji] = useState(false);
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

  // 새 대화가 오면 맨 아래로 — 단, 위로 올려 지난 대화를 읽는 중이면 그대로 둔다
  const count = messages?.length ?? 0;
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [count, peerTyping, friendState, room?.canFriend]);

  // 화면으로 돌아오면 그동안 온 대화를 읽음 처리
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      send('msg:read', { roomId });
      patchRoom(roomId, { unread: 0 });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [roomId]);

  if (!room) return null;
  const peer = room.peer;

  const submit = () => {
    const body = text.trim();
    if (!body) return;
    stick.current = true;
    setText('');
    setEmoji(false);
    if (inputRef.current) inputRef.current.style.height = 'auto';
    sendMessage(roomId, body);
    inputRef.current?.focus();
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
    if (m.senderId === meId && !m.pending && m.createdAt <= room.peerReadAt) lastMineRead = m.id;
  }

  return (
    <section className="room" aria-label={`${peer.nickname}님과의 대화`}>
      <header className="room-head">
        <button className="icon-btn" aria-label="뒤로" onClick={closeRoom}>
          <IconBack />
        </button>
        <button className="room-peer" onClick={() => openProfile(peer)}>
          <Avatar user={peer} size={38} online={online} />
          <span>
            <b>
              {peer.nickname}
              {friendState === 'friends' && <span className="tag">친구</span>}
            </b>
            <small>{online ? '접속 중' : '지금은 접속해 있지 않아요'}</small>
          </span>
        </button>
        <button className={`icon-btn${canCall ? '' : ' locked'}`} aria-label="음성통화" aria-disabled={!canCall} onClick={() => startCall(peer, 'audio')}>
          <IconPhone size={22} />
        </button>
        <button className={`icon-btn${canCall ? '' : ' locked'}`} aria-label="영상통화" aria-disabled={!canCall} onClick={() => startCall(peer, 'video')}>
          <IconVideo size={23} />
        </button>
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
                  confirmDialog({
                    title: '대화방을 나갈까요?',
                    body: '나눈 대화가 두 사람 모두에게서 바로 지워져요.',
                    confirmLabel: '나가기',
                    danger: true,
                    onConfirm: () => leaveRoom(roomId),
                  });
                }}
              >
                대화방 나가기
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
            </div>
          </>
        )}
      </header>

      {friendState !== 'friends' && (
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
        }}
      >
        <p className="room-rule">대화는 보낸 지 24시간이 지나면 사라져요</p>
        {!messages && <p className="room-empty">대화를 불러오는 중이에요</p>}
        {messages?.length === 0 && <p className="room-empty">{peer.nickname}님에게 먼저 인사를 건네 보세요</p>}
        {messages?.map((m, i) => {
          const prev = messages[i - 1];
          const next = messages[i + 1];
          const mine = m.senderId === meId;
          const day = fmtDay(m.createdAt, now);
          const newDay = !prev || fmtDay(prev.createdAt, now) !== day;
          const minute = Math.floor(m.createdAt / 60_000);
          if (m.kind === 'call') {
            const log = parseCall(m.body);
            const missed = log && log.result === 'missed' && !mine;
            return (
              <Fragment key={m.id}>
                {newDay && <p className="room-day">{day}</p>}
                <p className={`call-log${missed ? ' missed' : ''}`}>
                  {log?.kind === 'video' ? <IconVideo size={15} /> : <IconPhone size={14} />}
                  <span>{log ? callText(log, mine) : '통화'}</span>
                  <time>{fmtTime(m.createdAt)}</time>
                  {missed && (
                    <button className="link" onClick={() => startCall(peer, log.kind)}>
                      다시 걸기
                    </button>
                  )}
                </p>
              </Fragment>
            );
          }
          const sameGroup = (o: typeof m | undefined) => !!o && o.kind !== 'call' && o.senderId === m.senderId && Math.floor(o.createdAt / 60_000) === minute;
          const first = newDay || !sameGroup(prev);
          const last = !sameGroup(next);
          return (
            <Fragment key={m.id}>
              {newDay && <p className="room-day">{day}</p>}
              <div className={`msg${mine ? ' mine' : ''}${first ? ' first' : ''}${last ? ' last' : ''}${m.pending ? ' pending' : ''}`}>
                {!mine && <span className="msg-face">{first && <Avatar user={peer} size={32} />}</span>}
                {m.kind === 'image' ? (
                  <button className="photo-bubble" aria-label="사진 크게 보기" onClick={() => openPhoto(m.body)}>
                    <img
                      src={m.body}
                      alt={mine ? '내가 보낸 사진' : `${peer.nickname}님이 보낸 사진`}
                      onLoad={() => {
                        const el = listRef.current;
                        if (el && stick.current) el.scrollTop = el.scrollHeight;
                      }}
                    />
                  </button>
                ) : (
                  <p className={`bubble${emojiOnly(m.body) ? ' big' : ''}`}>{m.body}</p>
                )}
                {last && (
                  <span className="msg-meta">
                    {m.id === lastMineRead && <em>읽음</em>}
                    <time>{fmtTime(m.createdAt)}</time>
                  </span>
                )}
              </div>
            </Fragment>
          );
        })}
        {peerTyping && (
          <div className="msg first last">
            <span className="msg-face">
              <Avatar user={peer} size={32} />
            </span>
            <p className="bubble typing" aria-label="입력 중">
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
      <form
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
            stick.current = true;
            sendPhoto(roomId, file);
          }}
        />
        <button type="button" className="tool" aria-label="사진 보내기" onClick={() => fileRef.current?.click()}>
          <IconImage size={23} />
        </button>
        <button type="button" className={`tool${emoji ? ' on' : ''}`} aria-label="이모티콘" aria-expanded={emoji} onClick={() => setEmoji((v) => !v)}>
          <IconSmile size={23} />
        </button>
        <textarea
          ref={inputRef}
          rows={1}
          value={text}
          maxLength={MESSAGE_MAX}
          placeholder="메시지 보내기"
          aria-label="메시지"
          enterKeyHint={coarse ? 'enter' : 'send'}
          onChange={(e) => onInput(e.target.value)}
          onKeyDown={(e) => {
            // 컴퓨터에서는 Enter 로 보내고, 휴대폰에서는 줄바꿈 (한글 조합 중에는 보내지 않는다)
            if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <button className="send" aria-label="보내기" disabled={!text.trim()} onMouseDown={(e) => e.preventDefault()}>
          <IconSend size={21} />
        </button>
      </form>
    </section>
  );
}
