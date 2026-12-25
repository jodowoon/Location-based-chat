import { IconClose } from '../icons';
import { useMedia } from '../media';
import { openPhoto, useStore } from '../store';

/** 대화 속 사진을 크게 본다. 아무 곳이나 누르면 닫힌다 */
export default function PhotoViewer() {
  const url = useStore((s) => s.photo);
  const src = useMedia(url);
  if (!url) return null;
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="사진 크게 보기" onClick={() => openPhoto(null)}>
      {src === 'gone' || src === 'error' ? <p>{src === 'gone' ? '사라진 사진이에요' : '사진을 불러오지 못했어요'}</p> : src && <img src={src} alt="대화로 받은 사진" />}
      <button className="icon-btn" aria-label="닫기">
        <IconClose />
      </button>
    </div>
  );
}
