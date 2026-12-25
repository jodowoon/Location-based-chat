import { INTERESTS, TAGS_MAX } from '../../../shared/types';
import { openSheet, setTagFilter, toast, useStore } from '../store';
import Sheet from './Sheet';

/** 관심사 고르기. max 를 넘겨 고르면 안내만 한다 */
export function TagPicker({ value, onChange, max }: { value: string[]; onChange: (tags: string[]) => void; max?: number }) {
  return (
    <div className="tag-picker" role="group" aria-label="관심사">
      {INTERESTS.map((t) => {
        const on = value.includes(t);
        return (
          <button
            key={t}
            type="button"
            aria-pressed={on}
            className={on ? 'on' : ''}
            onClick={() => {
              if (on) onChange(value.filter((x) => x !== t));
              else if (max && value.length >= max) toast(`관심사는 ${max}개까지 고를 수 있어요`);
              else onChange([...value, t]);
            }}
          >
            {t}
          </button>
        );
      })}
    </div>
  );
}

export const TagList = ({ tags }: { tags: string[] }) =>
  tags.length ? (
    <ul className="tag-list" aria-label="관심사">
      {tags.map((t) => (
        <li key={t}>{t}</li>
      ))}
    </ul>
  ) : null;

/** 지도와 주변 목록에서 보고 싶은 관심사만 남긴다 */
export function TagFilterSheet() {
  const filter = useStore((s) => s.tagFilter);
  const close = () => openSheet(null);
  return (
    <Sheet label="관심사로 찾기" onClose={close}>
      <h2 className="sheet-title">어떤 관심사를 가진 사람을 볼까요?</h2>
      <p className="sheet-note">고른 것 가운데 하나라도 같은 사람만 지도와 목록에 보여요. 내 관심사는 내 정보에서 {TAGS_MAX}개까지 정할 수 있어요.</p>
      <TagPicker value={filter} onChange={setTagFilter} />
      <div className="sheet-actions">
        <button className="btn ghost" disabled={!filter.length} onClick={() => setTagFilter([])}>
          모두 보기
        </button>
        <button className="btn primary" onClick={close}>
          확인
        </button>
      </div>
    </Sheet>
  );
}
