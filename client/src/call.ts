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
/** 끊긴 채로 이만큼 지나면 통화를 끝낸다 (서버가 기다려 주는 시간보다 조금 길게) */
const GIVE_UP_MS = 32_000;
/** 다시 잇기를 되풀이하는 간격 */
const RETRY_MS = 4000;
let giveUpTimer = 0;
let retryTimer = 0;

export const getLocalStream = () => localStream;
export const getRemoteStream = () => remoteStream;

const setCall = (patch: Partial<CallState>) =>
  useStore.setState((s) => (s.call ? { call: { ...s.call, ...patch } } : s));
const bump = () => useStore.setState((s) => (s.call ? { call: { ...s.call, streamVer: s.call.streamVer + 1 } } : s));

const newCall = (peer: PublicUser, kind: CallKind, phase: CallState['phase'], callId: string | null = null): CallState => ({
  callId, peer, kind, phase, startedAt: null, muted: false, camOff: false, facing: 'user', canFlip: false, link: 'ok', streamVer: 0,
});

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
  const { iceServers, relayOnly } = useStore.getState();
  // 중계 서버가 있으면 늘 그리로 잇는다. 곧바로 이으면 통화 상대가 내 인터넷 주소를 알 수 있다
  pc = new RTCPeerConnection({ iceServers: iceServers as RTCIceServer[], ...(relayOnly ? { iceTransportPolicy: 'relay' } : {}) });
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
      settle();
      if (useStore.getState().call?.phase !== 'active') {
        setCall({ phase: 'active', startedAt: Date.now() });
        void checkCameras();
      }
    } else if (state === 'disconnected' || state === 'failed') wobble();
  };
}

// ───────── 통화 중에 연결이 끊겼을 때: 끝내지 않고 다시 잇는다

const live = () => {
  const phase = useStore.getState().call?.phase;
  return phase === 'active' || phase === 'connecting';
};

/** 다시 이어졌다 */
function settle() {
  clearTimeout(giveUpTimer);
  clearInterval(retryTimer);
  giveUpTimer = retryTimer = 0;
  setCall({ link: 'ok' });
}

/** 연결이 흔들린다. 한동안 다시 이어 보고, 끝내 안 되면 끝낸다 */
function wobble(link: 'me' | 'peer' = 'me') {
  if (!live()) return;
  if (useStore.getState().call?.link !== 'peer') setCall({ link });
  giveUpTimer ||= window.setTimeout(() => {
    toast('연결이 끊겨 통화가 끝났어요', 'error');
    hangup();
  }, GIVE_UP_MS);
  retryTimer ||= window.setInterval(() => void reconnectPeer(), RETRY_MS);
}

/** 새 길을 찾는다. 양쪽이 동시에 제안하면 엉키므로 제안은 늘 전화를 건 쪽이 하고, 받은 쪽은 해 달라고 부탁한다 */
async function reconnectPeer() {
  const call = useStore.getState().call;
  if (!pc || !call?.callId || !useStore.getState().connected) return;
  if (!isCaller) return send('call:signal', { callId: call.callId, data: { restart: true } });
  try {
    const offer = await pc.createOffer({ iceRestart: true });
    await pc.setLocalDescription(offer);
    send('call:signal', { callId: call.callId, data: { sdp: pc.localDescription } });
  } catch (e) {
    console.warn('call restart', e);
  }
}

/** 서버와의 연결이 끊겼다. 통화 중이면 그대로 두고, 아직 울리는 중이면 정리한다 */
export function onOffline() {
  if (!useStore.getState().call) return;
  if (live()) wobble();
  else cleanup();
}

