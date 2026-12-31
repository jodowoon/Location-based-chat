// 운영자 화면: 현황, 신고 처리, 프로필 사진 검수, 사용자 정지, 금지어
import { useCallback, useEffect, useState } from 'react';
import {
  FOREVER,
  PIN_LENGTH,
  REPORT_REASONS,
  SANCTION_NAMES,
  SERVICE_NOTICE_MAX,
  type AdminAction,
  type AdminAppeal,
  type Sanction,
  type SanctionAction,
  type ServiceNotice,
  type TransparencyMonth,
  type AdminError,
  type AdminLog,
  type AdminPhoto,
  type AdminReport,
  type AdminStats,
  type AdminUser,
} from '../../../shared/types';
import Avatar from '../components/Avatar';
import { VoiceBubble } from '../components/Voice';
import { useMedia } from '../media';
import { IconBack } from '../icons';
import { ask } from '../socket';
import { PinInput } from '../components/PinSheet';
import { confirmDialog, openAdmin, openPhoto, openSheet, toast, useStore } from '../store';
import { callText, fmtDate, fmtDateTime, parseCall } from '../util';

type Tab = 'stats' | 'reports' | 'appeals' | 'photos' | 'users' | 'words' | 'service' | 'numbers' | 'errors' | 'logs';
const TABS: [Tab, string][] = [
  ['stats', '현황'],
  ['reports', '신고'],
  ['appeals', '이의'],
  ['photos', '사진'],
  ['users', '사용자'],
  ['words', '금지어'],
  ['service', '알림·점검'],
  ['numbers', '투명성'],
  ['errors', '오류'],
  ['logs', '기록'],
];

const fail = (e: unknown) => toast((e as Error).message, 'error');

const ACTIONS: [AdminAction, string][] = [
  ['none', '문제없음'],
  ['warn', '경고'],
  ['suspend1', '1일 정지'],
  ['suspend7', '7일 정지'],
  ['suspend30', '30일 정지'],
  ['ban', '영구 정지'],
];
const actionLabel = (a: string | null) => ACTIONS.find(([k]) => k === a)?.[1] ?? '처리됨';

const suspendText = (u: AdminUser) =>
  !u.suspendedUntil ? null : u.suspendedUntil >= FOREVER ? '영구 정지' : `${fmtDate(u.suspendedUntil)}까지 정지`;

export default function AdminScreen() {
  const [tab, setTab] = useState<Tab>('stats');
  const [stats, setStats] = useState<AdminStats | null>(null);
  const hasPin = useStore((s) => !!s.me?.hasPin);
  /** 남의 대화를 열어 볼 수 있는 자리라 2단계 비밀번호를 확인한 뒤에 연다 */
  const [locked, setLocked] = useState(false);

  const loadStats = useCallback(() => {
    ask<{ stats: AdminStats }>('admin:stats').then(
      (r) => (setStats(r.stats), setLocked(false)),
      (e: Error & { code?: string }) => (e.code === 'pin_needed' || e.code === 'pin_unset' ? setLocked(true) : fail(e)),
    );
  }, []);
  useEffect(() => {
    if (locked) return;
    loadStats();
    const t = setInterval(loadStats, 5000);
    return () => clearInterval(t);
  }, [loadStats, locked]);
  // 방금 비밀번호를 정했으면 그것으로 확인한 셈이다
  useEffect(() => {
    if (hasPin) loadStats();
  }, [hasPin, loadStats]);

  return (
    <section className="admin" role="dialog" aria-modal="true" aria-label="운영자 화면">
      <header className="room-head">
        <button className="icon-btn" aria-label="닫기" onClick={() => openAdmin(false)}>
          <IconBack />
        </button>
        <h2>운영자 화면</h2>
      </header>
      {locked ? (
        <div className="admin-body">{hasPin ? <Unlock onDone={() => setLocked(false)} /> : <NeedPin />}</div>
      ) : !stats ? (
        <p className="admin-empty">불러오는 중이에요</p>
      ) : (
        <>
      <nav className="admin-tabs" role="tablist">
        {TABS.map(([key, label]) => {
          const n = key === 'reports' ? stats?.openReports : key === 'photos' ? stats?.pendingPhotos : key === 'errors' ? stats?.openErrors : 0;
          return (
            <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'on' : ''} onClick={(e) => {
              setTab(key);
              e.currentTarget.scrollIntoView({ inline: 'center', block: 'nearest' });
            }}>
              {label}
              {!!n && <span className="badge">{n}</span>}
            </button>
          );
        })}
      </nav>
      <div className="admin-body">
        {tab === 'stats' && <Stats stats={stats} />}
        {tab === 'reports' && <Reports onChange={loadStats} />}
        {tab === 'appeals' && <Appeals />}
        {tab === 'service' && <Service />}
        {tab === 'numbers' && <Numbers />}
        {tab === 'photos' && <Photos onChange={loadStats} />}
        {tab === 'users' && <Users />}
        {tab === 'words' && <Words />}
        {tab === 'errors' && <Errors onChange={loadStats} />}
        {tab === 'logs' && <Logs />}
      </div>
        </>
      )}
    </section>
  );
}

