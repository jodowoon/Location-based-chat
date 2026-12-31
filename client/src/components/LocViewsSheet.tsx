import { useEffect, useState } from 'react';
import type { LocSpan, LocView } from '../../../shared/types';
import { ask } from '../socket';
import { openSheet, serverNow, toast } from '../store';
import { fmtDate, fmtDay, fmtTime } from '../util';
import Avatar from './Avatar';
import Sheet from './Sheet';

/** 내 위치(지도의 내 핀)가 누구에게 보였는지 */
export default function LocViewsSheet() {
  const [data, setData] = useState<{ views: LocView[]; spans: LocSpan[] } | null>(null);
  useEffect(() => {
    ask<{ views: LocView[]; spans: LocSpan[] }>('loc:views').then(setData, (e: Error) => toast(e.message, 'error'));
  }, []);
  const now = serverNow();
  const days = new Map<number, LocView[]>();
  for (const v of data?.views ?? []) days.set(v.day, [...(days.get(v.day) ?? []), v]);
  const last = data?.spans[0];

  return (
    <Sheet label="내 위치를 본 사람" className="tall" onClose={() => openSheet(null)}>
      <h2 className="sheet-title">내 위치를 본 사람</h2>
      <p className="sheet-note">
        지도를 가까이 확대하거나 주변 목록을 열어 내 핀을 받은 사람이에요. 하루에 한 번씩, 최근 30일 것을 보여 줘요. 기록은 6개월 뒤 지워져요.
      </p>
      <div className="sheet-scroll">
        {!data ? (
          <p className="sheet-empty">불러오는 중이에요</p>
        ) : (
          <>
            <p className="loc-span">
              {last
                ? last.endedAt
                  ? `마지막으로 위치를 내보낸 때: ${fmtDate(last.startedAt)} ${fmtTime(last.startedAt)} ~ ${fmtTime(last.endedAt)}`
                  : `지금 위치를 내보내고 있어요 (${fmtTime(last.startedAt)}부터)`
                : '최근 30일 동안 위치를 내보낸 적이 없어요'}
              {data.spans.length > 1 && ` · 최근 30일 동안 ${data.spans.length}번`}
            </p>
            {days.size === 0 && <p className="sheet-empty">아직 내 위치를 본 사람이 없어요</p>}
            {[...days].map(([day, list]) => (
              <section key={day} className="loc-day">
                <h3>
                  {fmtDay(list[0].at, now)} <small>{list.length}명</small>
                </h3>
                <ul className="rows">
                  {list.map((v, i) => (
                    <li key={i} className="row">
                      {v.viewer ? <Avatar user={v.viewer} size={38} /> : <span className="gone-face" />}
                      <span className="row-main">
                        <b>{v.viewer?.nickname ?? '탈퇴한 사람'}</b>
                      </span>
                      <span className="row-side">
                        <small>{fmtTime(v.at)}</small>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </>
        )}
      </div>
    </Sheet>
  );
}
