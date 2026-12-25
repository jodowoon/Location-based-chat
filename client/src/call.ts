// 음성·영상 통화. 연결 정보(SDP·ICE)는 상대가 수락한 뒤에만 오간다 — 서버도 그 전에는 중계하지 않는다.
import type { Socket } from 'socket.io-client';
import type { CallKind, PublicUser } from '../../shared/types';
import { canCallOf, toast, useStore, type CallState } from './store';
import { ask, send } from './socket';

let pc: RTCPeerConnection | null = null;
let localStream: MediaStream | null = null;
let remoteStream: MediaStream | null = null;
let pendingIce: RTCIceCandidateInit[] = [];
let isCaller = false;

export const getLocalStream = () => localStream;
export const getRemoteStream = () => remoteStream;

const setCall = (patch: Partial<CallState>) =>
  useStore.setState((s) => (s.call ? { call: { ...s.call, ...patch } } : s));
const bump = () => useStore.setState((s) => (s.call ? { call: { ...s.call, streamVer: s.call.streamVer + 1 } } : s));

async function openMedia(kind: CallKind): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('이 브라우저에서는 통화를 할 수 없어요');
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: kind === 'video' ? { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } : false,
    });
  } catch {
    throw new Error(kind === 'video' ? '카메라와 마이크를 쓸 수 있게 허용해 주세요' : '마이크를 쓸 수 있게 허용해 주세요');
  }
}

function createPeer(callId: string) {
  pc = new RTCPeerConnection({ iceServers: useStore.getState().iceServers as RTCIceServer[] });
  remoteStream = new MediaStream();
  pendingIce = [];
  for (const track of localStream?.getTracks() ?? []) pc.addTrack(track, localStream!);

  pc.onicecandidate = (e) => {
    if (e.candidate) send('call:signal', { callId, data: { ice: e.candidate.toJSON() } });
  };
  pc.ontrack = (e) => {
    remoteStream!.addTrack(e.track);
    bump();
  };
  pc.onconnectionstatechange = () => {
    const state = pc?.connectionState;
    if (state === 'connected') {
      if (useStore.getState().call?.phase !== 'active') setCall({ phase: 'active', startedAt: Date.now() });
    } else if (state === 'failed') {
      toast('통화 연결이 끊겼어요', 'error');
      hangup();
    }
  };
}

function cleanup() {
  stopRing();
  pc?.close();
  pc = null;
  for (const t of localStream?.getTracks() ?? []) t.stop();
  localStream = null;
  remoteStream = null;
  pendingIce = [];
  useStore.setState({ call: null });
}

/** 연결이 끊겼을 때: 서버에 알릴 길이 없으니 조용히 정리만 한다 */
export function dropCall() {
  if (useStore.getState().call) cleanup();
}

export async function startCall(peer: PublicUser, kind: CallKind) {
  if (useStore.getState().call) return;
  if (!canCallOf(useStore.getState(), peer.id)) {
    toast('서로 대화를 나눈 뒤에 통화할 수 있어요');
    return;
  }
  isCaller = true;
  useStore.setState({
    profile: null,
    call: { callId: null, peer, kind, phase: 'outgoing', startedAt: null, muted: false, camOff: false, streamVer: 0 },
  });
  try {
    localStream = await openMedia(kind);
    bump();
    if (!useStore.getState().call) return cleanup(); // 준비되는 사이에 끊었다
    const { callId } = await ask<{ callId: string }>('call:invite', { peerId: peer.id, kind });
    if (!useStore.getState().call) {
      send('call:end', { callId });
      return cleanup();
    }
    setCall({ callId });
  } catch (e) {
    toast((e as Error).message, 'error');
    cleanup();
  }
}

export async function acceptCall() {
  const call = useStore.getState().call;
  if (!call?.callId || call.phase !== 'incoming') return;
  stopRing();
  try {
    localStream = await openMedia(call.kind);
    if (useStore.getState().call?.callId !== call.callId) return cleanup();
    createPeer(call.callId);
    // 받을 준비를 끝낸 뒤에 수락을 알린다 — 상대의 연결 제안을 놓치지 않게
    await ask('call:accept', { callId: call.callId });
    setCall({ phase: 'connecting' });
    bump();
  } catch (e) {
    toast((e as Error).message, 'error');
    send('call:reject', { callId: call.callId });
    cleanup();
  }
}

export function hangup() {
  const call = useStore.getState().call;
  if (!call) return;
  if (call.callId) send(call.phase === 'incoming' ? 'call:reject' : 'call:end', { callId: call.callId });
  cleanup();
}

