import { useEffect, useState } from 'react';
import { REPORT_REASONS, type ReportReason } from '../../../shared/types';
import { reportUser } from '../actions';
import { openReport, useStore } from '../store';

export default function ReportSheet() {
  const reporting = useStore((s) => s.reporting);
  const user = reporting?.user;
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [detail, setDetail] = useState('');
  const [alsoBlock, setAlsoBlock] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setReason(null);
    setDetail('');
    setAlsoBlock(true);
  }, [user?.id]);

  if (!user) return null;
  const close = () => openReport(null);

  const submit = async () => {
    if (!reason || busy) return;
    setBusy(true);
    const ok = await reportUser(user, reason, detail.trim(), alsoBlock, reporting.roomId);
    setBusy(false);
    if (ok) close();
  };

  return (
    <div className="scrim" onClick={close}>
      <section className="sheet report-sheet" role="dialog" aria-modal="true" aria-label={`${user.nickname} 신고`} onClick={(e) => e.stopPropagation()}>
        <span className="sheet-grip" />
        <h2>{user.nickname}님을 신고해요</h2>
        <p className="sheet-note">
          {reporting.roomId ? '이 대화방에서 이 사람이 한 말이' : '지금 대화방에 있는 대화가'} 신고와 함께 운영자에게 전달돼요. 상대에게는 누가 신고했는지 알리지 않아요.
        </p>
        <div className="choices" role="radiogroup" aria-label="신고 사유">
          {(Object.keys(REPORT_REASONS) as ReportReason[]).map((key) => (
            <button key={key} role="radio" aria-checked={reason === key} className={reason === key ? 'on' : ''} onClick={() => setReason(key)}>
              {REPORT_REASONS[key]}
            </button>
          ))}
        </div>
        <textarea
          rows={3}
          maxLength={300}
          value={detail}
          onChange={(e) => setDetail(e.target.value)}
          placeholder="어떤 일이 있었는지 적어 주세요 (선택)"
          aria-label="자세한 내용"
        />
        <label className="check-row">
          <input type="checkbox" checked={alsoBlock} onChange={(e) => setAlsoBlock(e.target.checked)} />
          <span>이 사람을 차단도 할게요</span>
        </label>
        <button className="btn danger wide" disabled={!reason || busy} onClick={submit}>
          {busy ? '보내는 중' : '신고하기'}
        </button>
      </section>
    </div>
  );
}
