import { useCallback, useEffect, useState } from 'react';
import type { GroupMember } from '../../../shared/types';
import { ask } from '../socket';
import { confirmDialog, openProfile, openSheet, toast, useStore } from '../store';
import Avatar from './Avatar';
import Sheet from './Sheet';

/** 단체방에 들어와 있는 사람들 */
export default function MembersSheet({ roomId }: { roomId: string }) {
  const room = useStore((s) => s.rooms[roomId]);
  const meId = useStore((s) => s.me?.id);
  const [list, setList] = useState<GroupMember[] | null>(null);
  const count = room?.memberCount;

  const load = useCallback(() => {
    ask<{ members: GroupMember[] }>('group:members', { roomId }).then((r) => setList(r.members), (e: Error) => toast(e.message, 'error'));
  }, [roomId]);
  useEffect(load, [load, count]);

  if (!room) return null;
  const owner = room.ownerId === meId;
  const kick = (m: GroupMember) =>
    confirmDialog({
      title: `${m.nickname}님을 내보낼까요?`,
      body: '이 대화방에 다시 들어올 수 없어요.',
      confirmLabel: '내보내기',
      danger: true,
      onConfirm: () => ask('group:kick', { roomId, userId: m.id }).then(load, (e: Error) => toast(e.message, 'error')),
    });

  return (
    <Sheet label="들어와 있는 사람" className="tall" onClose={() => openSheet(null)}>
      <h2 className="sheet-title">들어와 있는 사람 {room.memberCount}명</h2>
      <div className="sheet-scroll">
        {!list ? (
          <p className="sheet-empty">불러오는 중이에요</p>
        ) : (
          <ul className="rows members">
            {list.map((m) => (
              <li key={m.id} className="row">
                <button className="row-open" disabled={m.id === meId} onClick={() => openProfile(m)}>
                  <Avatar user={m} size={42} />
                  <span className="row-main">
                    <b>
                      {m.nickname}
                      {m.owner && <span className="tag">방장</span>}
                      {m.id === meId && <span className="tag">나</span>}
                    </b>
                    {m.bio && <span className="row-preview">{m.bio}</span>}
                  </span>
                </button>
                {owner && m.id !== meId && (
                  <button className="chip ghost" onClick={() => kick(m)}>
                    내보내기
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Sheet>
  );
}
