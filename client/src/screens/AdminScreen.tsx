// 운영자 화면: 현황, 신고 처리, 프로필 사진 검수, 사용자 정지, 금지어
import { useCallback, useEffect, useState } from 'react';
import {
  FOREVER,
  PIN_LENGTH,
  REPORT_REASONS,
  type AdminAction,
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

type Tab = 'stats' | 'reports' | 'photos' | 'users' | 'words' | 'errors' | 'logs';
const TABS: [Tab, string][] = [
  ['stats', '현황'],
  ['reports', '신고'],
  ['photos', '사진'],
  ['users', '사용자'],
  ['words', '금지어'],
  ['errors', '오류'],
  ['logs', '기록'],
];

const fail = (e: unknown) => toast((e as Error).message, 'error');

const ACTIONS: [AdminAction, string][] = [
  ['none', '문제없음'],
  ['warn', '경고'],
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
            <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'on' : ''} onClick={() => setTab(key)}>
              {label}
              {!!n && <span className="badge">{n}</span>}
            </button>
          );
        })}
      </nav>
      <div className="admin-body">
        {tab === 'stats' && <Stats stats={stats} />}
        {tab === 'reports' && <Reports onChange={loadStats} />}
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

  const load = useCallback(() => {
    ask<{ reports: AdminReport[] }>('admin:reports', { open }).then((r) => setList(r.reports), fail);
  }, [open]);
  useEffect(load, [load]);

  const show = (id: string) => {
    setNote('');
    ask<{ report: AdminReport }>('admin:report', { id }).then((r) => setDetail(r.report), fail);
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
            <div className="action-row">
              {ACTIONS.map(([key, label]) => (
                <button key={key} className={`chip${key === 'none' || key === 'warn' ? ' ghost' : ' danger'}`} onClick={() => resolve(key)}>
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
        여기에 넣은 말은 닉네임·소개에 쓸 수 없고, 대화에서는 ＊로 가려져요. 흔한 욕설은 기본으로 들어 있어 따로 넣지 않아도 돼요. 글자 사이에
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
