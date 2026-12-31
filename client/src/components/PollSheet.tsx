import { useState } from 'react';
import { POLL_MAX_OPTIONS, POLL_OPTION_MAX, POLL_Q_MAX } from '../../../shared/types';
import { createPoll } from '../actions';
import { IconClose, IconPlus } from '../icons';
import Sheet from './Sheet';

/** 단체방에서 투표를 만든다 */
export default function PollSheet({ roomId, onClose }: { roomId: string; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [multi, setMulti] = useState(false);
  const [busy, setBusy] = useState(false);
  const filled = options.map((o) => o.trim()).filter(Boolean);
  const same = new Set(filled).size !== filled.length;
  const ready = !!q.trim() && filled.length >= 2 && !same;

  const submit = async () => {
    setBusy(true);
    const ok = await createPoll(roomId, q.trim(), filled, multi);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Sheet label="투표 만들기" className="tall poll-sheet" onClose={onClose}>
      <h2 className="sheet-title">투표 만들기</h2>
      <div className="sheet-scroll">
        <label className="field">
          <span>질문</span>
          <input value={q} maxLength={POLL_Q_MAX} placeholder="예: 이번 주 어디서 만날까요?" onChange={(e) => setQ(e.target.value)} />
        </label>
        <div className="field">
          <span>고를 것</span>
          {options.map((o, i) => (
            <div key={i} className="poll-option">
              <input
                value={o}
                maxLength={POLL_OPTION_MAX}
                placeholder={`${i + 1}번`}
                aria-label={`고를 것 ${i + 1}`}
                onChange={(e) => setOptions(options.map((x, j) => (j === i ? e.target.value : x)))}
              />
              {options.length > 2 && (
                <button type="button" className="icon-btn" aria-label={`${i + 1}번 빼기`} onClick={() => setOptions(options.filter((_, j) => j !== i))}>
                  <IconClose size={18} />
                </button>
              )}
            </div>
          ))}
          {options.length < POLL_MAX_OPTIONS && (
            <button type="button" className="link poll-add" onClick={() => setOptions([...options, ''])}>
              <IconPlus size={16} /> 하나 더
            </button>
          )}
          {same && <small className="warn">같은 것을 두 번 적었어요</small>}
        </div>
        <label className="switch-row">
          <span>
            <b>여러 개 고르기</b>
            <small>켜면 한 사람이 여러 개를 고를 수 있어요</small>
          </span>
          <input type="checkbox" checked={multi} onChange={(e) => setMulti(e.target.checked)} />
        </label>
        <p className="sheet-note">누가 무엇을 골랐는지는 보이지 않아요. 투표도 24시간 뒤에 사라져요.</p>
      </div>
      <button className="btn primary wide" disabled={!ready || busy} onClick={submit}>
        투표 올리기
      </button>
    </Sheet>
  );
}
