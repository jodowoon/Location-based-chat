import { useEffect, useState } from 'react';
import type { Device } from '../../../shared/types';
import { ask } from '../socket';
import { confirmDialog, openSheet, serverNow, toast } from '../store';
import { fmtDateTime } from '../util';
import Sheet from './Sheet';

/** 이 계정으로 로그인해 둔 기기들 */
export default function DevicesSheet() {
  const [list, setList] = useState<Device[] | null>(null);
  const run = (event: string, data: object = {}) =>
    ask<{ devices: Device[] }>(event, data).then(
      (r) => (setList(r.devices), true),
      (e: Error) => (toast(e.message, 'error'), false),
    );
  useEffect(() => void run('device:list'), []);

  const others = list?.filter((d) => !d.current).length ?? 0;
  const seen = (d: Device) => (d.current ? '지금 쓰고 있는 기기' : serverNow() - d.lastSeenAt < 5 * 60_000 ? '방금 전 사용' : `${fmtDateTime(d.lastSeenAt)} 사용`);

  return (
    <Sheet label="로그인한 기기" className="tall" onClose={() => openSheet(null)}>
      <h2 className="sheet-title">로그인한 기기</h2>
      <p className="sheet-note">모르는 기기가 있으면 로그아웃시키세요. 90일 동안 쓰지 않은 기기는 저절로 로그아웃돼요.</p>
      <div className="sheet-scroll">
        {!list ? (
          <p className="sheet-empty">불러오는 중이에요</p>
        ) : (
          <ul className="rows devices">
            {list.map((d) => (
              <li key={d.id} className="row">
                <span className="row-main">
                  <b>{d.name}</b>
                  <span className={`row-preview${d.current ? ' here' : ''}`}>{seen(d)}</span>
                </span>
                {!d.current && (
                  <button className="chip ghost" onClick={async () => (await run('device:remove', { id: d.id })) && toast(`${d.name}에서 로그아웃했어요`)}>
                    로그아웃
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <button
        className="btn ghost wide"
        disabled={!others}
        onClick={() =>
          confirmDialog({
            title: '다른 기기를 모두 로그아웃할까요?',
            body: `이 기기만 남기고 ${others}대에서 나가요. 다시 쓰려면 휴대폰 인증을 해야 해요.`,
            confirmLabel: '모두 로그아웃',
            danger: true,
            onConfirm: async () => {
              if (await run('device:remove', { others: true })) toast('다른 기기를 모두 로그아웃했어요');
            },
          })
        }
      >
        다른 기기 모두 로그아웃
      </button>
    </Sheet>
  );
}
