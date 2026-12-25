// 대화 속 사진과 음성. 로그인한 사람만 받을 수 있으므로 주소를 그대로 쓰지 않고, 받아 와서 이 기기 안의 주소로 바꿔 보여 준다.
import { useEffect, useState } from 'react';
import type { Message } from '../../shared/types';
import { useStore } from './store';

const loading = new Map<string, Promise<string>>();
const ready = new Map<string, string>();

/** 프로필 사진과 아직 보내는 중인 사진(data:)은 그대로 쓸 수 있다 */
const isPrivate = (url: string) => url.startsWith('/uploads/chat/') || url.startsWith('/uploads/reports/');

export function mediaUrl(url: string): Promise<string> {
  if (!isPrivate(url)) return Promise.resolve(url);
  let job = loading.get(url);
  if (!job) {
    job = fetch(url)
      .then((res) => {
        if (!res.ok) throw Object.assign(new Error('파일을 불러오지 못했어요'), { gone: res.status === 404 });
        return res.blob();
      })
      .then((blob) => {
        const local = URL.createObjectURL(blob);
        if (loading.has(url)) ready.set(url, local);
        return local;
      });
    loading.set(url, job);
    // 실패했으면 다음에 다시 받는다
    job.catch(() => loading.delete(url));
  }
  return job;
}

/** 방금 보낸 것은 이미 기기에 있으므로 다시 받지 않는다 */
export function keepMedia(url: string, local: string) {
  if (!isPrivate(url)) return;
  // 소리는 화면 안의 자료(data:)로는 틀 수 없게 막혀 있어 기기 안의 주소로 바꾼다
  if (local.startsWith('data:audio')) {
    const [head, data] = local.split(',');
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    local = URL.createObjectURL(new Blob([bytes], { type: head.slice(5).split(';')[0] }));
  }
  ready.set(url, local);
  loading.set(url, Promise.resolve(local));
}

function forget(url: string) {
  const local = ready.get(url);
  if (local?.startsWith('blob:')) URL.revokeObjectURL(local);
  ready.delete(url);
  loading.delete(url);
}

/** 지워지거나 24시간이 지난 메시지의 사진·음성을 기기에서도 버린다 */
export function forgetMedia(messages: Message[] | undefined) {
  for (const m of messages ?? []) if (m.kind === 'image' || m.kind === 'voice') forget(m.body);
}

export const forgetAllMedia = () => [...loading.keys()].forEach(forget);

/** 받지 못한 것을 눌렀을 때: 다시 받아 본다 */
export const retryMedia = () => useStore.setState((s) => ({ mediaTry: s.mediaTry + 1 }));

/** 보여 줄 주소. 받는 중이면 null, 이미 지워졌으면 'gone', 연결 때문에 받지 못했으면 'error'(다시 이어지면 스스로 다시 받는다) */
export function useMedia(url: string | null): string | null | 'error' | 'gone' {
  const connected = useStore((s) => s.connected);
  const tries = useStore((s) => s.mediaTry);
  const known = url ? (isPrivate(url) ? (ready.get(url) ?? null) : url) : null;
  const [got, setGot] = useState<{ url: string; local: string } | null>(null);
  useEffect(() => {
    if (!url || known) return;
    let alive = true;
    mediaUrl(url).then(
      (local) => alive && setGot({ url, local }),
      (e: { gone?: boolean }) => alive && setGot({ url, local: e.gone ? 'gone' : 'error' }),
    );
    return () => {
      alive = false;
    };
  }, [url, known, connected, tries]);
  return known ?? (got && got.url === url ? got.local : null);
}
