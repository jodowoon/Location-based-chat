import { REACTIONS } from '../../../shared/types';
import { deleteMessage, react } from '../actions';
import { IconCopy, IconReply, IconTrash } from '../icons';
import { confirmDialog, toast, useStore, type AnyMessage } from '../store';
import { copyText } from '../util';
import Sheet from './Sheet';

/** 메시지를 길게 누르면 나오는 창 */
export default function MessageSheet({ message: m, onReply, onClose }: { message: AnyMessage; onReply: () => void; onClose: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const mine = m.senderId === meId;
  const act = (job: () => void) => () => {
    onClose();
    job();
  };

  return (
    <Sheet label="메시지 메뉴" className="msg-sheet" onClose={onClose}>
      <div className="react-row" role="group" aria-label="공감">
        {REACTIONS.map((e) => (
          <button key={e} aria-label={`${e} 공감`} aria-pressed={!!meId && !!m.reactions?.[e]?.includes(meId)} onClick={act(() => void react(m.id, e))}>
            {e}
          </button>
        ))}
      </div>
      <div className="sheet-menu">
        <button onClick={act(onReply)}>
          <IconReply size={21} /> 답장
        </button>
        {m.kind === 'text' && (
          <button onClick={act(async () => toast((await copyText(m.body)) ? '복사했어요' : '복사하지 못했어요'))}>
            <IconCopy size={21} /> 복사
          </button>
        )}
        {mine && (
          <button
            className="danger"
            onClick={act(() =>
              confirmDialog({
                title: '이 메시지를 삭제할까요?',
                body: '상대의 대화방에서도 지워져요. 되돌릴 수 없어요.',
                confirmLabel: '삭제',
                danger: true,
                onConfirm: () => deleteMessage(m.id),
              }),
            )}
          >
            <IconTrash size={21} /> 삭제
          </button>
        )}
      </div>
    </Sheet>
  );
}
