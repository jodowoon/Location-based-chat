// 같은 와이파이의 휴대폰에서 알림까지 쓰려면 이 컴퓨터의 인증서를 한 번 설치해야 한다. 그 방법을 알려 주는 화면 (/install)
import type { Express } from 'express';
import { caForPhone, isPrivateIp, localName } from '../cert';
import { getHttpsPort } from './guard';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const IPHONE = [
  ['Safari 로 이 화면을 연다', '다른 앱(카카오톡, Chrome) 안에서는 설치되지 않아요.'],
  ['위의 "인증서 받기"를 누르고 "허용"', '"프로파일이 다운로드됨"이 뜨면 닫아요.'],
  ['설정 앱을 열고 "프로파일이 다운로드됨" → 설치', '안 보이면 설정 → 일반 → VPN 및 기기 관리에 있어요. 설치 화면의 "더 자세한 정보"에서 아래 지문과 같은지 확인하세요.'],
  ['설정 → 일반 → 정보 → 맨 아래 "인증서 신뢰 설정"에서 "곁 집 안 서버"를 켠다', '이 단계를 빠뜨리면 알림을 켤 수 없어요.'],
  ['Safari 에서 아래의 "곁 열기" → 공유 → "홈 화면에 추가"', '전에 추가해 둔 곁 아이콘이 있으면 지우고 다시 추가하세요.'],
  ['홈 화면의 곁을 열고 내 정보 → "대화·전화·친구 요청 알림"을 켠다', '아이폰은 홈 화면에서 연 곁에서만 알림을 켤 수 있어요(iOS 16.4 이상).'],
];
const ANDROID = [
  ['위의 "인증서 받기"를 눌러 파일을 받는다', ''],
  ['설정에서 "인증서"를 검색해 "CA 인증서" 설치를 고른다', '갤럭시: 보안 및 개인정보 보호 → 기타 보안 설정 → 디바이스에 저장된 인증서 설치. 경고가 나오면 "무시하고 설치"를 누르고, 받은 gyeot-ca.crt 를 골라요.'],
  ['Chrome 에서 아래의 "곁 열기" → 메뉴 → "홈 화면에 추가"', ''],
  ['곁을 열고 내 정보 → "대화·전화·친구 요청 알림"을 켠다', ''],
];
const steps = (list: string[][]) => `<ol>${list.map(([t, d]) => `<li><b>${esc(t)}</b>${d ? `<span>${esc(d)}</span>` : ''}</li>`).join('')}</ol>`;

const STYLE = `
:root{color-scheme:light dark;--bg:#F6F3FF;--card:#fff;--ink:#221A44;--sub:#645C85;--line:#E3DCFA;--main:#6B4DE6;--on:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#15102B;--card:#211A40;--ink:#F1EDFF;--sub:#B4AAD8;--line:#372E60;--main:#9B84FF;--on:#15102B}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;word-break:keep-all}
main{max-width:560px;margin:0 auto;padding:32px 20px 56px}h1{font-size:26px;line-height:1.35;margin:0 0 8px}h2{font-size:18px;margin:32px 0 8px}p{margin:0 0 16px;color:var(--sub)}
a.btn{display:block;text-align:center;padding:15px;border-radius:14px;font-weight:700;text-decoration:none;background:var(--main);color:var(--on)}a.btn.line{background:none;color:var(--main);border:1.5px solid var(--main)}
ol{margin:0;padding-left:24px}li{margin:0 0 14px;padding-left:4px}li span{display:block;color:var(--sub);font-size:14px}
.note{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:24px 0}.note b{display:block}.note p{font-size:14px;margin:4px 0 0}
code{display:block;margin-top:8px;font:13px/1.6 ui-monospace,Menlo,monospace;overflow-wrap:anywhere;color:var(--ink)}`;

export function installPage(host: string, userAgent: string): string | null {
  const ca = caForPhone();
  const name = host.replace(/:\d+$/, '');
  if (!ca || !getHttpsPort()) return null;
  const open = `https://${isPrivateIp(name) || name.endsWith('.local') ? name : localName()}:${getHttpsPort()}`;
  const parts = [`<h2>아이폰</h2>${steps(IPHONE)}`, `<h2>안드로이드</h2>${steps(ANDROID)}`];
  if (/Android/.test(userAgent)) parts.reverse();
  return `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>휴대폰에 곁 설치하기</title><style>${STYLE}</style>
<main><h1>휴대폰에 곁 설치하기</h1><p>이 컴퓨터의 인증서를 한 번 설치하면 주소 경고가 사라지고 알림을 받을 수 있어요.</p>
<a class="btn" href="/gyeot-ca.crt">인증서 받기</a>
${parts.join('')}
<a class="btn line" href="${esc(open)}">곁 열기</a>
<div class="note"><b>설치하기 전에 지문을 맞춰 보세요</b><p>서버를 켠 컴퓨터 화면에 나온 지문과 같아야 해요. 다르면 설치하지 마세요.</p><code>${ca.fingerprint}</code></div>
<div class="note"><b>이 인증서로 할 수 있는 일</b><p>집 안 주소(192.168.x.x 등)와 .local 이름에만 쓸 수 있게 만들어져, 다른 사이트에는 쓸 수 없어요. 곁을 그만 쓰면 휴대폰 설정의 같은 자리에서 지우세요.</p></div></main></html>`;
}

export function bindInstall(app: Express) {
  app.get('/install', (req, res, next) => {
    const page = installPage(req.headers.host ?? '', String(req.headers['user-agent'] ?? ''));
    if (!page) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(page);
  });
  app.get('/gyeot-ca.crt', (_req, res) => {
    const ca = getHttpsPort() ? caForPhone() : null;
    if (!ca) return void res.status(404).end();
    // 첨부 파일이라고 적으면 아이폰이 인증서로 열지 않고 파일로만 저장할 수 있어, 형식만 알려 준다
    res.type('application/x-x509-ca-cert').send(ca.der);
  });
}