function NeedPin() {
  return (
    <div className="admin-gate">
      <h3>2단계 비밀번호를 먼저 정해 주세요</h3>
      <p>운영자 화면에서는 신고된 대화와 사용자 정보를 볼 수 있어요. 운영자 계정이 뚫려도 열리지 않게 비밀번호를 정해야 들어갈 수 있어요.</p>
      <button className="btn primary wide" onClick={() => openSheet('pin')}>
        비밀번호 정하기
      </button>
    </div>
  );
}

function Unlock({ onDone }: { onDone: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="admin-gate"
      onSubmit={(e) => {
        e.preventDefault();
        ask('pin:check', { pin }).then(onDone, (err: Error) => (setPin(''), setError(err.message)));
      }}
    >
      <h3>2단계 비밀번호를 확인해 주세요</h3>
      <p>확인하면 이 기기에서 12시간 동안 열려 있어요.</p>
      <PinInput label="2단계 비밀번호" value={pin} onChange={setPin} autoFocus />
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      <button className="btn primary wide" disabled={pin.length !== PIN_LENGTH}>
        확인
      </button>
    </form>
  );
}

/** 운영자가 무엇을 열어 보고 처리했는지. 지우거나 고칠 수 없다 */
function Logs() {
  const [list, setList] = useState<AdminLog[] | null>(null);
  useEffect(() => {
    ask<{ logs: AdminLog[] }>('admin:logs').then((r) => setList(r.logs), fail);
  }, []);
  if (!list) return <p className="admin-empty">불러오는 중이에요</p>;
  if (!list.length) return <p className="admin-empty">아직 남은 기록이 없어요</p>;
  return (
    <ul className="rows">
      {list.map((l) => (
        <li key={l.id} className="row">
          <span className="row-main">
            <b>{l.action}</b>
            <span className="row-preview">{l.target || l.admin}</span>
          </span>
          <span className="row-side">
            <time>{fmtDateTime(l.at)}</time>
            <small>{l.admin}</small>
          </span>
        </li>
      ))}
    </ul>
  );
}

