import { useState } from 'react';
import { PIN_LENGTH } from '../../../shared/types';
import { deleteAccount } from '../actions';
import { confirmDialog, openSheet, useStore } from '../store';
import { PinInput } from './PinSheet';
import Sheet from './Sheet';

const WARNING = '프로필, 친구, 대화가 모두 지워지고 되돌릴 수 없어요.';

/** 계정 삭제를 시작한다. 2단계 비밀번호를 정해 둔 사람에게는 한 번 더 묻는다 */
export function askLeave() {
  if (useStore.getState().me?.hasPin) return openSheet('leave');
  confirmDialog({ title: '계정을 삭제할까요?', body: WARNING, confirmLabel: '계정 삭제', danger: true, onConfirm: () => void deleteAccount() });
}

export default function LeaveSheet() {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Sheet label="계정 삭제" onClose={() => openSheet(null)}>
      <h2 className="sheet-title">계정을 삭제할까요?</h2>
      <p className="sheet-note">{WARNING} 본인인지 확인하려고 2단계 비밀번호를 물어요.</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(await deleteAccount(pin));
          setPin('');
          setBusy(false);
        }}
      >
        <PinInput label="2단계 비밀번호" value={pin} onChange={setPin} autoFocus />
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <button className="btn danger wide" disabled={busy || pin.length !== PIN_LENGTH}>
          계정 삭제
        </button>
      </form>
    </Sheet>
  );
}
