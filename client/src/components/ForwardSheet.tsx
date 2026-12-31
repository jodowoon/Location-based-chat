import { useState } from 'react';
import { FORWARD_MAX } from '../../../shared/types';
import { forwardMessage } from '../actions';
import { IconCheck } from '../icons';
import { useStore, type AnyMessage } from '../store';
import { faceOf, nameOf, previewOf } from '../util';
import Avatar from './Avatar';
import Sheet from './Sheet';

/** 메시지를 보낼 대화방을 고른다 */
export default function ForwardSheet({ message, onClose }: { message: AnyMessage; onClose: () => void }) {
  const rooms = useStore((s) => s.rooms);
  const meId = useStore((s) => s.me?.id);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const list = Object.values(rooms).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const toggle = (id: string) => setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : cur.length < FORWARD_MAX ? [...cur, id] : cur));

  const submit = async () => {
    setBusy(true);
    const ok = await forwardMessage(message.id, picked);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Sheet label="전달할 대화방" className="tall" onClose={onClose}>
      <h2 className="sheet-title">어디로 전달할까요?</h2>
      <p className="forward-what">{previewOf(message, message.senderId === meId)}</p>
      <div className="sheet-scroll">
        <ul className="rows">
          {list.map((r) => {
            const on = picked.includes(r.id);
            return (
              <li key={r.id} className="row">
                <button className="row-open" role="checkbox" aria-checked={on} onClick={() => toggle(r.id)}>
                  <Avatar user={faceOf(r)} size={42} square={r.kind === 'group'} />
                  <span className="row-main">
                    <b>{nameOf(r)}</b>
                    <span className="row-preview">{r.kind === 'group' ? `${r.memberCount}명` : '1:1 대화'}</span>
                  </span>
                  <span className={`pick${on ? ' on' : ''}`}>{on && <IconCheck size={15} />}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      <button className="btn primary wide" disabled={!picked.length || busy} onClick={submit}>
        {picked.length ? `${picked.length}곳에 전달` : `대화방을 골라 주세요 (${FORWARD_MAX}곳까지)`}
      </button>
    </Sheet>
  );
}
