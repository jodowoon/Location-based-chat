// 약관 제목만 따로 둔다 — 긴 본문(legal.ts)은 사용자가 '보기'를 눌렀을 때 내려받는다.
import type { LegalDocId } from './legal';

export type { LegalDocId };

export const LEGAL_TITLES: Record<LegalDocId, string> = {
  terms: '서비스 이용약관',
  privacy: '개인정보 수집·이용 동의 및 처리방침',
  location: '위치기반서비스 이용약관',
};
