import { useEffect, useState } from 'react';
import { blockUser, removeFriend, startChat } from '../actions';
import { startCall } from '../call';
import { IconChat, IconPhone, IconVideo } from '../icons';
import { ask } from '../socket';
import { canCallOf, closeProfile, confirmDialog, friendStateOf, openReport, serverNow, statusOf, toast, updateUser, useStore } from '../store';
import { fmtAgo } from '../util';
import Avatar from './Avatar';
import { TagList } from './Tags';

export default function ProfileSheet() {
  const user = useStore((s) => s.profile);
  const friendState = useStore((s) => (s.profile ? friendStateOf(s, s.profile.id) : 'none'));
  const canCall = useStore((s) => (s.profile ? canCallOf(s, s.profile.id) : false));
  const [status, setStatus] = useState<{ online: boolean; lastSeenAt: number | null } | 'unknown' | null>(null);
  const userId = user?.id;

  useEffect(() => {
    setStatus(null);
    if (!userId) return;
    let alive = true;
    ask<{ user: typeof user; online: boolean; lastSeenAt: number | null }>('user:get', { id: userId })
      .then((res) => {
        if (!alive) return;
        setStatus({ online: res.online, lastSeenAt: res.lastSeenAt });
        if (res.user) updateUser(res.user);
      })
      .catch((e: Error & { code?: string }) => {
        if (!alive) return;
        if (e.code === 'offline') return setStatus('unknown');
        toast(e.message, 'error');
        closeProfile();
      });
    return () => {
      alive = false;
    };
  }, [userId]);

  if (!user) return null;

  const online = status !== null && status !== 'unknown' && status.online;
  const statusText = !status
    ? ' '
    : status === 'unknown'
    ? '연결이 끊겨 접속 여부를 알 수 없어요'
    : status.online
      ? '지금 접속 중'
      : status.lastSeenAt
        ? fmtAgo(status.lastSeenAt, serverNow())
        : '지금은 접속해 있지 않아요';

  return (
    <div className="scrim" onClick={closeProfile}>
      <section className="sheet profile-sheet" role="dialog" aria-modal="true" aria-label={`${user.nickname} 프로필`} onClick={(e) => e.stopPropagation()}>
        <span className="sheet-grip" />
        <Avatar user={user} size={92} online={online} />
        <h2>
          {user.nickname}
          {friendState === 'friends' && <span className="tag">친구</span>}
        </h2>
        {user.caution ? (
          <p className="profile-warn">여러 사람이 이 계정을 신고했어요. 돈이나 개인 정보를 달라고 하면 응하지 마세요.</p>
        ) : (
          user.fresh && friendState !== 'friends' && <p className="profile-warn soft">가입한 지 사흘이 안 된 새 계정이에요.</p>
        )}
        <p className={`profile-status${online ? ' on' : ''}`}>{statusText}</p>
        {statusOf(user) && <p className="status-bubble">{statusOf(user)}</p>}
        <p className={`profile-bio${user.bio ? '' : ' blank'}`}>{user.bio || (statusOf(user) ? '' : '아직 소개를 쓰지 않았어요')}</p>
        <TagList tags={user.tags} />

        <button className="btn primary wide" onClick={() => startChat(user)}>
          <IconChat size={20} /> 대화하기
        </button>
        <div className={`profile-calls${canCall ? '' : ' locked'}`}>
          <button className="btn soft" aria-disabled={!canCall} onClick={() => startCall(user, 'audio')}>
            <IconPhone size={19} /> 음성통화
          </button>
          <button className="btn soft" aria-disabled={!canCall} onClick={() => startCall(user, 'video')}>
            <IconVideo size={19} /> 영상통화
          </button>
        </div>
        <p className="profile-note">{canCall ? '통화는 상대가 수락해야 연결돼요' : '통화는 서로 대화를 나눈 뒤에 걸 수 있어요'}</p>

        <div className="profile-links">
          {friendState === 'friends' && (
            <button
              onClick={() =>
                confirmDialog({
                  title: `${user.nickname}님을 친구에서 삭제할까요?`,
                  body: '상대의 친구 목록에서도 내가 빠져요.',
                  confirmLabel: '친구 삭제',
                  danger: true,
                  onConfirm: () => removeFriend(user.id),
                })
              }
            >
              친구 삭제
            </button>
          )}
          <button onClick={() => openReport(user)}>신고</button>
          <button
            onClick={() =>
              confirmDialog({
                title: `${user.nickname}님을 차단할까요?`,
                body: '서로 지도에서 보이지 않고, 대화와 통화를 걸 수 없어요. 나눈 대화방도 지워져요.',
                confirmLabel: '차단',
                danger: true,
                onConfirm: () => blockUser(user),
              })
            }
          >
            차단
          </button>
        </div>
      </section>
    </div>
  );
}
