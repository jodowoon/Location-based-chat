// 휴대폰의 뒤로 가기. 앱을 닫는 대신 맨 위에 열린 것부터 하나씩 닫는다.
// 열려 있는 겹 수만큼 방문 기록을 쌓아 두고, 화면의 단추로 닫았으면 그만큼 되돌린다.
import { useEffect, useRef } from 'react';
import { useStore } from './store';

type Close = () => void;
const set = useStore.setState;

/** 화면 안에서만 아는 창들 (메시지 메뉴, 녹음 등) */
const inner: { close: Close }[] = [];

/** 열려 있는 것들. 뒤에 있을수록 위에 있다. 통화 화면은 뒤로 가기로 끊기지 않게 닫는 법이 없다 */
function layers(): (Close | null)[] {
  const s = useStore.getState();
  const main = s.sheet !== null && s.sheet !== 'members' && s.sheet !== 'pin' && s.sheet !== 'leave';
  const list: (Close | null | false)[] = [
    main && (() => set({ sheet: null })),
    !!s.openRoomId && (() => set({ openRoomId: null })),
    ...inner.map((x) => x.close),
    s.sheet === 'members' && (() => set({ sheet: null })),
    !!s.profile && (() => set({ profile: null })),
    s.adminOpen && (() => set({ adminOpen: false })),
    (s.sheet === 'pin' || s.sheet === 'leave') && (() => set({ sheet: null })),
    !!s.reporting && (() => set({ reporting: null })),
    !!s.legalDoc && (() => set({ legalDoc: null })),
    !!s.photo && (() => set({ photo: null })),
    !!s.dialog && (() => set({ dialog: null })),
    !!s.call && null,
  ];
  return list.filter((x): x is Close | null => x !== false);
}

const depthNow = () => (history.state as { depth?: number } | null)?.depth ?? 0;
let depth = depthNow();
/** 우리가 되돌리는 중이다 (사람이 누른 뒤로 가기가 아니다) */
let moving = 0;

function sync() {
  if (moving) return;
  const open = layers().length;
  while (depth < open) history.pushState({ depth: ++depth }, '');
  if (depth > open) {
    moving = window.setTimeout(arrived, 600); // 소식이 오지 않아도 멈춰 있지 않게
    history.go(open - depth);
  }
}

function arrived() {
  clearTimeout(moving);
  moving = 0;
  depth = depthNow();
  sync();
}

window.addEventListener('popstate', () => {
  if (moving) return arrived();
  depth = depthNow();
  for (let list = layers(); list.length > depth; list = layers()) {
    const close = list.at(-1);
    if (!close) break;
    close();
    if (layers().length >= list.length) break;
  }
  sync();
});
useStore.subscribe(sync);
sync();

/** 이 화면 안에서 연 창도 뒤로 가기로 닫히게 한다 */
export function useBack(open: boolean, close: Close) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const me = {
      close: () => {
        drop();
        latest.current();
      },
    };
    const drop = () => {
      const at = inner.indexOf(me);
      if (at >= 0) inner.splice(at, 1);
    };
    inner.push(me);
    sync();
    return () => {
      drop();
      sync();
    };
  }, [open]);
}
