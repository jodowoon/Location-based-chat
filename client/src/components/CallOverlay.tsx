import { useEffect, useRef, useState } from 'react';
import { acceptCall, flipCamera, getLocalStream, getRemoteStream, hangup, toggleCamera, toggleMute } from '../call';
import { IconFlip, IconHangup, IconMic, IconMicOff, IconPhone, IconVideo, IconVideoOff } from '../icons';
import { useStore } from '../store';
import { fmtDuration } from '../util';
import Avatar from './Avatar';

export default function CallOverlay() {
  const call = useStore((s) => s.call);
  const remoteVideo = useRef<HTMLVideoElement>(null);
  const localVideo = useRef<HTMLVideoElement>(null);
  const remoteAudio = useRef<HTMLAudioElement>(null);
  const [, setBeat] = useState(0);

  const ver = call?.streamVer;
  const phase = call?.phase;
  useEffect(() => {
    const remote = getRemoteStream();
    const local = getLocalStream();
    if (remoteVideo.current && remoteVideo.current.srcObject !== remote) remoteVideo.current.srcObject = remote;
    if (remoteAudio.current && remoteAudio.current.srcObject !== remote) remoteAudio.current.srcObject = remote;
    if (localVideo.current && localVideo.current.srcObject !== local) localVideo.current.srcObject = local;
  }, [ver, phase]);

  const active = phase === 'active';
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setBeat((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [active]);

  if (!call) return null;
  const video = call.kind === 'video';
  const kindLabel = video ? '영상통화' : '음성통화';
  const statusText =
    call.phase === 'incoming'
      ? call.answering
        ? '연결하는 중'
        : `${kindLabel}가 왔어요`
      : call.phase === 'outgoing'
        ? '상대가 수락하기를 기다리는 중'
        : call.link === 'me'
          ? '다시 연결하는 중'
          : call.link === 'peer'
            ? '상대가 다시 연결하는 중'
            : call.phase === 'connecting'
          ? '연결하는 중'
          : fmtDuration((Date.now() - (call.startedAt ?? Date.now())) / 1000);
  const showRemoteVideo = video && call.phase === 'active';

  return (
    <div className={`call ${video ? 'call-video' : 'call-audio'} call-${call.phase}`} role="dialog" aria-modal="true" aria-label={kindLabel}>
      {video && <video ref={remoteVideo} className="call-remote" autoPlay playsInline style={{ opacity: showRemoteVideo ? 1 : 0 }} />}
      {!video && <audio ref={remoteAudio} autoPlay />}
      {video && call.phase !== 'incoming' && (
        <video ref={localVideo} className={`call-local${call.camOff ? ' off' : ''}${call.facing === 'environment' ? ' rear' : ''}`} autoPlay playsInline muted />
      )}

      <div className={`call-who${showRemoteVideo ? ' compact' : ''}`}>
        {!showRemoteVideo && (
          <div className={`call-avatar${call.phase === 'active' ? '' : ' ringing'}`}>
            <Avatar user={call.peer} size={116} />
          </div>
        )}
        <h2>{call.peer.nickname}</h2>
        <p>{statusText}</p>
      </div>

      {call.phase === 'incoming' ? (
        <div className="call-actions">
          <button className="call-btn decline" onClick={hangup}>
            <IconHangup size={30} />
            <span>거절</span>
          </button>
          <button className="call-btn accept" disabled={call.answering} onClick={acceptCall}>
            {video ? <IconVideo size={28} /> : <IconPhone size={28} />}
            <span>수락</span>
          </button>
        </div>
      ) : (
        <div className="call-actions">
          <button className={`call-btn plain${call.muted ? ' active' : ''}`} onClick={toggleMute} aria-pressed={call.muted}>
            {call.muted ? <IconMicOff size={26} /> : <IconMic size={26} />}
            <span>{call.muted ? '마이크 켜기' : '마이크 끄기'}</span>
          </button>
          {video && (
            <button className={`call-btn plain${call.camOff ? ' active' : ''}`} onClick={toggleCamera} aria-pressed={call.camOff}>
              {call.camOff ? <IconVideoOff size={26} /> : <IconVideo size={26} />}
              <span>{call.camOff ? '카메라 켜기' : '카메라 끄기'}</span>
            </button>
          )}
          {video && call.canFlip && (
            <button className="call-btn plain" onClick={flipCamera} disabled={call.camOff}>
              <IconFlip size={26} />
              <span>카메라 전환</span>
            </button>
          )}
          <button className="call-btn decline" onClick={hangup}>
            <IconHangup size={30} />
            <span>{call.phase === 'outgoing' ? '취소' : '끊기'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
