// 음성 메시지: 말풍선과 녹음 막대
import { useEffect, useRef, useState } from 'react';
import { VOICE_MAX_SEC } from '../../../shared/types';
import { IconPause, IconPlay, IconSend, IconTrash } from '../icons';
import { retryMedia, useMedia } from '../media';
import { toast, useStore } from '../store';
import { fmtDuration } from '../util';
import { play, record, stopPlaying, type Recording } from '../voice';

/** sec 가 0 이면 길이를 모르는 것(신고에 붙은 음성)이라 흐른 시간만 보여 준다 */
export function VoiceBubble({ url, sec, mine }: { url: string; sec: number; mine: boolean }) {
  // 아직 보내는 중인 것(data:)은 올라간 다음에 들을 수 있다
  const sent = !url.startsWith('data:');
  const src = useMedia(sent ? url : null);
  const audio = useRef<HTMLAudioElement>(null);
  const [on, setOn] = useState(false);
  const [at, setAt] = useState(0);

  useEffect(() => {
    if (!on) return;
    let raf = 0;
    const step = () => {
      setAt(audio.current?.currentTime ?? 0);
      raf = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [on]);

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (on) return el.pause();
    play(el).catch(() => toast('이 기기에서는 이 음성을 들을 수 없어요', 'error'));
  };

  const broken = src === 'error' || src === 'gone';
  const again = src === 'error';
  return (
    <div className={`bubble voice${broken ? ' broken' : ''}`}>
      <button aria-label={again ? '음성 다시 받기' : on ? '멈추기' : sec ? `음성 메시지 듣기, ${sec}초` : '음성 메시지 듣기'} disabled={!src || src === 'gone'} onClick={again ? retryMedia : toggle}>
        {on ? <IconPause size={20} solid /> : <IconPlay size={20} solid />}
      </button>
      <span className="voice-line" style={{ width: 56 + Math.min(sec, 60) * 1.4 }}>
        <i style={{ transform: `scaleX(${sec ? Math.min(1, at / sec) : 0})` }} />
      </span>
      <time>{again ? '다시 받기' : broken ? '사라졌어요' : fmtDuration(!sec ? at : on || at ? Math.min(at, sec) : sec)}</time>
      {src && !broken && (
        <audio
          ref={audio}
          src={src}
          preload="auto"
          aria-label={mine ? '내가 보낸 음성' : '받은 음성'}
          onPlay={() => setOn(true)}
          onPause={() => setOn(false)}
          onEnded={() => {
            setOn(false);
            setAt(0);
          }}
        />
      )}
    </div>
  );
}

/** 입력창 자리를 대신하는 녹음 막대 */
export function Recorder({ onDone, onSend }: { onDone: () => void; onSend: (data: string, sec: number) => void }) {
  const rec = useRef<Recording | null>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const [sec, setSec] = useState(0);
  const [state, setState] = useState<'opening' | 'on' | 'full'>('opening');
  const inCall = useStore((s) => !!s.call);

  useEffect(() => {
    let alive = true;
    let raf = 0;
    stopPlaying();
    record(() => alive && setState('full')).then(
      (r) => {
        if (!alive) return r.cancel();
        rec.current = r;
        setState('on');
        const step = () => {
          setSec(Math.min(VOICE_MAX_SEC, Math.floor((Date.now() - r.startedAt) / 1000)));
          if (bar.current) bar.current.style.transform = `scaleX(${0.04 + r.level() * 0.96})`;
          raf = requestAnimationFrame(step);
        };
        step();
      },
      (e: Error) => {
        if (!alive) return;
        toast(e.message, 'error');
        onDone();
      },
    );
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      rec.current?.cancel();
      rec.current = null;
    };
    // 녹음은 이 막대가 떠 있는 동안 한 번만 한다
  }, []);

  // 전화가 오면 마이크를 내준다
  useEffect(() => {
    if (inCall) onDone();
  }, [inCall]);

  const send = async () => {
    const r = rec.current;
    if (!r) return;
    rec.current = null; // 두 번 눌러도 한 번만 보낸다
    try {
      const out = await r.finish();
      if (out) onSend(out.data, out.sec);
      else toast('너무 짧아서 보내지 않았어요');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
    onDone();
  };

  return (
    <div className="composer recorder" role="group" aria-label="음성 메시지 녹음">
      <button type="button" className="tool" aria-label="녹음 취소" onClick={onDone}>
        <IconTrash size={23} />
      </button>
      <span className={`rec-state${state === 'on' ? ' on' : ''}`}>
        <time>{fmtDuration(state === 'full' ? VOICE_MAX_SEC : sec)}</time>
        <span className="rec-level">
          <span ref={bar} />
        </span>
        <small>{state === 'opening' ? '마이크를 여는 중' : state === 'full' ? '다 찼어요' : '녹음 중'}</small>
      </span>
      <button type="button" className="send" aria-label="음성 메시지 보내기" disabled={state === 'opening'} onClick={send}>
        <IconSend size={21} />
      </button>
    </div>
  );
}