/** 서버와 다시 연결됐다. 하던 통화가 있으면 이어받고, 울리고 있는 전화가 있으면 띄운다 */
export async function onOnline(ringing: { callId: string; from: PublicUser; kind: CallKind } | null) {
  const call = useStore.getState().call;
  if (!call) {
    // 푸시 알림을 눌러 들어온 경우 바로 받을 수 있게
    if (ringing) showIncoming(ringing.callId, ringing.from, ringing.kind);
    return;
  }
  if (!call.callId || !live()) return;
  try {
    const { peerGone } = await ask<{ peerGone: boolean }>('call:resume', { callId: call.callId });
    if (peerGone) {
      setCall({ link: 'peer' });
      return;
    }
    if (pc?.connectionState === 'connected') settle();
    await reconnectPeer();
  } catch (e) {
    if ((e as { code?: string }).code !== 'call_over') return; // 또 끊겼다 → 다음에 다시
    if (useStore.getState().call?.callId !== call.callId) return;
    cleanup();
    toast('연결이 끊긴 사이에 통화가 끝났어요');
  }
}

// 앱을 닫으면 상대가 기다리지 않게 바로 끊는다
window.addEventListener('pagehide', () => {
  if (useStore.getState().call) hangup();
});

// ───────── 앞뒤 카메라

async function checkCameras() {
  if (useStore.getState().call?.kind !== 'video') return;
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  setCall({ canFlip: devices.filter((d) => d.kind === 'videoinput').length > 1 });
}

let flipping = false;

export async function flipCamera() {
  const call = useStore.getState().call;
  const old = localStream?.getVideoTracks()[0];
  const sender = pc?.getSenders().find((x) => x.track === old);
  if (!call || !old || !sender || flipping) return;
  flipping = true;
  const open = (facing: CallState['facing']) =>
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing }, width: { ideal: 640 }, height: { ideal: 480 } } });
  const next = call.facing === 'user' ? 'environment' : 'user';
  // 많은 휴대폰은 카메라를 한 번에 하나만 열 수 있어, 쓰던 것을 먼저 놓는다
  old.stop();
  try {
    let facing: CallState['facing'] = next;
    const stream = await open(next).catch(() => {
      facing = call.facing;
      toast('카메라를 바꾸지 못했어요', 'error');
      return open(facing);
    });
    const track = stream.getVideoTracks()[0];
    const now = useStore.getState().call;
    if (!now || !localStream) return track.stop(); // 그 사이 통화가 끝났다
    track.enabled = !now.camOff;
    await sender.replaceTrack(track);
    localStream.removeTrack(old);
    localStream.addTrack(track);
    setCall({ facing });
    bump();
  } catch {
    toast('카메라를 다시 켜지 못했어요', 'error');
  } finally {
    flipping = false;
  }
}

function cleanup() {
  stopRing();
  clearTimeout(giveUpTimer);
  clearInterval(retryTimer);
  giveUpTimer = retryTimer = 0;
  pc?.close();
  pc = null;
  for (const t of localStream?.getTracks() ?? []) t.stop();
  localStream = null;
  remoteStream = null;
  pendingIce = [];
  useStore.setState({ call: null });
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
    call: newCall(peer, kind, 'outgoing'),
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
  lost: ['상대의 연결이 끊겨 통화가 끝났어요', '상대의 연결이 끊겨 통화가 끝났어요'],
};

function showIncoming(callId: string, from: PublicUser, kind: CallKind) {
  isCaller = false;
  useStore.setState({ call: newCall(from, kind, 'incoming', callId) });
  startRing();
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
    if (data.restart) {
      if (isCaller) await reconnectPeer();
      return;
    }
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

  // 상대의 연결이 끊겼다. 소리가 아직 오가고 있을 수도 있으니 끊지 않고 기다린다
  s.on('call:gone', ({ callId }: { callId: string }) => {
    if (useStore.getState().call?.callId === callId && live()) wobble('peer');
  });
  s.on('call:back', ({ callId }: { callId: string }) => {
    if (useStore.getState().call?.callId !== callId) return;
    if (pc?.connectionState === 'connected') settle();
    else setCall({ link: 'me' });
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
