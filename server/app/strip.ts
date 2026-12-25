// 사진에 딸려 온 정보(찍은 곳의 위도·경도, 기종, 시각)를 걷어 낸다. 앱은 사진을 다시 그려서 보내므로 원래 붙어 있지 않지만,
// 앱을 거치지 않고 보낸 사진에도 남지 않게 서버에서 한 번 더 지운다. 그림 자체는 건드리지 않는다.

/** 사진이 끝난 뒤에 붙어 있는 자료까지 버린다. 모양이 이상하면 null */
export function stripPhoto(buf: Buffer, type: 'jpeg' | 'png' | 'webp'): Buffer | null {
  try {
    return type === 'jpeg' ? jpeg(buf) : type === 'png' ? png(buf) : webp(buf);
  } catch {
    return null; // 길이가 맞지 않아 끝을 넘어 읽었다
  }
}

function jpeg(buf: Buffer): Buffer | null {
  const out = [buf.subarray(0, 2)];
  let at = 2;
  while (at < buf.length) {
    if (buf[at] !== 0xff) return null;
    const mark = buf[at + 1];
    if (mark === 0xff) {
      at++;
      continue;
    }
    // 여기부터는 그림 자료다. 끝 표시(FFD9)까지만 가져간다
    if (mark === 0xda) {
      const end = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
      out.push(end > at ? buf.subarray(at, end + 2) : buf.subarray(at));
      return Buffer.concat(out);
    }
    const size = buf.readUInt16BE(at + 2);
    if (size < 2) return null;
    // APP0(형식)·APP2(색)·APP14(색 변환)는 그림을 제대로 보는 데 필요하다. 나머지 APP 과 설명 글은 버린다
    const keep = (mark < 0xe0 || mark > 0xef || mark === 0xe0 || mark === 0xe2 || mark === 0xee) && mark !== 0xfe;
    if (keep) out.push(buf.subarray(at, at + 2 + size));
    at += 2 + size;
  }
  return null;
}

const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs']);
function png(buf: Buffer): Buffer | null {
  const out = [buf.subarray(0, 8)];
  for (let at = 8; at < buf.length; ) {
    const size = buf.readUInt32BE(at) + 12;
    const name = buf.toString('latin1', at + 4, at + 8);
    if (at + size > buf.length) return null;
    if (PNG_KEEP.has(name)) out.push(buf.subarray(at, at + size));
    if (name === 'IEND') return Buffer.concat(out);
    at += size;
  }
  return null;
}

const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ICCP', 'ANIM', 'ANMF']);
function webp(buf: Buffer): Buffer | null {
  const out: Buffer[] = [];
  const end = Math.min(buf.length, buf.readUInt32LE(4) + 8);
  for (let at = 12; at + 8 <= end; ) {
    const name = buf.toString('latin1', at, at + 4);
    const size = 8 + buf.readUInt32LE(at + 4);
    const whole = Buffer.from(buf.subarray(at, at + size + (size % 2)));
    if (whole.length < size) return null;
    if (name === 'VP8X') whole[8] &= ~0x0c; // 딸린 정보가 있다는 표시도 끈다
    if (WEBP_KEEP.has(name)) out.push(whole);
    at += size + (size % 2);
  }
  if (!out.length) return null;
  const body = Buffer.concat(out);
  const head = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}
