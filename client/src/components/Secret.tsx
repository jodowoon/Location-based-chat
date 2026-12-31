import { useEffect, useState } from 'react';
import type { Message } from '../../../shared/types';
import { open } from '../e2e';
import { IconLock } from '../icons';
import { linkParts } from '../util';

/** 비밀 메시지 말풍선: 이 기기의 열쇠로 풀어서 보여 준다 */
export default function Secret({ m, meId, onLoad, onPlain }: { m: Message; meId: string | undefined; onLoad: () => void; onPlain?: (id: number, text: string) => void }) {
  const [state, setState] = useState<{ text?: string; error?: string }>({});
  useEffect(() => {
    let live = true;
    if (!meId) return;
    open(m, meId).then(
      (text) => {
        if (!live) return;
        setState({ text });
        onPlain?.(m.id, text);
      },
      (e: Error) => live && setState({ error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [m.id, m.body, meId]);
  useEffect(onLoad, [state]);

  return (
    <p className={`bubble secret${state.error ? ' unread' : ''}`} data-secret={state.text !== undefined ? 'open' : state.error ? 'closed' : 'wait'}>
      <IconLock size={12} />
      {state.error ??
        (state.text === undefined
          ? '푸는 중이에요'
          : linkParts(state.text).map((x, i) =>
              x.href ? (
                <a key={i} href={x.href} target="_blank" rel="noopener noreferrer nofollow" draggable={false}>
                  {x.text}
                </a>
              ) : (
                x.text
              ),
            ))}
    </p>
  );
}
