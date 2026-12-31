import { parsePoll } from '../../../shared/types';
import { closePoll, votePoll } from '../actions';
import { IconCheck, IconPoll } from '../icons';
import { confirmDialog, type AnyMessage } from '../store';

/** 대화 속의 투표. 고를 것을 누르면 바로 표가 들어가고, 다시 누르면 거둔다 */
export default function Poll({ m, mine }: { m: AnyMessage; mine: boolean }) {
  const body = parsePoll(m.body);
  const p = m.poll;
  if (!body || !p) return <p className="bubble deleted">볼 수 없는 투표예요</p>;
  const most = Math.max(1, ...p.counts);
  const pick = (i: number) => {
    const has = p.mine.includes(i);
    void votePoll(m.id, p.multi ? (has ? p.mine.filter((x) => x !== i) : [...p.mine, i]) : has ? [] : [i]);
  };

  return (
    <div className={`poll${p.closed ? ' closed' : ''}`}>
      <p className="poll-q">
        <IconPoll size={16} />
        <b>{body.q}</b>
      </p>
      <ul>
        {body.options.map((text, i) => {
          const on = p.mine.includes(i);
          const n = p.counts[i] ?? 0;
          return (
            <li key={i}>
              <button aria-pressed={on} disabled={p.closed} onClick={() => pick(i)}>
                <i style={{ width: `${(n / most) * 100}%` }} className={n ? '' : 'none'} />
                <span className="poll-check">{on && <IconCheck size={14} />}</span>
                <span className="poll-text">{text}</span>
                <em>{n}</em>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="poll-foot">
        <span>
          {p.closed ? '마감했어요' : p.multi ? '여러 개 고를 수 있어요' : '하나만 고를 수 있어요'} · {p.voters}명 참여
        </span>
        {mine && !p.closed && (
          <button
            className="link"
            onClick={() =>
              confirmDialog({ title: '투표를 마감할까요?', body: '마감하면 더 투표할 수 없어요.', confirmLabel: '마감', onConfirm: () => closePoll(m.id) })
            }
          >
            마감
          </button>
        )}
      </p>
    </div>
  );
}
