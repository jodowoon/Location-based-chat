// 화면 위에 잠깐 뜨는 것들: 알림 띠와 확인 창
import { enterRoom } from '../actions';
import { closeDialog, dismissToast, useStore } from '../store';
import Avatar from './Avatar';

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) =>
        t.kind === 'message' && t.user ? (
          <button
            key={t.id}
            className="toast toast-message"
            onClick={() => {
              dismissToast(t.id);
              if (t.roomId) enterRoom(t.roomId);
            }}
          >
            <Avatar user={t.user} size={36} />
            <span className="toast-text">
              <b>{t.title}</b>
              <span>{t.text}</span>
            </span>
          </button>
        ) : (
          <div key={t.id} className={`toast ${t.kind === 'error' ? 'toast-error' : ''}`} onClick={() => dismissToast(t.id)}>
            {t.text}
          </div>
        ),
      )}
    </div>
  );
}

export function ConfirmDialog() {
  const dialog = useStore((s) => s.dialog);
  if (!dialog) return null;
  return (
    <div className="scrim center" onClick={closeDialog}>
      <div className="dialog" role="alertdialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h2>{dialog.title}</h2>
        {dialog.body && <p>{dialog.body}</p>}
        <div className="dialog-actions">
          <button className="btn ghost" onClick={closeDialog}>
            취소
          </button>
          <button
            className={`btn ${dialog.danger ? 'danger' : 'primary'}`}
            onClick={() => {
              closeDialog();
              dialog.onConfirm();
            }}
          >
            {dialog.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
