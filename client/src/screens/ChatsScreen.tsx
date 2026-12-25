import { useState } from 'react';
import { enterRoom } from '../actions';
import { enablePush } from '../push';
import Avatar from '../components/Avatar';
import { serverNow, setTab, useStore } from '../store';
import { fmtListTime, fmtRemain, previewOf } from '../util';

export default function ChatsScreen() {
  const rooms = useStore((s) => s.rooms);
  const online = useStore((s) => s.online);
  const friends = useStore((s) => s.friends);
  const ttl = useStore((s) => s.ttlMs);
  const meId = useStore((s) => s.me?.id);
  useStore((s) => s.clock);
  const pushState = useStore((s) => s.pushState);
  const [nudgeHidden, setNudgeHidden] = useState(() => localStorage.getItem('locchat.pushNudge') === 'hidden');

  const now = serverNow();
  const list = Object.values(rooms).sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return (
    <div className="page">
      <header className="page-head">
        <h1>채팅</h1>
        <p>대화와 대화방은 24시간이 지나면 사라져요</p>
      </header>

      {pushState === 'off' && !nudgeHidden && (
        <div className="nudge">
          <span>알림을 켜면 누가 말을 걸 때 바로 알 수 있어요</span>
          <button className="chip" onClick={() => enablePush()}>
            알림 켜기
          </button>
          <button
            className="nudge-close"
            aria-label="닫기"
            onClick={() => {
              localStorage.setItem('locchat.pushNudge', 'hidden');
              setNudgeHidden(true);
            }}
          >
            나중에
          </button>
        </div>
      )}

      {list.length === 0 ? (
        <div className="empty">
          <h2>아직 대화방이 없어요</h2>
          <p>지도에서 가까운 사람을 눌러 말을 걸면 여기에 대화방이 생겨요.</p>
          <button className="btn primary" onClick={() => setTab('map')}>
            지도에서 사람 찾기
          </button>
        </div>
      ) : (
        <ul className="rows">
          {list.map((r) => {
            const left = r.expiresAt - now;
            const last = r.lastMessage;
            return (
              <li key={r.id}>
                <button className="row" onClick={() => enterRoom(r.id)}>
                  <Avatar user={r.peer} size={50} online={!!online[r.peer.id]} ring={left / ttl} />
                  <span className="row-main">
                    <b>
                      {r.peer.nickname}
                      {friends[r.peer.id] && <span className="tag">친구</span>}
                    </b>
                    <span className={`row-preview${last ? '' : ' muted'}`}>
                      {last
                        ? `${last.senderId === meId && last.kind !== 'call' ? '나: ' : ''}${previewOf(last, last.senderId === meId)}`
                        : '아직 나눈 대화가 없어요'}
                    </span>
                  </span>
                  <span className="row-side">
                    <time>{fmtListTime(r.lastActivityAt, now)}</time>
                    {r.unread > 0 ? (
                      <span className="badge">{r.unread > 99 ? '99+' : r.unread}</span>
                    ) : (
                      <small className={left < ttl / 24 ? 'low' : ''}>{fmtRemain(left)}</small>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