function Stats({ stats }: { stats: AdminStats | null }) {
  if (!stats) return <p className="admin-empty">불러오는 중이에요</p>;
  const nodes = new Set(stats.workers.map((w) => w.node)).size;
  const cells: [string, number][] = [
    ['지금 접속', stats.online],
    ['가입자', stats.users],
    ['1분간 대화', stats.messagesPerMin],
    ['처리할 신고', stats.openReports],
    ['볼 사진', stats.pendingPhotos],
    ['정지 중', stats.suspended],
  ];
  return (
    <>
      <dl className="stat-grid">
        {cells.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value.toLocaleString('ko-KR')}</dd>
          </div>
        ))}
      </dl>
      <h3 className="section-title">서버 프로세스 {stats.workers.length}개</h3>
      <table className="admin-table">
        <thead>
          <tr>
            {nodes > 1 && <th>서버</th>}
            <th>번호</th>
            <th>연결</th>
            <th>지연</th>
            <th>메모리</th>
            <th>켜진 지</th>
          </tr>
        </thead>
        <tbody>
          {stats.workers.map((w) => (
            <tr key={`${w.node}:${w.slot}`} className={w.lagMs > 300 ? 'warn' : ''}>
              {nodes > 1 && <td>{w.node}</td>}
              <td>{w.slot}</td>
              <td>{w.sockets.toLocaleString('ko-KR')}</td>
              <td>{w.lagMs}ms</td>
              <td>{w.rssMb}MB</td>
              <td>{w.upSec < 3600 ? `${Math.floor(w.upSec / 60)}분` : `${Math.floor(w.upSec / 3600)}시간`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="admin-note">지연이 300ms 를 넘는 상태가 이어지면 서버가 버거운 것이니 프로세스 수나 서버를 늘려야 해요. 5초마다 새로 읽어요.</p>
    </>
  );
}

function Reports({ onChange }: { onChange: () => void }) {
  const [open, setOpen] = useState(true);
  const [list, setList] = useState<AdminReport[] | null>(null);
  const [detail, setDetail] = useState<AdminReport | null>(null);
  const [note, setNote] = useState('');
  /** 정해 둔 차례에 따른 다음 조치와, 그동안 받은 조치 */
  const [next, setNext] = useState<{ step: SanctionAction; history: Sanction[] } | null>(null);

  const load = useCallback(() => {
    ask<{ reports: AdminReport[] }>('admin:reports', { open }).then((r) => setList(r.reports), fail);
  }, [open]);
  useEffect(load, [load]);

  const show = (id: string) => {
    setNote('');
    ask<{ report: AdminReport; next: SanctionAction; history: Sanction[] }>('admin:report', { id }).then((r) => {
      setDetail(r.report);
      setNext({ step: r.next, history: r.history });
    }, fail);
  };

  const resolve = (action: AdminAction) => {
    if (!detail) return;
    const run = () =>
      ask('admin:resolve', { id: detail.id, action, note }).then(() => {
        toast(`처리했어요: ${actionLabel(action)}`);
        setDetail(null);
        load();
        onChange();
      }, fail);
    if (action === 'none' || action === 'warn') run();
    else {
      confirmDialog({
        title: `${detail.targetName}님을 ${actionLabel(action)}할까요?`,
        body: '지금 접속해 있으면 바로 끊기고, 기간 동안 로그인할 수 없어요.',
        confirmLabel: actionLabel(action),
        danger: true,
        onConfirm: run,
      });
    }
  };

  if (detail) {
    return (
      <div className="report-detail">
        <button className="link" onClick={() => setDetail(null)}>
          목록으로
        </button>
        <h3>
          {detail.targetName} <small>{REPORT_REASONS[detail.reason] ?? detail.reason}</small>
        </h3>
        <p className="admin-meta">
          신고한 사람 {detail.reporterName} · {fmtDateTime(detail.createdAt)}
          {detail.target ? ` · 받은 신고 ${detail.target.reports}건` : ' · 탈퇴한 계정'}
          {detail.target && suspendText(detail.target) ? ` · ${suspendText(detail.target)}` : ''}
        </p>
        {detail.detail && <p className="report-text">{detail.detail}</p>}

        <h4>신고 시점의 대화 {detail.evidence?.length ?? 0}개</h4>
        {detail.evidence?.length ? (
          <ol className="evidence">
            {detail.evidence.map((m, i) => {
              const fromTarget = m.senderId === detail.targetId;
              const call = m.kind === 'call' ? parseCall(m.body) : null;
              return (
                <li key={i} className={fromTarget ? 'target' : ''}>
                  <b>{fromTarget ? detail.targetName : detail.reporterName}</b>
                  {m.kind === 'image' ? (
                    m.body ? (
                      <button onClick={() => openPhoto(m.body)}>
                        <EvidencePhoto url={m.body} />
                      </button>
                    ) : (
                      <span className="muted">사진 (이미 지워짐)</span>
                    )
                  ) : m.kind === 'voice' ? (
                    m.body ? <VoiceBubble url={m.body} sec={0} mine={false} /> : <span className="muted">음성 (이미 지워짐)</span>
                  ) : m.kind === 'deleted' ? (
                    <span className="muted">보낸 사람이 지운 메시지</span>
                  ) : (
                    <span>{call ? callText(call, false) : m.body}</span>
                  )}
                  <time>{fmtDateTime(m.createdAt)}</time>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="admin-empty">두 사람 사이에 남아 있던 대화가 없어요</p>
        )}

        {detail.status === 'open' ? (
          <>
            <input className="admin-input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="처리 메모 (선택)" />
            {next && (
              <p className="admin-note step-note">
                정해 둔 차례로는 <b>{SANCTION_NAMES[next.step]}</b>이에요.{' '}
                {next.history.filter((s) => !s.revoked).length
                  ? `그동안 받은 조치: ${next.history.filter((s) => !s.revoked).map((s) => `${SANCTION_NAMES[s.action]}(${fmtDate(s.createdAt)})`).join(', ')}`
                  : '그동안 받은 조치가 없어요.'}
              </p>
            )}
            {detail.evidence?.some((m) => m.kind === 'image' && m.body && m.senderId === detail.targetId) && (
              <button
                className="chip ghost block-photo"
                onClick={() =>
                  confirmDialog({
                    title: '이 신고의 사진을 다시 올리지 못하게 막을까요?',
                    body: '신고당한 사람이 보낸 사진의 지문을 차단 목록에 올려요. 누구든 똑같은 파일은 다시 올릴 수 없어요. 조금이라도 고친 사진은 걸러내지 못해요.',
                    confirmLabel: '차단 목록에 올리기',
                    danger: true,
                    onConfirm: () => ask<{ blocked: number }>('admin:block-evidence', { id: detail.id }).then((r) => toast(`사진 ${r.blocked}장을 막았어요`), fail),
                  })
                }
              >
                증거 사진 차단
              </button>
            )}
            <div className="action-row">
              {ACTIONS.map(([key, label]) => (
                <button key={key} className={`chip${key === 'none' || key === 'warn' ? ' ghost' : ' danger'}${next?.step === key ? ' due' : ''}`} onClick={() => resolve(key)}>
                  {label}
                </button>
              ))}
            </div>
          </>
        ) : (
          <p className="admin-meta">
            처리: {actionLabel(detail.action)}
            {detail.note ? ` · ${detail.note}` : ''}
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="seg" role="tablist">
        <button className={open ? 'on' : ''} onClick={() => setOpen(true)}>
          처리할 신고
        </button>
        <button className={open ? '' : 'on'} onClick={() => setOpen(false)}>
          처리한 신고
        </button>
      </div>
      {!list ? (
        <p className="admin-empty">불러오는 중이에요</p>
      ) : list.length === 0 ? (
        <p className="admin-empty">{open ? '처리할 신고가 없어요' : '처리한 신고가 없어요'}</p>
      ) : (
        <ul className="rows">
          {list.map((r) => (
            <li key={r.id}>
              <button className="row" onClick={() => show(r.id)}>
                <span className="row-main">
                  <b>
                    {r.targetName}
                    <span className="tag">{REPORT_REASONS[r.reason] ?? r.reason}</span>
                  </b>
                  <span className="row-preview">{r.detail || `${r.reporterName}님이 신고`}</span>
                </span>
                <span className="row-side">
                  <time>{fmtDateTime(r.createdAt)}</time>
                  {r.status !== 'open' && <small>{actionLabel(r.action)}</small>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Photos({ onChange }: { onChange: () => void }) {
  const [list, setList] = useState<AdminPhoto[] | null>(null);
  const load = useCallback(() => {
    ask<{ photos: AdminPhoto[] }>('admin:photos').then((r) => setList(r.photos), fail);
  }, []);
  useEffect(load, [load]);

  const decide = (p: AdminPhoto, ok: boolean) =>
    ask('admin:photo', { id: p.id, ok }).then(() => {
      setList((cur) => cur?.filter((x) => x.id !== p.id) ?? null);
      onChange();
    }, fail);

  if (!list) return <p className="admin-empty">불러오는 중이에요</p>;
  if (!list.length) return <p className="admin-empty">새로 올라온 프로필 사진이 없어요</p>;
  return (
    <ul className="photo-grid">
      {list.map((p) => (
        <li key={p.id}>
          <button onClick={() => openPhoto(p.url)}>
            <img src={p.url} alt={`${p.nickname}님의 프로필 사진`} loading="lazy" />
          </button>
          <b>{p.nickname}</b>
          <div>
            <button className="chip ghost" onClick={() => decide(p, true)}>
              문제없음
            </button>
            <button className="chip danger" onClick={() => decide(p, false)}>
              내리기
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Users() {
  const [q, setQ] = useState('');
  const [list, setList] = useState<AdminUser[] | null>(null);
  const search = useCallback((query: string) => {
    ask<{ users: AdminUser[] }>('admin:users', { q: query }).then((r) => setList(r.users), fail);
  }, []);
  useEffect(() => search(''), [search]);

  const suspend = (u: AdminUser, days: number, label: string) =>
    confirmDialog({
      title: days === 0 ? `${u.nickname}님의 정지를 풀까요?` : `${u.nickname}님을 ${label}할까요?`,
      body: days === 0 ? '바로 다시 로그인할 수 있게 돼요.' : '지금 접속해 있으면 바로 끊기고, 기간 동안 로그인할 수 없어요.',
      confirmLabel: days === 0 ? '정지 풀기' : label,
      danger: days !== 0,
      onConfirm: () =>
        ask<{ user: AdminUser }>('admin:suspend', { userId: u.id, days }).then((r) => {
          setList((cur) => cur?.map((x) => (x.id === u.id ? r.user : x)) ?? null);
          toast(days === 0 ? '정지를 풀었어요' : `${label}했어요`);
        }, fail),
    });

  return (
    <>
      <form
        className="admin-search"
        onSubmit={(e) => {
          e.preventDefault();
          search(q);
        }}
      >
        <input className="admin-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="닉네임 또는 번호 끝 4자리" aria-label="사용자 찾기" />
        <button className="chip">찾기</button>
      </form>
      {!list ? (
        <p className="admin-empty">불러오는 중이에요</p>
      ) : !list.length ? (
        <p className="admin-empty">찾는 사용자가 없어요</p>
      ) : (
        <ul className="rows">
          {list.map((u) => (
            <li key={u.id} className="row user-row">
              <Avatar user={u} size={42} online={u.online} />
              <span className="row-main">
                <b>{u.nickname}</b>
                <span className="row-preview">
                  010-****-{u.phoneTail} · {fmtDate(u.createdAt)} 가입 · 신고 {u.reports}건
                  {suspendText(u) ? ` · ${suspendText(u)}` : ''}
                </span>
              </span>
              {u.suspendedUntil ? (
                <button className="chip ghost" onClick={() => suspend(u, 0, '')}>
                  정지 풀기
                </button>
              ) : (
                <span className="user-actions">
                  <button className="chip ghost" onClick={() => suspend(u, 7, '7일 정지')}>
                    7일
                  </button>
                  <button className="chip danger" onClick={() => suspend(u, -1, '영구 정지')}>
                    영구
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Words() {
  const [list, setList] = useState<string[] | null>(null);
  const [word, setWord] = useState('');
  useEffect(() => {
    ask<{ words: string[] }>('admin:words').then((r) => setList(r.words), fail);
  }, []);
  const change = (w: string, remove: boolean) =>
    ask<{ words: string[] }>('admin:word', { word: w, remove }).then((r) => {
      setList(r.words);
      if (!remove) setWord('');
    }, fail);

  return (
    <>
      <p className="admin-note">
        여기에 넣은 말은 닉네임·소개에 쓸 수 없고, 친구가 아닌 사람과의 대화와 동네 대화방에서는 이 말이 든 글이 보내지지 않아요(친구끼리는 막지 않아요). 흔한 욕설은 기본으로 들어 있어 따로 넣지 않아도 돼요. 글자 사이에
        띄어쓰기나 기호를 넣어도 걸러져요.
      </p>
      <form
        className="admin-search"
        onSubmit={(e) => {
          e.preventDefault();
          if (word.trim()) change(word.trim(), false);
        }}
      >
        <input className="admin-input" value={word} maxLength={20} onChange={(e) => setWord(e.target.value)} placeholder="금지할 말 (두 글자 이상)" aria-label="금지어" />
        <button className="chip" disabled={word.trim().length < 2}>
          넣기
        </button>
      </form>
      {list && list.length === 0 && <p className="admin-empty">따로 넣은 금지어가 없어요</p>}
      <ul className="word-list">
        {list?.map((w) => (
          <li key={w}>
            {w}
            <button aria-label={`${w} 빼기`} onClick={() => change(w, true)}>
              빼기
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** 이의 제기: 조치를 받은 사람이 다시 봐 달라고 낸 글 */
function Appeals() {
  const [open, setOpen] = useState(true);
  const [list, setList] = useState<AdminAppeal[] | null>(null);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const load = useCallback(() => {
    ask<{ appeals: AdminAppeal[] }>('admin:appeals', { open }).then((r) => setList(r.appeals), fail);
  }, [open]);
  useEffect(load, [load]);
  const decide = (a: AdminAppeal, accept: boolean) =>
    confirmDialog({
      title: accept ? `${a.nickname}님의 조치를 취소할까요?` : '조치를 그대로 둘까요?',
      body: accept ? '걸려 있던 정지가 풀리고, 이 조치는 다음 단계를 셀 때도 빠져요. 적은 답이 본인에게 전해져요.' : '적은 답이 본인에게 전해져요. 같은 조치에는 다시 이의를 낼 수 없어요.',
      confirmLabel: accept ? '조치 취소' : '그대로 두기',
      danger: !accept,
      onConfirm: () =>
        ask('admin:appeal', { id: a.id, accept, answer: answers[a.id] ?? '' }).then(() => {
          toast(accept ? '이의를 받아들였어요' : '조치를 그대로 두었어요');
          load();
        }, fail),
    });

  return (
    <>
      <div className="seg" role="tablist">
        <button className={open ? 'on' : ''} onClick={() => setOpen(true)}>
          답할 이의
        </button>
        <button className={open ? '' : 'on'} onClick={() => setOpen(false)}>
          답한 이의
        </button>
      </div>
      {!list ? (
        <p className="admin-empty">불러오는 중이에요</p>
      ) : list.length === 0 ? (
        <p className="admin-empty">{open ? '답할 이의 제기가 없어요' : '답한 이의 제기가 없어요'}</p>
      ) : (
        <ul className="appeal-list">
          {list.map((a) => (
            <li key={a.id}>
              <h3>
                {a.nickname} <small>{a.sanction ? `${SANCTION_NAMES[a.sanction.action]} · ${a.sanction.reason}` : '조치 기록 없음'}</small>
              </h3>
              <p className="admin-meta">
                {fmtDateTime(a.createdAt)} · 그동안 받은 조치 {a.history.filter((s) => !s.revoked).length}건
              </p>
              <p className="report-text">{a.text}</p>
              {a.status === 'open' ? (
                <>
                  <input
                    className="admin-input"
                    value={answers[a.id] ?? ''}
                    maxLength={300}
                    onChange={(e) => setAnswers({ ...answers, [a.id]: e.target.value })}
                    placeholder="본인에게 전할 답 (꼭 적어 주세요)"
                    aria-label={`${a.nickname}님에게 전할 답`}
                  />
                  <div className="action-row">
                    <button className="chip ghost" disabled={!(answers[a.id] ?? '').trim()} onClick={() => decide(a, false)}>
                      그대로 두기
                    </button>
                    <button className="chip" disabled={!(answers[a.id] ?? '').trim()} onClick={() => decide(a, true)}>
                      조치 취소
                    </button>
                  </div>
                </>
              ) : (
                <p className="admin-meta">
                  {a.status === 'accepted' ? '받아들임' : '받아들이지 않음'} · {a.answer}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** 모든 사람에게 보이는 알림 띠와 점검 */
function Service() {
  const [now, setNow] = useState<ServiceNotice | null | undefined>(undefined);
  const [text, setText] = useState('');
  useEffect(() => {
    ask<{ service: ServiceNotice | null }>('admin:service').then((r) => setNow(r.service), fail);
  }, []);
  const put = (body: { text: string | null; maintenance?: boolean }, done: string) =>
    ask<{ service: ServiceNotice | null }>('admin:service', body).then((r) => {
      setNow(r.service);
      setText('');
      toast(done);
    }, fail);

  return (
    <>
      <p className="admin-note">
        알림 띠는 모든 사람의 화면 위에 보여요. 점검을 시작하면 운영자가 아닌 사람은 바로 접속이 끊기고, 끝낼 때까지 들어올 수 없어요. 누구나 볼 수 있는
        상태 주소(/status)에도 같은 내용이 나와요.
      </p>
      {now === undefined ? (
        <p className="admin-empty">불러오는 중이에요</p>
      ) : now ? (
        <div className={`service-now${now.maintenance ? ' down' : ''}`}>
          <b>{now.maintenance ? '점검 중' : '알림 띠가 올라가 있어요'}</b>
          <p>{now.text}</p>
          <small>{fmtDateTime(now.at)}부터</small>
          <button className="chip" onClick={() => put({ text: null }, now.maintenance ? '점검을 끝냈어요' : '알림을 내렸어요')}>
            {now.maintenance ? '점검 끝내기' : '알림 내리기'}
          </button>
        </div>
      ) : (
        <p className="admin-empty">올라가 있는 알림이 없어요</p>
      )}
      <textarea className="admin-input service-text" rows={2} value={text} maxLength={SERVICE_NOTICE_MAX} onChange={(e) => setText(e.target.value)} placeholder="예: 오늘 밤 11시부터 10분쯤 점검해요" aria-label="알림에 적을 말" />
      <div className="action-row">
        <button className="chip ghost" disabled={!text.trim()} onClick={() => put({ text }, '알림을 올렸어요')}>
          알림 띠 올리기
        </button>
        <button
          className="chip danger"
          onClick={() =>
            confirmDialog({
              title: '점검을 시작할까요?',
              body: '운영자가 아닌 사람은 모두 바로 끊기고, 점검을 끝낼 때까지 들어올 수 없어요.',
              confirmLabel: '점검 시작',
              danger: true,
              onConfirm: () => put({ text, maintenance: true }, '점검을 시작했어요'),
            })
          }
        >
          점검 시작
        </button>
      </div>
    </>
  );
}

/** 달마다 센 숫자. 누구나 보는 투명성 보고(/transparency)와 같은 것 */
function Numbers() {
  const [data, setData] = useState<{ months: TransparencyMonth[]; blockedFiles: number; agency: { id: number; agency: string; basis: string; scope: string; result: string; created_at: number }[] } | null>(null);
  useEffect(() => {
    ask<NonNullable<typeof data>>('admin:transparency').then(setData, fail);
  }, []);
  if (!data) return <p className="admin-empty">불러오는 중이에요</p>;
  const sum = (o: object) => Object.values(o).reduce((a: number, b) => a + Number(b), 0);
  return (
    <>
      <p className="admin-note">
        이 숫자는 <a href="/transparency" target="_blank" rel="noreferrer">투명성 보고</a>로 누구에게나 공개돼요. 차단 목록에 올린 사진은 {data.blockedFiles}장이에요. 기관의 자료 요청은
        서버에서 <code>npm run admin -- agency</code> 로 적어요.
      </p>
      {data.months.length === 0 ? (
        <p className="admin-empty">아직 센 숫자가 없어요</p>
      ) : (
        <div className="admin-scroll">
          <table className="admin-table">
            <thead>
              <tr>
                <th>달</th>
                <th>신고</th>
                <th>경고</th>
                <th>정지</th>
                <th>이의</th>
                <th>받아들임</th>
                <th>막은 사진</th>
                <th>기관 요청</th>
              </tr>
            </thead>
            <tbody>
              {data.months.map((m) => (
                <tr key={m.month}>
                  <td>{m.month}</td>
                  <td>{m.reports}</td>
                  <td>{m.actions.warn ?? 0}</td>
                  <td>{sum(m.actions) - (m.actions.warn ?? 0)}</td>
                  <td>{m.appeals}</td>
                  <td>{m.appealsAccepted}</td>
                  <td>{m.blockedUploads}</td>
                  <td>
                    {m.agencyRequests}
                    {m.agencyRequests ? ` (제공 ${m.agencyProvided})` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data.agency.length > 0 && (
        <>
          <h4>기관의 자료 요청</h4>
          <ul className="rows">
            {data.agency.map((r) => (
              <li key={r.id} className="row">
                <span className="row-main">
                  <b>
                    {r.agency} <span className="tag">{r.result === 'provided' ? '제공' : '거절'}</span>
                  </b>
                  <span className="row-preview">
                    {r.basis}
                    {r.scope ? ` · ${r.scope}` : ''}
                  </span>
                </span>
                <span className="row-side">
                  <time>{fmtDate(r.created_at)}</time>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function EvidencePhoto({ url }: { url: string }) {
  const src = useMedia(url);
  return src === 'error' || src === 'gone' ? <span className="muted">{src === 'gone' ? '지워진 사진이에요' : '사진을 불러오지 못했어요'}</span> : src ? <img src={src} alt="신고에 붙은 사진" /> : null;
}

/** 사용자 화면에서 난 오류. 고친 뒤에 지우면 다시 났을 때 새로 올라온다 */
function Errors({ onChange }: { onChange: () => void }) {
  const [list, setList] = useState<AdminError[] | null>(null);
  useEffect(() => {
    ask<{ errors: AdminError[] }>('admin:errors').then((r) => setList(r.errors), fail);
  }, []);
  const clear = (id: number) =>
    ask<{ errors: AdminError[] }>('admin:error-clear', { id }).then((r) => {
      setList(r.errors);
      onChange();
    }, fail);

  if (!list) return <p className="admin-empty">불러오는 중이에요</p>;
  if (!list.length) return <p className="admin-empty">사용자 화면에서 난 오류가 없어요</p>;
  return (
    <ul className="error-list">
      {list.map((e) => (
        <li key={e.id}>
          <details>
            <summary>
              <b>{e.message}</b>
              <small>
                {e.screen} 화면에서 {e.count.toLocaleString('ko-KR')}번, 마지막 {fmtDateTime(e.lastAt)}
              </small>
            </summary>
            <pre>{e.stack || '위치 정보 없음'}</pre>
            <p className="admin-meta">{e.agent}</p>
          </details>
          <button className="chip ghost" onClick={() => clear(e.id)}>
            지우기
          </button>
        </li>
      ))}
    </ul>
  );
}
