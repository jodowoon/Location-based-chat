import { useRef, type ReactNode } from 'react';

/** 아래에서 올라오는 창의 틀. 바깥을 누르면 닫힌다 */
export default function Sheet({ label, className = '', onClose, children }: { label: string; className?: string; onClose: () => void; children: ReactNode }) {
  const pressed = useRef(false);
  return (
    <div
      className="scrim"
      onPointerDownCapture={() => (pressed.current = true)}
      onClickCapture={(e) => {
        // 길게 눌러 연 창은 손가락이 아직 닿아 있을 때 뜬다. 그 손가락을 떼는 클릭이
        // 창을 닫거나 창 안의 단추를 누르지 않게, 여기서 시작한 누름만 받는다(detail 0 은 자판)
        if (!pressed.current && e.detail > 0) e.stopPropagation();
      }}
      onClick={onClose}
    >
      <section className={`sheet ${className}`} role="dialog" aria-modal="true" aria-label={label} onClick={(e) => e.stopPropagation()}>
        <span className="sheet-grip" />
        {children}
      </section>
    </div>
  );
}
