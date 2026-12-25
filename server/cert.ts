// 같은 와이파이의 휴대폰에서 쓸 때의 HTTPS 인증서.
//
// 브라우저는 "믿을 수 있는 인증서"가 있는 주소에서만 푸시 알림을 허락한다. 집 안 주소(192.168.x.x)에는 정식 인증서를 받을 수 없으므로,
// 이 컴퓨터가 작은 인증기관(CA)이 되어 서버 인증서를 발급하고, 휴대폰에는 그 기관의 인증서를 한 번 설치한다(/install 안내 화면).
//
// 휴대폰에 기관을 하나 믿게 하는 일이므로, 이 기관이 할 수 있는 일을 인증서 안에 못 박아 둔다(name constraints):
// 집 안 주소와 .local 이름에만 쓸 수 있고, 열쇠가 새어 나가도 은행이나 메신저 같은 다른 사이트를 흉내 내는 데는 쓸 수 없다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as x509 from '@peculiar/x509';
import { KEY_DIR } from './config';

x509.cryptoProvider.set(crypto.webcrypto as Crypto);

const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const DAY = 86_400_000;
const CA_DAYS = 3650;
/** 애플은 직접 설치한 기관이 발급한 것이라도 825일이 넘는 서버 인증서를 받지 않는다 */
const LEAF_DAYS = 800;
const RENEW_DAYS = 60;

const caFile = path.join(KEY_DIR, 'ca.json');
const leafFile = path.join(KEY_DIR, 'cert.json');

interface Pair {
  key: string;
  cert: string;
}
interface Leaf extends Pair {
  names: string[];
  until: number;
  ca: string;
}

/** 집 안(사설) 주소인가. 192.168.evil.com 같은 이름에 속지 않게 숫자 넷으로 된 주소인지부터 본다 */
export const isPrivateIp = (ip: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

export const lanIps = () =>
  Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && isPrivateIp(i.address))
    .map((i) => i!.address);

/** 와이파이가 바뀌어 주소가 달라져도 그대로인 이름 (맥과 아이폰이 서로 알아본다) */
export const localName = () => `${os.hostname().split('.')[0].toLowerCase()}.local`;

const der = (tag: number, ...parts: Uint8Array[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([body.length < 128 ? Buffer.from([tag, body.length]) : Buffer.from([tag, 0x81, body.length]), body]);
};
const ALLOWED_NETS = [
  [10, 0, 0, 0, 255, 0, 0, 0],
  [127, 0, 0, 0, 255, 0, 0, 0],
  [172, 16, 0, 0, 255, 240, 0, 0],
  [192, 168, 0, 0, 255, 255, 0, 0],
];
const nameConstraints = () =>
  new x509.Extension(
    '2.5.29.30',
    true,
    der(
      0x30,
      der(
        0xa0,
        ...['local', 'localhost'].map((n) => der(0x30, der(0x82, Buffer.from(n)))),
        ...ALLOWED_NETS.map((n) => der(0x30, der(0x87, Buffer.from(n)))),
      ),
    ),
  );

const serial = () => `4${crypto.randomBytes(15).toString('hex')}`;
const keyPair = () => crypto.webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
const keyPem = async (k: CryptoKey) => x509.PemConverter.encode(await crypto.webcrypto.subtle.exportKey('pkcs8', k), 'PRIVATE KEY');

async function makeCa(): Promise<Pair> {
  const keys = await keyPair();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: `CN=곁 집 안 서버 (${localName().replace(/[,+=]/g, '')})`,
    issuer: `CN=곁 집 안 서버 (${localName().replace(/[,+=]/g, '')})`,
    notBefore: new Date(Date.now() - DAY),
    notAfter: new Date(Date.now() + CA_DAYS * DAY),
    signingAlgorithm: ALG,
    publicKey: keys.publicKey,
    signingKey: keys.privateKey,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
      nameConstraints(),
    ],
  });
  return { key: await keyPem(keys.privateKey), cert: cert.toString('pem') };
}

/** 이 이름들(집 안 주소, .local 이름)에 쓸 서버 인증서를 발급한다 */
async function issue(ca: Pair, names: string[]): Promise<Leaf> {
  const issuer = new x509.X509Certificate(ca.cert);
  const signingKey = (await crypto.webcrypto.subtle.importKey('pkcs8', x509.PemConverter.decodeFirst(ca.key), ALG, false, ['sign'])) as CryptoKey;
  const keys = await keyPair();
  const until = Date.now() + LEAF_DAYS * DAY;
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: `CN=${names[0]}`,
    issuer: issuer.subject,
    notBefore: new Date(Date.now() - DAY),
    notAfter: new Date(until),
    signingAlgorithm: ALG,
    publicKey: keys.publicKey,
    signingKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension(names.map((n) => ({ type: /^[\d.]+$/.test(n) ? ('ip' as const) : ('dns' as const), value: n }))),
      await x509.AuthorityKeyIdentifierExtension.create(issuer),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  return { key: await keyPem(keys.privateKey), cert: cert.toString('pem'), names, until, ca: ca.cert };
}

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
};
const writeJson = (file: string, v: unknown) => fs.writeFileSync(file, JSON.stringify(v), { mode: 0o600 });

/**
 * 기관과 서버 인증서를 갖춰 둔다. 주소가 바뀌었거나 기한이 다가오면 서버 인증서만 새로 발급한다 —
 * 기관은 그대로라 휴대폰에 다시 설치할 필요가 없다. 새로 발급했으면 true
 */
export async function ensureCert(): Promise<boolean> {
  fs.mkdirSync(KEY_DIR, { recursive: true });
  let ca = readJson<Pair>(caFile);
  if (!ca) writeJson(caFile, (ca = await makeCa()));
  const names = [localName(), 'localhost', '127.0.0.1', ...lanIps()];
  const leaf = readJson<Leaf>(leafFile);
  // 주소가 늘어난 것이 없으면 그대로 쓴다 (와이파이를 잠깐 끈 것만으로 다시 발급하지 않는다)
  if (leaf && leaf.ca === ca.cert && names.every((n) => leaf.names.includes(n)) && leaf.until - Date.now() > RENEW_DAYS * DAY) return false;
  writeJson(leafFile, await issue(ca, names));
  return true;
}

/** HTTPS 서버에 줄 열쇠와 인증서. 아직 없으면 null */
export function serverPair(): Pair | null {
  const leaf = readJson<Leaf>(leafFile);
  return leaf && { key: leaf.key, cert: `${leaf.cert}\n${leaf.ca}` };
}

/** 휴대폰에 설치할 기관 인증서와, 바꿔치기되지 않았는지 맞춰 볼 지문 */
export function caForPhone(): { der: Buffer; fingerprint: string } | null {
  const ca = readJson<Pair>(caFile);
  if (!ca) return null;
  const cert = new crypto.X509Certificate(ca.cert);
  return { der: cert.raw, fingerprint: cert.fingerprint256 };
}
