// 약관 읽기 화면
import { useEffect, useState } from 'react';
import { IconBack } from '../icons';
import { LEGAL_TITLES } from '../legalIndex';
import { openLegal, useStore } from '../store';

type Legal = typeof import('../legal');

export default function LegalSheet() {
  const id = useStore((s) => s.legalDoc);
  const [legal, setLegal] = useState<Legal | null>(null);
  const [failed, setFailed] = useState(false);

  // 본문은 처음 열 때 내려받는다
  useEffect(() => {
    if (!id || legal) return;
    setFailed(false);
    import('../legal').then(setLegal, () => setFailed(true));
  }, [id, legal]);

  if (!id) return null;
  if (!legal) {
    return (
      <section className="legal" role="dialog" aria-modal="true" aria-label={LEGAL_TITLES[id]}>
        <header className="room-head">
          <button className="icon-btn" aria-label="닫기" onClick={() => openLegal(null)}>
            <IconBack />
          </button>
          <h2>{LEGAL_TITLES[id]}</h2>
        </header>
        <div className="legal-body">
          <p className="legal-date">{failed ? '약관을 불러오지 못했어요. 연결을 확인하고 다시 열어 주세요.' : '불러오는 중이에요'}</p>
        </div>
      </section>
    );
  }
  const { LEGAL_DOCS, LEGAL_EFFECTIVE } = legal;
  const doc = LEGAL_DOCS[id];
  return (
    <section className="legal" role="dialog" aria-modal="true" aria-label={doc.title}>
      <header className="room-head">
        <button className="icon-btn" aria-label="닫기" onClick={() => openLegal(null)}>
          <IconBack />
        </button>
        <h2>{doc.title}</h2>
      </header>
      <div className="legal-body">
        <p className="legal-date">시행일 {LEGAL_EFFECTIVE}</p>
        {doc.sections.map((sec) => {
          const out: React.ReactNode[] = [];
          let bullets: string[] = [];
          const flush = () => {
            if (!bullets.length) return;
            out.push(
              <ul key={`u${out.length}`}>
                {bullets.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>,
            );
            bullets = [];
          };
          for (const p of sec.body) {
            if (p.startsWith('- ')) bullets.push(p.slice(2));
            else {
              flush();
              out.push(<p key={`p${out.length}`}>{p}</p>);
            }
          }
          flush();
          return (
            <section key={sec.heading}>
              <h3>{sec.heading}</h3>
              {out}
            </section>
          );
        })}
      </div>
    </section>
  );
}
