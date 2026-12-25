// 인증번호 문자 발송.
// SMS_PROVIDER=solapi 와 열쇠·발신번호를 주면 솔라피로 실제 문자를 보낸다. 다른 업체를 쓰려면 SmsSender 를 하나 더 만들면 된다.
import crypto from 'node:crypto';
import { IS_PROD } from './config';

export interface SmsSender {
  name: string;
  /** to 는 숫자만 있는 국내 번호(01012345678). 실패하면 예외를 던진다 */
  send(to: string, text: string): Promise<void>;
}

/** 시험 모드: 문자를 보내지 않고 서버 화면에 찍는다. 인증번호는 응답에도 실려 앱 화면에 보인다 */
const devSender: SmsSender = {
  name: 'dev',
  async send(to, text) {
    if (process.env.QUIET !== '1') console.log(`[문자 대신 출력] ${to.slice(0, 3)}-****-${to.slice(-4)}  ${text}`);
  },
};

/**
 * 솔라피(https://solapi.com). 인증 방식과 주소는 솔라피 공식 Node SDK 소스(authenticator.ts, messageService.ts)에서 확인한 것이다:
 * Authorization: HMAC-SHA256 apiKey=…, date=…, salt=…, signature=HMAC-SHA256(date + salt, apiSecret) 의 16진수
 * 발신번호(from)는 솔라피에 미리 등록한 번호여야 한다.
 */
function solapiSender(apiKey: string, apiSecret: string, from: string): SmsSender {
  return {
    name: 'solapi',
    async send(to, text) {
      const date = new Date().toISOString();
      const salt = crypto.randomBytes(16).toString('hex');
      const signature = crypto.createHmac('sha256', apiSecret).update(date + salt).digest('hex');
      const res = await fetch('https://api.solapi.com/messages/v4/send-many/fast', {
        method: 'POST',
        headers: {
          Authorization: `HMAC-SHA256 apiKey=${apiKey}, date=${date}, salt=${salt}, signature=${signature}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messages: [{ to, from: from.replace(/\D/g, ''), text }] }),
        signal: AbortSignal.timeout(8000),
      });
      const body = (await res.json().catch(() => ({}))) as {
        errorCode?: string;
        errorMessage?: string;
        failedMessageList?: { statusCode?: string; statusMessage?: string }[];
      };
      if (!res.ok) throw new Error(`solapi ${res.status} ${body.errorCode ?? ''} ${body.errorMessage ?? ''}`);
      const failed = body.failedMessageList?.[0];
      if (failed) throw new Error(`solapi 접수 실패 ${failed.statusCode ?? ''} ${failed.statusMessage ?? ''}`);
    },
  };
}

function pickSender(): SmsSender | null {
  const { SMS_PROVIDER, SOLAPI_API_KEY, SOLAPI_API_SECRET, SMS_FROM } = process.env;
  if (SMS_PROVIDER === 'solapi') {
    if (SOLAPI_API_KEY && SOLAPI_API_SECRET && SMS_FROM) return solapiSender(SOLAPI_API_KEY, SOLAPI_API_SECRET, SMS_FROM);
    console.error('SMS_PROVIDER=solapi 인데 SOLAPI_API_KEY, SOLAPI_API_SECRET, SMS_FROM 가운데 빠진 값이 있습니다.');
    return null;
  }
  // 운영 환경에서는 시험 모드를 절대 쓰지 않는다 — 인증번호가 응답에 실리면 누구나 남의 번호로 들어올 수 있다.
  return IS_PROD ? null : devSender;
}

export const sms = pickSender();
export const smsIsDev = sms === devSender;
