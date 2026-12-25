// 음성 메시지: 녹음하고, 한 번에 하나씩 튼다.
import { VOICE_MAX_BYTES, VOICE_MAX_SEC } from '../../shared/types';

// 기기마다 만들 수 있는 형식이 다르다 (안드로이드·PC 는 webm, 아이폰은 mp4)
const TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'];
const pickType = () => (typeof MediaRecorder === 'undefined' ? undefined : TYPES.find((t) => MediaRecorder.isTypeSupported(t)));

export const canRecord = () => !!navigator.mediaDevices?.getUserMedia && !!pickType();

export interface Recording {
  /** 녹음을 마치고 보낼 자료를 돌려준다. 너무 짧으면 null */
  finish: () => Promise<{ data: string; sec: number } | null>;
  cancel: () => void;
  /** 지금 목소리 크기 0~1 */
  level: () => number;
  startedAt: number;
}

export async function record(onFull: () => void): Promise<Recording> {
  const type = pickType();
  if (!type) throw new Error('이 브라우저에서는 음성 메시지를 녹음할 수 없어요');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    throw new Error('마이크를 쓸 수 있게 허용해 주세요');
  }
  const recorder = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 32_000 });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));

  const ctx = new AudioContext();
  const meter = ctx.createAnalyser();
  meter.fftSize = 256;
  ctx.createMediaStreamSource(stream).connect(meter);
  const wave = new Uint8Array(meter.fftSize);

  recorder.start(500);
  const startedAt = Date.now();
  let endedAt = 0;
  const stop = () => {
    if (endedAt) return;
    endedAt = Date.now();
    clearTimeout(full);
    if (recorder.state !== 'inactive') recorder.stop();
    for (const t of stream.getTracks()) t.stop();
    void ctx.close();
  };
  // 가장 긴 길이까지 차면 녹음만 멈추고, 보낼지는 사용자가 정한다
  const full = setTimeout(() => {
    stop();
    onFull();
  }, VOICE_MAX_SEC * 1000);

  return {
    startedAt,
    cancel: stop,
    level: () => {
      if (endedAt) return 0;
      meter.getByteTimeDomainData(wave);
      return Math.min(1, Math.max(...wave.map((v) => Math.abs(v - 128))) / 60);
    },
    finish: async () => {
      stop();
      await stopped;
      const sec = Math.min(VOICE_MAX_SEC, Math.round((endedAt - startedAt) / 1000));
      const blob = new Blob(chunks, { type: type.split(';')[0] });
      if (sec < 1 || !blob.size) return null;
      if (blob.size > VOICE_MAX_BYTES) throw new Error('음성 메시지가 너무 커요. 조금 짧게 녹음해 주세요');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error('녹음한 것을 읽지 못했어요'));
        reader.readAsDataURL(blob);
      });
      return { data, sec };
    },
  };
}

// ───────── 듣기

let playing: HTMLAudioElement | null = null;

/** 틀던 것을 멈추고 이것을 튼다 */
export async function play(audio: HTMLAudioElement) {
  if (playing !== audio) playing?.pause();
  playing = audio;
  await audio.play();
}

export const stopPlaying = () => playing?.pause();
