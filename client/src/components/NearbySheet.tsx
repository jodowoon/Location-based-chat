// 내 주변 목록: 가까운 사람과 동네 대화방
import { useCallback, useEffect, useState } from 'react';
import { GROUP_MAX_MEMBERS, GROUP_TITLE_MAX, type NearbyGroup, type NearbyPerson } from '../../../shared/types';
import { createGroup, enterRoom, joinGroup } from '../actions';
import { ask } from '../socket';
import { openProfile, openSheet, setTagFilter, statusOf, useStore } from '../store';
import { chars, fmtDistance } from '../util';
import Avatar from './Avatar';
import Sheet from './Sheet';

export default function NearbySheet({ kind }: { kind: 'people' | 'groups' }) {
  const located = useStore((s) => !!s.myPos);
  return (
    <Sheet label="내 주변" className="tall" onClose={() => openSheet(null)}>
      <div className="seg" role="tablist" aria-label="내 주변">
        <button role="tab" aria-selected={kind === 'people'} className={kind === 'people' ? 'on' : ''} onClick={() => openSheet('people')}>
          가까운 사람
        </button>
        <button role="tab" aria-selected={kind === 'groups'} className={kind === 'groups' ? 'on' : ''} onClick={() => openSheet('groups')}>
          동네 대화방
        </button>
      </div>
      <div className="sheet-scroll">
        {!located ? <p className="sheet-empty">내 위치를 알아야 주변을 찾을 수 있어요. 위치 권한을 허용해 주세요.</p> : kind === 'people' ? <People /> : <Groups />}
      </div>
    </Sheet>
  );
}

/** 지금 내 위치로 물어 온다. 열려 있는 동안 20초마다 새로 읽는다 */
function useNearby<T>(event: string, extra: object, pick: (res: any) => T[]): { list: T[] | null; error: string | null } {
  const [list, setList] = useState<T[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = JSON.stringify(extra);
  const load = useCallback(() => {
    const at = useStore.getState().myPos;
    if (!at) return;
    ask(event, { lat: at.lat, lng: at.lng, ...JSON.parse(key) }).then(
      (res) => {
        setList(pick(res));
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
    // pick 은 늘 같은 일을 하므로 다시 읽을 까닭이 되지 않는다
  }, [event, key]);
  useEffect(() => {
    load();
    const t = setInterval(load, 20_000);
    return () => clearInterval(t);
  }, [load]);
  return { list, error };
}

function People() {
  const tags = useStore((s) => s.tagFilter);
  const { list, error } = useNearby<NearbyPerson>('people:nearby', { tags }, (r) => r.people);

  return (
    <>
      {tags.length > 0 && (
        <p className="filter-note">
          <span>{tags.join(', ')}에 관심 있는 사람만 보고 있어요</span>
          <button className="link" onClick={() => setTagFilter([])}>
            모두 보기
          </button>
        </p>
      )}
      {!list ? (
        <p className="sheet-empty">{error ?? '가까운 사람을 찾는 중이에요'}</p>
      ) : list.length === 0 ? (
        <p className="sheet-empty">{tags.length ? '5km 안에 같은 관심사를 가진 사람이 없어요' : '5km 안에 위치를 공개한 사람이 없어요'}</p>
      ) : (
        <ul className="rows people">
          {list.map(({ user, distance, online, friend }) => (
            <li key={user.id}>
              <button className="row" onClick={() => openProfile(user)}>
                <Avatar user={user} size={46} online={online} />
                <span className="row-main">
                  <b>
                    {user.nickname}
                    {friend && <span className="tag">친구</span>}
                  </b>
                  <span className={`row-preview${statusOf(user) || user.bio || user.tags.length ? '' : ' muted'}`}>
                    {statusOf(user) || user.bio || user.tags.join(', ') || '소개가 없어요'}
                  </span>
                </span>
                <span className="row-side distance">{fmtDistance(distance)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Groups() {
  const { list, error } = useNearby<NearbyGroup>('group:nearby', {}, (r) => r.groups);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (job: (at: { lat: number; lng: number }) => Promise<boolean>) => {
    const at = useStore.getState().myPos;
    if (!at || busy) return;
    setBusy(true);
    await job(at);
    setBusy(false);
  };

  return (
    <>
      <form
        className="new-group"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim()) void run((at) => createGroup(title.trim(), at));
        }}
      >
        <input
          value={title}
          onChange={(e) => chars(e.target.value) <= GROUP_TITLE_MAX && setTitle(e.target.value)}
          placeholder="새 대화방 이름"
          aria-label="새 대화방 이름"
          enterKeyHint="done"
        />
        <button className="btn primary" disabled={!title.trim() || busy}>
          만들기
        </button>
      </form>
      <p className="sheet-note">3km 안에 있는 사람이 찾아 들어올 수 있어요. 방을 만든 정확한 위치는 보이지 않아요.</p>
      {!list ? (
        <p className="sheet-empty">{error ?? '동네 대화방을 찾는 중이에요'}</p>
      ) : list.length === 0 ? (
        <p className="sheet-empty">아직 이 동네에 대화방이 없어요. 첫 대화방을 만들어 보세요.</p>
      ) : (
        <ul className="rows groups">
          {list.map((g) => (
            <li key={g.id} className="row">
              <Avatar user={{ id: g.id, nickname: g.title, avatar: null }} size={46} square />
              <span className="row-main">
                <b>{g.title}</b>
                <span className="row-preview">
                  {g.memberCount}명, {g.distance < 1000 ? '1km 안' : `약 ${Math.round(g.distance / 1000)}km`}
                </span>
              </span>
              {g.joined ? (
                <button className="chip ghost" onClick={() => enterRoom(g.id)}>
                  열기
                </button>
              ) : (
                <button className="chip" disabled={busy || g.memberCount >= GROUP_MAX_MEMBERS} onClick={() => run((at) => joinGroup(g.id, at))}>
                  {g.memberCount >= GROUP_MAX_MEMBERS ? '가득 참' : '들어가기'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
