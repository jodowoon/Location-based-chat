// 문 앞에서 하는 확인. 웹 요청과 실시간 연결이 모두 이것을 거친다.
//   어디에서 왔는가(주소), 어떤 이름으로 불렀는가(Host), 어느 화면이 보냈는가(Origin), 너무 잦지 않은가, 누구인가(쿠키)
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import type { TLSSocket } from 'node:tls';
import { IS_PROD, PUBLIC_HOSTS, TRUST_PROXY } from '../config';
import { isPrivateIp } from '../cert';

// ───────── 주소

const plainIp = (ip: string | undefined) => (ip ?? '').replace(/^::ffff:/, '');

/** IPv6 는 한 집이 앞자리(/64) 하나를 통째로 받아 뒷자리를 마음대로 바꿀 수 있다. 앞자리만 본다 */
function netOf(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.replace(/%.*$/, '').toLowerCase().split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const all = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back];
  return all.slice(0, 4).map((x) => Number.parseInt(x || '0', 16).toString(16)).join(':');
}

/** 같은 공유기 안의 IPv6 주소인가: 링크 로컬, 사설(ULA), 또는 이 컴퓨터와 앞자리가 같은 주소 */
function isHomeV6(ip: string): boolean {
  if (!ip.includes(':')) return false;
  if (/^(fe[89ab]|f[cd])/i.test(ip)) return true;
  return Object.values(os.networkInterfaces()).some((list) => list?.some((a) => a.family === 'IPv6' && !a.internal && netOf(a.address) === netOf(ip)));
}

/** 접속한 사람의 주소(횟수를 셀 때 쓴다). 앞단을 거친다고 정해 둔 만큼만 X-Forwarded-For 를 믿는다 (아무나 적어 보낼 수 있는 머리글이다) */
export function clientIp(req: IncomingMessage): string {
  const direct = plainIp(req.socket.remoteAddress);
  if (!TRUST_PROXY) return netOf(direct);
  const chain = [...String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => plainIp(s.trim())).filter(Boolean), direct];
  return netOf(chain[Math.max(0, chain.length - 1 - TRUST_PROXY)]);
}

const FORWARD_MARKS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'];

export const isLoopback = (req: IncomingMessage) => ['127.0.0.1', '::1'].includes(plainIp(req.socket.remoteAddress)) && !FORWARD_MARKS.some((h) => req.headers[h]);

/** 이 컴퓨터나 같은 와이파이에서 곧바로 온 요청인가. 터널이나 앞단을 거친 흔적이 있으면 아니다 */
export const isNearby = (req: IncomingMessage) => {
  const ip = plainIp(req.socket.remoteAddress);
  return (ip === '::1' || isPrivateIp(ip) || isHomeV6(ip)) && !FORWARD_MARKS.some((h) => req.headers[h]);
};

export const isSecure = (req: IncomingMessage) =>
  !!(req.socket as TLSSocket).encrypted || (TRUST_PROXY > 0 && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https');

// ───────── 이름과 출처

const hostName = (host: string) => host.toLowerCase().replace(/:\d+$/, '');

/**
 * 모르는 이름으로 부른 요청은 받지 않는다. 남의 사이트가 자기 이름을 이 서버의 집 안 주소로 돌려놓고
 * 방문자의 브라우저로 이 서버를 들여다보는 것(DNS rebinding)을 막는다.
 */
export function hostOk(req: IncomingMessage): boolean {
  const host = hostName(req.headers.host ?? '');
  if (!/^[a-z0-9.:[\]-]+$/.test(host)) return false;
  if (PUBLIC_HOSTS.includes(host) || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
  if (PUBLIC_HOSTS.length) return false;
  return IS_PROD || isPrivateIp(host) || /^[a-z0-9-]+\.local$/.test(host);
}

/**
 * 다른 사이트의 화면이 이 앱의 쿠키를 업고 보낸 요청인가. 브라우저는 상태를 바꾸는 요청과 웹소켓에 늘 Origin 을 붙인다.
 * 붙어 있지 않으면 브라우저가 아니라(도구·검사) 남의 쿠키를 업고 올 수 없다.
 */
export function originOk(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const u = new URL(origin);
    return u.host === req.headers.host || PUBLIC_HOSTS.includes(u.hostname);
  } catch {
    return false; // "null" 등
  }
}

// ───────── 잦기

/** 시간마다 비우는 셈. 프로세스마다 따로 세므로 실제 한도는 프로세스 수만큼 느슨하다 */
export function counter(windowMs: number) {
  let seen = new Map<string, number>();
  setInterval(() => (seen = new Map()), windowMs).unref();
  return {
    add: (key: string) => {
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      return n;
    },
    of: (key: string) => seen.get(key) ?? 0,
  };
}

// ───────── 쿠키
// 로그인 열쇠는 화면의 코드가 읽을 수 없는 쿠키(HttpOnly)에 둔다. 화면에 나쁜 코드가 끼어들어도 열쇠를 빼 갈 수 없다.
// __Host- 가 붙은 쿠키는 브라우저가 "https 이고, 바로 이 주소가 준 것"일 때만 받아 준다.

const nameFor = (secure: boolean) => (secure ? '__Host-gyeot' : 'gyeot');
const KEEP_SEC = 365 * 86_400;

export const sessionCookie = (req: IncomingMessage, token: string | null) =>
  `${nameFor(isSecure(req))}=${token ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? KEEP_SEC : 0}${isSecure(req) ? '; Secure' : ''}`;

/** 로그인 열쇠. 브라우저는 쿠키로, 도구와 검사는 Authorization 머리글로 보낸다 */
export function tokenOf(req: IncomingMessage): string | null {
  const name = nameFor(isSecure(req));
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? null;
}

// ───────── 암호화되지 않은 연결

let httpsPort = 0;
export const setHttpsPort = (port: number) => void (httpsPort = port);
export const getHttpsPort = () => httpsPort;

/** 같은 와이파이에서 http 로 들어왔는가. 인증번호와 대화가 그대로 보이므로 안내 화면만 보여 주고 https 로 보낸다 */
export const isPlainLan = (req: IncomingMessage) => httpsPort > 0 && !TRUST_PROXY && !isSecure(req) && !isLoopback(req);
