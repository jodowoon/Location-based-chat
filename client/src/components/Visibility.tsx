// 내 위치를 누구에게 보일지 고른다. 지도 위의 단추와 내 정보 화면이 같은 것을 쓴다.
import type { ComponentType } from 'react';
import type { Visibility } from '../../../shared/types';
import { updateProfile } from '../actions';
import { IconEyeOff, IconFriends, IconGlobe } from '../icons';
import { openSheet, toast, useStore } from '../store';
import Sheet from './Sheet';

export const VISIBILITY: { id: Visibility; label: string; short: string; note: string; Icon: ComponentType<{ size?: number }> }[] = [
  { id: 'all', label: '모두에게', short: '모두에게 공개', note: '근처의 모든 사람이 지도에서 내 위치를 볼 수 있어요.', Icon: IconGlobe },
  { id: 'friends', label: '친구에게만', short: '친구에게만 공개', note: '친구의 지도에만 내가 보여요. 다른 사람에게는 보이지 않아요.', Icon: IconFriends },
  { id: 'none', label: '비공개', short: '위치 비공개', note: '아무에게도 보이지 않아요. 내 주변을 찾아볼 때만 위치를 잠깐 써요.', Icon: IconEyeOff },
];

export function VisibilityPicker({ onPicked }: { onPicked?: () => void }) {
  const cur = useStore((s) => s.me!.visibility);
  return (
    <div className="picks" role="radiogroup" aria-label="위치 공개 범위">
      {VISIBILITY.map(({ id, label, short, note, Icon }) => (
        <button
          key={id}
          role="radio"
          aria-checked={cur === id}
          className={cur === id ? 'on' : ''}
          onClick={async () => {
            if (id !== cur && (await updateProfile({ visibility: id }))) toast(`${short}로 바꿨어요`);
            onPicked?.();
          }}
        >
          <Icon size={22} />
          <span>
            <b>{label}</b>
            <small>{note}</small>
          </span>
          <i />
        </button>
      ))}
    </div>
  );
}

export function VisibilitySheet() {
  const close = () => openSheet(null);
  return (
    <Sheet label="위치 공개 범위" onClose={close}>
      <h2 className="sheet-title">내 위치를 누구에게 보일까요?</h2>
      <p className="sheet-note">어느 쪽을 골라도 나는 지도에서 다른 사람을 볼 수 있어요.</p>
      <VisibilityPicker onPicked={close} />
    </Sheet>
  );
}
