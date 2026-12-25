import { useEffect, useRef, useState } from 'react';
import { BIO_MAX, NICKNAME_MAX, STATUS_MAX, TAGS_MAX, type NotifyPrefs } from '../../../shared/types';
import { TagPicker } from '../components/Tags';
import { VisibilityPicker } from '../components/Visibility';
import { deleteAccount, logout, unblockUser, updateProfile } from '../actions';
import { disablePush, enablePush, isIos } from '../push';
import Avatar from '../components/Avatar';
import { IconCamera, IconChevron, IconShield } from '../icons';
import { LEGAL_TITLES, type LegalDocId } from '../legalIndex';
import { confirmDialog, openAdmin, openLegal, openSheet, setTheme, statusOf, toast, useStore, type Theme } from '../store';
import { chars, resizeAvatar } from '../util';

const toClock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const toMinutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

export default function SettingsScreen() {
  const me = useStore((s) => s.me)!;
  const blocked = useStore((s) => s.blocked);
  const pushState = useStore((s) => s.pushState);
  const theme = useStore((s) => s.theme);
  const [pushBusy, setPushBusy] = useState(false);
  const [nickname, setNickname] = useState(me.nickname);
  const [bio, setBio] = useState(me.bio);
  const [status, setStatus] = useState(statusOf(me));
  const [tags, setTags] = useState(me.tags);
  const [saving, setSaving] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // 다른 기기에서 바꾼 내용이 오면 따라간다
  useEffect(() => {
    setNickname(me.nickname);
    setBio(me.bio);
    setStatus(statusOf(me));
    setTags(me.tags);
  }, [me.nickname, me.bio, me.status, me.tags.join()]);

  const dirty = nickname.trim() !== me.nickname || bio.trim() !== me.bio || status.trim() !== statusOf(me) || tags.join() !== me.tags.join();
  const setNotify = (patch: Partial<NotifyPrefs>) => updateProfile({ notify: { ...me.notify, ...patch } });
  const quiet = me.notify.quiet;
  const setQuiet = (patch: Partial<NotifyPrefs['quiet']>) =>
    setNotify({ quiet: { ...quiet, ...patch, tz: Intl.DateTimeFormat().resolvedOptions().timeZone || quiet.tz } });
  const valid = nickname.trim().length > 0;

  const save = async () => {
    setSaving(true);
    if (await updateProfile({
      nickname: nickname.trim(),
      bio: bio.trim(),
      tags,
      // 바꾸지 않은 상태까지 다시 보내면 24시간이 새로 시작되므로 바꿨을 때만
      ...(status.trim() !== statusOf(me) ? { status: status.trim() } : {}),
    })) toast('프로필을 저장했어요');
    setSaving(false);
  };

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    setPhotoBusy(true);
    try {
      const avatar = await resizeAvatar(file);
      if (await updateProfile({ avatar })) toast('프로필 사진을 바꿨어요');
    } catch (e) {
      toast((e as Error).message || '사진을 올리지 못했어요', 'error');
    }
    setPhotoBusy(false);
    if (fileRef.current) fileRef.current.value = '';
  };

  return (
    <div className="page">
      <header className="page-head">
        <h1>내 정보</h1>
        <p>지도와 대화방에서 다른 사람에게 보이는 모습이에요</p>
      </header>

      <section className="card profile-edit">
        <div className="photo">
          <button className="photo-btn" onClick={() => fileRef.current?.click()} disabled={photoBusy} aria-label="프로필 사진 바꾸기">
            <Avatar user={me} size={96} />
            <span className="photo-badge">
              <IconCamera size={17} />
            </span>
          </button>
          <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => pickPhoto(e.target.files?.[0])} />
          <div className="photo-actions">
            <button className="link" onClick={() => fileRef.current?.click()} disabled={photoBusy}>
              {photoBusy ? '올리는 중' : '사진 올리기'}
            </button>
            {me.avatar && (
              <button className="link muted" onClick={() => updateProfile({ avatar: null })}>
                사진 지우기
              </button>
            )}
          </div>
        </div>

        <label className="field">
          <span>
            닉네임 <em>{chars(nickname)}/{NICKNAME_MAX}</em>
          </span>
          <input value={nickname} onChange={(e) => chars(e.target.value) <= NICKNAME_MAX && setNickname(e.target.value)} />
        </label>
        <label className="field">
          <span>
            소개 <em>{chars(bio)}/{BIO_MAX}</em>
          </span>
          <input
            value={bio}
            onChange={(e) => chars(e.target.value) <= BIO_MAX && setBio(e.target.value)}
            placeholder="나를 한 줄로 소개해 보세요"
          />
        </label>
        <label className="field">
          <span>
            지금 상태 <em>{chars(status)}/{STATUS_MAX}</em>
          </span>
          <input
            value={status}
            onChange={(e) => chars(e.target.value) <= STATUS_MAX && setStatus(e.target.value)}
            placeholder="커피 마시는 중"
          />
          <small>지도에서 소개 대신 보이고, 24시간이 지나면 사라져요.</small>
        </label>
        <div className="field">
          <span>
            관심사 <em>{tags.length}/{TAGS_MAX}</em>
          </span>
          <TagPicker value={tags} onChange={setTags} max={TAGS_MAX} />
        </div>
        <button className="btn primary wide" disabled={!dirty || !valid || saving} onClick={save}>
          {saving ? '저장하는 중' : '프로필 저장'}
        </button>
      </section>

      <section className="card visibility-card">
        <h2>내 위치 공개</h2>
        <VisibilityPicker />
      </section>

      <section className="card switches">
        <label className="switch-row">
          <span>
            <b>대화·전화·친구 요청 알림</b>
            <small>
              {pushState === 'needs-install'
                ? '아이폰에서는 공유 → "홈 화면에 추가"로 설치한 뒤에 켤 수 있어요.'
                : pushState === 'needs-cert' ? (
                  isIos ? (
                    <>
                      이 기기가 아직 곁의 인증서를 믿지 않아요. Safari 에서 <b className="address">{location.host}/install</b> 을 열어 안내대로 설치한 뒤 다시 와 주세요.
                    </>
                  ) : (
                    <>
                      이 기기가 아직 곁의 인증서를 믿지 않아요. <a href="/install">설치 방법 보기</a>
                    </>
                  )
                ) : pushState === 'unsupported'
                  ? '이 브라우저(또는 이 주소)에서는 알림을 쓸 수 없어요.'
                  : pushState === 'denied'
                    ? '브라우저에서 알림이 막혀 있어요. 브라우저 설정에서 허용해 주세요.'
                    : '앱을 보고 있지 않을 때 말을 걸거나 전화하거나 친구 요청을 보내면 이 기기로 알려 드려요.'}
            </small>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={pushState === 'on'}
            disabled={pushBusy || pushState === 'unsupported' || pushState === 'needs-cert' || pushState === 'denied'}
            onChange={async (e) => {
              setPushBusy(true);
              await (e.target.checked ? enablePush() : disablePush());
              setPushBusy(false);
            }}
          />
        </label>
        <label className="switch-row">
          <span>
            <b>알림에 내용 보이기</b>
            <small>끄면 누가 무슨 말을 했는지 없이 "새 메시지가 왔어요"만 떠요.</small>
          </span>
          <input type="checkbox" role="switch" checked={me.notify.preview} onChange={(e) => setNotify({ preview: e.target.checked })} />
        </label>
        <label className="switch-row">
          <span>
            <b>방해 금지 시간</b>
            <small>이 시간에는 대화도 전화도 알림이 울리지 않아요. 온 대화는 그대로 쌓여요.</small>
          </span>
          <input type="checkbox" role="switch" checked={quiet.on} onChange={(e) => setQuiet({ on: e.target.checked })} />
        </label>
        {quiet.on && (
          <div className="quiet-times">
            <input type="time" aria-label="시작 시각" value={toClock(quiet.from)} onChange={(e) => e.target.value && setQuiet({ from: toMinutes(e.target.value) })} />
            <span>부터</span>
            <input type="time" aria-label="끝 시각" value={toClock(quiet.to)} onChange={(e) => e.target.value && setQuiet({ to: toMinutes(e.target.value) })} />
            <span>까지</span>
          </div>
        )}
      </section>

      <section className="card theme-card">
        <b>화면 모드</b>
        <div className="seg" role="radiogroup" aria-label="화면 모드">
          {(
            [
              ['system', '기기 설정대로'],
              ['light', '밝게'],
              ['dark', '어둡게'],
            ] as [Theme, string][]
          ).map(([key, label]) => (
            <button key={key} role="radio" aria-checked={theme === key} className={theme === key ? 'on' : ''} onClick={() => setTheme(key)}>
              {label}
            </button>
          ))}
        </div>
      </section>

      {me.isAdmin && (
        <button className="card nav-row admin-entry" onClick={() => openAdmin(true)}>
          <IconShield size={22} />
          <span>
            <b>운영자 화면</b>
            <small>신고 처리, 사진 검수, 사용자 정지, 서버 현황, 화면 오류</small>
          </span>
          <IconChevron size={20} />
        </button>
      )}

      {blocked.length > 0 && (
        <section>
          <h2 className="section-title">차단한 사람 {blocked.length}</h2>
          <ul className="rows">
            {blocked.map((u) => (
              <li key={u.id} className="row">
                <Avatar user={u} size={42} />
                <span className="row-main">
                  <b>{u.nickname}</b>
                </span>
                <button className="chip ghost" onClick={() => unblockUser(u.id)}>
                  차단 풀기
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card rules">
        <h2>곁의 규칙</h2>
        <ul>
          <li>대화는 보낸 지 24시간이 지나면 지워져요. 친구와 나눈 대화도 같아요.</li>
          <li>24시간 동안 대화가 없던 대화방은 통째로 사라져요.</li>
          <li>친구 목록은 지워지지 않아요.</li>
          <li>음성·영상통화는 상대가 수락해야 연결돼요.</li>
          <li>보낸 메시지를 삭제하면 상대의 대화방에서도 지워져요.</li>
          <li>동네 대화방은 내 위치에서 3km 안에 있는 것만 들어갈 수 있어요.</li>
          <li>불쾌한 상대는 프로필이나 대화방에서 신고하고 차단할 수 있어요.</li>
        </ul>
      </section>

      <section className="card nav-list">
        <h2>약관과 정책</h2>
        {(Object.keys(LEGAL_TITLES) as LegalDocId[]).map((id) => (
          <button key={id} className="nav-row" onClick={() => openLegal(id)}>
            <span>{LEGAL_TITLES[id]}</span>
            <IconChevron size={20} />
          </button>
        ))}
      </section>

      <button className="card nav-row devices-entry" onClick={() => openSheet('pin')}>
        <span>
          <b>2단계 비밀번호</b>
          <small>{me.hasPin ? '켜져 있어요. 새 기기에서 로그인할 때 한 번 더 물어요' : '문자 인증이 뚫려도 계정을 지킬 수 있게 숫자 6자리를 정해 주세요'}</small>
        </span>
        <IconChevron size={20} />
      </button>

      <button className="card nav-row devices-entry" onClick={() => openSheet('devices')}>
        <span>
          <b>로그인한 기기</b>
          <small>어떤 기기에서 쓰고 있는지 보고 로그아웃시킬 수 있어요</small>
        </span>
        <IconChevron size={20} />
      </button>

      <section className="card account">
        <span>
          <b>로그인한 번호</b>
          <small>{me.phoneTail ? `010-****-${me.phoneTail}` : '번호 정보 없음'}</small>
        </span>
        <button
          className="chip ghost"
          onClick={() =>
            confirmDialog({
              title: '로그아웃할까요?',
              body: '이 기기에서만 나가요. 같은 번호로 인증하면 친구와 프로필 그대로 다시 들어올 수 있어요.',
              confirmLabel: '로그아웃',
              onConfirm: logout,
            })
          }
        >
          로그아웃
        </button>
      </section>

      <button
        className="link danger center"
        onClick={() =>
          confirmDialog({
            title: '계정을 삭제할까요?',
            body: '프로필, 친구, 대화가 모두 지워지고 되돌릴 수 없어요.',
            confirmLabel: '계정 삭제',
            danger: true,
            onConfirm: deleteAccount,
          })
        }
      >
        계정 삭제
      </button>
    </div>
  );
}
