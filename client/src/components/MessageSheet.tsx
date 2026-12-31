import { REACTIONS } from '../../../shared/types';
import { deleteMessage, react } from '../actions';
import { IconCopy, IconForward, IconGlobe, IconPin, IconReply, IconTrash } from '../icons';
import { confirmDialog, toast, useStore, type AnyMessage } from '../store';
import { copyText } from '../util';
import Sheet from './Sheet';

/** 메시지를 길게 누르면 나오는 창 */
interface Props {
  message: AnyMessage;
  onReply: () => void;
  onForward: () => void;
  /** 번역을 쓸 수 있을 때만 */
  onTranslate?: () => void;
  /** 단체방의 방장일 때만 */
  onNotice?: () => void;
  /** 푼 글을 복사할 때 (비밀 메시지) */
  onCopy?: () => void;
  onClose: () => void;
}

export default function MessageSheet({ message: m, onReply, onForward, onTranslate, onNotice, onCopy, onClose }: Props) {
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
        {m.kind !== 'poll' && (
          <button onClick={act(onReply)}>
            <IconReply size={21} /> 답장
          </button>
        )}
        {m.kind === 'text' && (
          <button onClick={act(async () => toast((await copyText(m.body)) ? '복사했어요' : '복사하지 못했어요'))}>
            <IconCopy size={21} /> 복사
          </button>
        )}
        {m.kind === 'secret' && onCopy && (
          <button onClick={act(onCopy)}>
            <IconCopy size={21} /> 복사
          </button>
        )}
        {m.kind !== 'poll' && m.kind !== 'secret' && (
          <button onClick={act(onForward)}>
            <IconForward size={21} /> 전달
          </button>
        )}
        {m.kind === 'text' && onTranslate && (
          <button onClick={act(onTranslate)}>
            <IconGlobe size={21} /> 번역
          </button>
        )}
        {m.kind === 'text' && onNotice && (
          <button onClick={act(onNotice)}>
            <IconPin size={21} /> 공지로 걸기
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
