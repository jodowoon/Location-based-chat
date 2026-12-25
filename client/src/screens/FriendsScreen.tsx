import { acceptFriend, declineFriend, startChat } from '../actions';
import Avatar from '../components/Avatar';
import { IconChat } from '../icons';
import { openProfile, setTab, statusOf, useStore } from '../store';

export default function FriendsScreen() {
  const friends = useStore((s) => s.friends);
  const requests = useStore((s) => s.requestsIn);
  const online = useStore((s) => s.online);

  const list = Object.values(friends).sort(
    (a, b) => Number(!!online[b.id]) - Number(!!online[a.id]) || a.nickname.localeCompare(b.nickname, 'ko'),
  );

  return (
    <div className="page">
      <header className="page-head">
        <h1>친구</h1>
        <p>친구는 대화가 사라진 뒤에도 그대로 남아요</p>
      </header>

      {requests.length > 0 && (
        <section>
          <h2 className="section-title">받은 친구 요청 {requests.length}</h2>
          <ul className="rows">
            {requests.map((u) => (
              <li key={u.id} className="row">
                <button className="row-open" onClick={() => openProfile(u)}>
                  <Avatar user={u} size={48} />
                  <span className="row-main">
                    <b>{u.nickname}</b>
                    <span className="row-preview">{u.bio || '친구가 되고 싶어 해요'}</span>
                  </span>
                </button>
                <button className="chip ghost" onClick={() => declineFriend(u.id)}>
                  거절
                </button>
                <button className="chip" onClick={() => acceptFriend(u.id)}>
                  수락
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {list.length === 0 ? (
        requests.length === 0 && (
          <div className="empty">
            <h2>아직 친구가 없어요</h2>
            <p>대화방에서 서로 한 번씩 이야기를 주고받으면 친구로 추가할 수 있어요.</p>
            <button className="btn primary" onClick={() => setTab('map')}>
              지도에서 사람 찾기
            </button>
          </div>
        )
      ) : (
        <section>
          <h2 className="section-title">친구 {list.length}</h2>
          <ul className="rows">
            {list.map((f) => (
              <li key={f.id} className="row">
                <button className="row-open" onClick={() => openProfile(f)}>
                  <Avatar user={f} size={48} online={!!online[f.id]} />
                  <span className="row-main">
                    <b>{f.nickname}</b>
                    <span className={`row-preview${statusOf(f) || f.bio ? '' : ' muted'}`}>{statusOf(f) || f.bio || (online[f.id] ? '접속 중' : '소개가 없어요')}</span>
                  </span>
                </button>
                <button className="icon-btn tint" aria-label={`${f.nickname}님과 대화하기`} onClick={() => startChat(f)}>
                  <IconChat size={22} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