export function toggleMute() {
  const call = useStore.getState().call;
  if (!call) return;
  const muted = !call.muted;
  for (const t of localStream?.getAudioTracks() ?? []) t.enabled = !muted;
  setCall({ muted });
}

export function toggleCamera() {
  const call = useStore.getState().call;
  if (!call) return;
  const camOff = !call.camOff;
  for (const t of localStream?.getVideoTracks() ?? []) t.enabled = !camOff;
  setCall({ camOff });
}

const CLOSED_TEXT: Record<string, [caller: string, callee: string]> = {
  rejected: ['상대가 통화를 받지 않기로 했어요', ''],
  timeout: ['상대가 전화를 받지 않았어요', '받지 못한 전화가 있어요'],
  canceled: ['', '상대가 전화를 끊었어요'],
  ended: ['통화가 끝났어요', '통화가 끝났어요'],
};

function showIncoming(callId: string, from: PublicUser, kind: CallKind) {
  isCaller = false;
  useStore.setState({
    call: { callId, peer: from, kind, phase: 'incoming', startedAt: null, muted: false, camOff: false, streamVer: 0 },
  });
  startRing();
}

/** 접속했을 때 아직 울리고 있는 전화가 있으면 바로 받을 수 있게 띄운다 (푸시 알림을 눌러 들어온 경우) */
export function ringFromInit(ringing: { callId: string; from: PublicUser; kind: CallKind } | null) {
  if (ringing && !useStore.getState().call) showIncoming(ringing.callId, ringing.from, ringing.kind);
}

export function bindCallEvents(s: Socket) {
  s.on('call:incoming', ({ callId, from, kind }: { callId: string; from: PublicUser; kind: CallKind }) => {
    const cur = useStore.getState().call;
    if (cur?.callId === callId) return;
    if (cur) {
      send('call:reject', { callId });
      return;
    }
    showIncoming(callId, from, kind);
  });

  s.on('call:accepted', async ({ callId }: { callId: string }) => {
    const call = useStore.getState().call;
    if (!call || call.callId !== callId) return;
    setCall({ phase: 'connecting' });
    try {
      createPeer(callId);
      const offer = await pc!.createOffer();
      await pc!.setLocalDescription(offer);
      send('call:signal', { callId, data: { sdp: pc!.localDescription } });
    } catch {
      toast('통화를 연결하지 못했어요', 'error');
      hangup();
    }
  });

  s.on('call:signal', async ({ callId, data }: { callId: string; data: any }) => {
    if (!pc || useStore.getState().call?.callId !== callId) return;
    try {
      if (data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          send('call:signal', { callId, data: { sdp: pc.localDescription } });
        }
        for (const ice of pendingIce.splice(0)) await pc.addIceCandidate(ice);
      } else if (data.ice) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.ice);
        else pendingIce.push(data.ice);
      }
    } catch (e) {
      console.warn('call signal', e);
    }
  });

  s.on('call:closed', ({ callId, reason }: { callId: string; reason: string }) => {
    const call = useStore.getState().call;
    if (!call || call.callId !== callId) return;
    const text = CLOSED_TEXT[reason]?.[isCaller ? 0 : 1];
    cleanup();
    if (text) toast(text);
  });
}

// ───────── 벨 소리 (파일 없이 만들어 낸다)

let ringCtx: AudioContext | null = null;
let ringTimer: number | null = null;

function startRing() {
  stopRing();
  const beep = () => {
    try {
      ringCtx ??= new AudioContext();
      const t = ringCtx.currentTime;
      for (const [i, freq] of [660, 880].entries()) {
        const osc = ringCtx.createOscillator();
        const gain = ringCtx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, t + i * 0.22);
        gain.gain.linearRampToValueAtTime(0.12, t + i * 0.22 + 0.03);
        gain.gain.linearRampToValueAtTime(0, t + i * 0.22 + 0.2);
        osc.connect(gain).connect(ringCtx.destination);
        osc.start(t + i * 0.22);
        osc.stop(t + i * 0.22 + 0.22);
      }
    } catch {
      /* 소리를 낼 수 없는 상태면 진동만 */
    }
    navigator.vibrate?.([180, 80, 180]);
  };
  beep();
  ringTimer = window.setInterval(beep, 1600);
}

function stopRing() {
  if (ringTimer !== null) clearInterval(ringTimer);
  ringTimer = null;
  navigator.vibrate?.(0);
}
