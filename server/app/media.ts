// 기기가 보낸 사진과 음성을 확인하고 저장한다. 어디에 저장하는지는 storage.ts 가 정한다.
import crypto from 'node:crypto';
import * as storage from '../storage';
import { stripPhoto } from './strip';
import { AppError } from './validate';
import * as db from '../db';
import { SCAN_FAIL, SCAN_TOKEN, SCAN_URL } from '../config';
import { PHOTO_MAX_BYTES, VOICE_MAX_BYTES } from '../../shared/types';

function decode(dataUrl: unknown, type: RegExp, maxBytes: number, what: string): { buf: Buffer; sub: string } {
  const comma = typeof dataUrl === 'string' ? dataUrl.indexOf(',') : -1;
  const m = comma > 0 && comma < 100 ? type.exec((dataUrl as string).slice(0, comma)) : null;
  if (!m) throw new AppError(`${what} 형식을 확인해 주세요`);
  const buf = Buffer.from((dataUrl as string).slice(comma + 1), 'base64');
  if (buf.length > maxBytes) throw new AppError(`${what}이 너무 커요`);
  return { buf, sub: m[1] };
}

function decodeImage(dataUrl: unknown, maxBytes: number): { buf: Buffer; ext: string } {
  const { buf, sub } = decode(dataUrl, /^data:image\/(jpeg|png|webp);base64$/, maxBytes, '사진');
  // 파일 머리가 실제로 그 형식인지 본다 (이름만 사진인 다른 파일을 막는다)
  const ok =
    (sub === 'jpeg' && buf[0] === 0xff && buf[1] === 0xd8) ||
    (sub === 'png' && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (sub === 'webp' && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP');
  const clean = ok ? stripPhoto(buf, sub as 'jpeg' | 'png' | 'webp') : null;
  if (!clean) throw new AppError('사진 형식을 확인해 주세요');
  return { buf: clean, ext: sub === 'jpeg' ? 'jpg' : sub };
}

/**
 * 받으면 안 되는 사진인지 본다.
 * 1) 운영자가 신고를 처리하며 막아 둔 사진과 똑같은 파일인지 (지문 비교 — 조금이라도 고친 사진은 걸러내지 못한다)
 * 2) 바깥 검사 서비스를 이어 두었으면 거기에도 물어본다
 */
async function screen(buf: Buffer): Promise<void> {
  const refuse = async () => {
    await db.tally.add('blocked').catch(() => undefined);
    throw new AppError('운영 기준에 따라 올릴 수 없는 사진이에요', 'blocked_file');
  };
  if (await db.blockedFiles.has(crypto.createHash('sha256').update(buf).digest('hex'))) await refuse();
  if (!SCAN_URL) return;
  let verdict: { block?: boolean } | null = null;
  try {
    const res = await fetch(SCAN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...(SCAN_TOKEN ? { Authorization: `Bearer ${SCAN_TOKEN}` } : {}) },
      body: new Uint8Array(buf),
      signal: AbortSignal.timeout(4000),
    });
    verdict = res.ok ? ((await res.json()) as { block?: boolean }) : null;
  } catch {
    verdict = null;
  }
  if (verdict ? verdict.block === true : SCAN_FAIL === 'block') await refuse();
}

/** 짐작할 수 없는 이름. 대화 사진과 음성은 여기에 더해 볼 수 있는 사람인지도 가린다 (http.ts) */
const secretName = () => crypto.randomBytes(18).toString('base64url');

export async function saveAvatar(uid: string, dataUrl: string): Promise<string> {
  const { buf, ext } = decodeImage(dataUrl, 400_000);
  await screen(buf);
  return storage.save(`${uid}-${Date.now().toString(36)}.${ext}`, buf);
}

export async function saveChatPhoto(dataUrl: unknown): Promise<string> {
  const { buf, ext } = decodeImage(dataUrl, PHOTO_MAX_BYTES);
  await screen(buf);
  return storage.save(`chat/${secretName()}.${ext}`, buf);
}

export async function saveVoice(dataUrl: unknown): Promise<string> {
  const { buf, sub } = decode(dataUrl, /^data:audio\/(webm|mp4|ogg)(?:;\s?codecs=[\w."-]+)?;base64$/, VOICE_MAX_BYTES, '음성');
  const ok =
    (sub === 'webm' && buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) ||
    (sub === 'mp4' && buf.toString('latin1', 4, 8) === 'ftyp') ||
    (sub === 'ogg' && buf.toString('latin1', 0, 4) === 'OggS');
  if (!ok) throw new AppError('음성 형식을 확인해 주세요');
  return storage.save(`chat/${secretName()}.${sub === 'mp4' ? 'm4a' : sub}`, buf);
}

/** 신고에 붙일 사진·음성을 따로 복사해 둔다 (원본은 24시간 뒤 지워진다) */
export const keepForReport = (reportId: string, url: string) => storage.copy(url, `reports/${reportId}/${url.split('/').pop()}`);

/** 전달할 때: 같은 사진·음성을 새 이름으로 하나 더 저장한다. 원본이 사라졌으면 null */
export function copyChatFile(url: string): Promise<string | null> {
  const ext = /\.([a-z0-9]{2,4})$/.exec(url)?.[1];
  return ext ? storage.copy(url, `chat/${secretName()}.${ext}`) : Promise.resolve(null);
}
