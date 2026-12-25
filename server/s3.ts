// S3 방식 저장소(AWS S3, Cloudflare R2, 네이버 클라우드 등)에 파일을 넣고 꺼낸다. 사진 저장과 백업 보관이 함께 쓴다.
import { AwsClient } from 'aws4fetch';
import type { S3Config } from './config';

export function openS3(cfg: S3Config) {
  const aws = new AwsClient({ accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey, region: cfg.region, service: 's3', retries: 3 });
  const url = (key: string) => `${cfg.endpoint}/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const fail = async (what: string, res: Response) => new Error(`저장소 ${what} 실패 (${res.status}) ${(await res.text()).slice(0, 200)}`);

  return {
    async put(key: string, body: Buffer | Blob, type = 'application/octet-stream'): Promise<void> {
      const size = body instanceof Blob ? body.size : body.length;
      const res = await aws.fetch(url(key), { method: 'PUT', body: body as BodyInit, headers: { 'Content-Type': type, 'Content-Length': String(size) } });
      if (!res.ok) throw await fail('저장', res);
    },
    async get(key: string): Promise<Buffer | null> {
      const res = await aws.fetch(url(key));
      if (res.status === 404) return null;
      if (!res.ok) throw await fail('읽기', res);
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(key: string): Promise<void> {
      const res = await aws.fetch(url(key), { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw await fail('삭제', res);
    },
    async list(prefix: string): Promise<string[]> {
      const res = await aws.fetch(`${cfg.endpoint}/${cfg.bucket}?list-type=2&prefix=${encodeURIComponent(prefix)}`);
      if (!res.ok) throw await fail('목록', res);
      const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
      return [...(await res.text()).matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => unescape(m[1])).sort();
    },
  };
}
