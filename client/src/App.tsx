import { lazy, Suspense, useEffect } from 'react';
import CallOverlay from './components/CallOverlay';
import { ConfirmDialog, Toasts } from './components/Overlays';
import ProfileSheet from './components/ProfileSheet';
import DevicesSheet from './components/DevicesSheet';
import NearbySheet from './components/NearbySheet';
import PinSheet from './components/PinSheet';
import { TagFilterSheet } from './components/Tags';
import { VisibilitySheet } from './components/Visibility';
import TabBar from './components/TabBar';
import { startGeo } from './geo';
import ChatRoom from './screens/ChatRoom';
import ChatsScreen from './screens/ChatsScreen';
import FriendsScreen from './screens/FriendsScreen';
import MapScreen from './screens/MapScreen';
import Onboarding from './screens/Onboarding';
import SettingsScreen from './screens/SettingsScreen';
import { ConsentGate, SuspendedScreen } from './screens/Gates';
import { LEGAL_TITLES, type LegalDocId } from './legalIndex';
import LegalSheet from './components/LegalSheet';
import ReportSheet from './components/ReportSheet';
import PhotoViewer from './components/PhotoViewer';
import { connectSocket } from './socket';
import { useStore, openLegal } from './store';

// 스토어 심사와 외부 안내용: /?legal=privacy 처럼 열면 로그인 없이 약관을 바로 보여 준다
const linkedDoc = new URLSearchParams(location.search).get('legal');
if (linkedDoc && linkedDoc in LEGAL_TITLES) openLegal(linkedDoc as LegalDocId);

// 운영자 화면은 운영자만 쓰므로 필요할 때 내려받는다
const AdminScreen = lazy(() => import('./screens/AdminScreen'));

export default function App() {
  const signedIn = useStore((s) => s.signedIn);
  const ready = useStore((s) => s.ready);
  const tab = useStore((s) => s.tab);
  const openRoomId = useStore((s) => s.openRoomId);
  const suspended = useStore((s) => s.suspended);
  const gated = useStore((s) => !!s.me && (s.me.needsConsent || s.me.needsBirthDate));
  const adminOpen = useStore((s) => s.adminOpen);
  const sheet = useStore((s) => s.sheet);

  useEffect(() => {
    if (useStore.getState().signedIn) connectSocket();
  }, []);

  useEffect(() => {
    if (ready && !gated) startGeo();
  }, [ready, gated]);

  if (suspended) {
    return (
      <div className="app">
        <SuspendedScreen />
      </div>
    );
  }

  if (!signedIn) {
    return (
      <div className="app">
        <Onboarding />
        <LegalSheet />
        <ConfirmDialog />
        <Toasts />
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="app">
        <div className="splash">
          <span className="splash-dot" />
          <p>연결하는 중이에요</p>
        </div>
      </div>
    );
  }

  if (gated) {
    return (
      <div className="app">
        <ConsentGate />
        <LegalSheet />
        <ConfirmDialog />
        <Toasts />
      </div>
    );
  }

  return (
    <div className="app">
      <main className="views">
        {/* 지도는 한 번 만든 뒤 계속 살려 둔다 — 탭을 오갈 때마다 다시 그리지 않도록 */}
        <div className="view" hidden={tab !== 'map'}>
          <MapScreen active={tab === 'map'} />
        </div>
        {tab === 'chats' && (
          <div className="view">
            <ChatsScreen />
          </div>
        )}
        {tab === 'friends' && (
          <div className="view">
            <FriendsScreen />
          </div>
        )}
        {tab === 'me' && (
          <div className="view">
            <SettingsScreen />
          </div>
        )}
      </main>
      <TabBar />
      {(sheet === 'people' || sheet === 'groups') && <NearbySheet kind={sheet} />}
      {sheet === 'tags' && <TagFilterSheet />}
      {sheet === 'visibility' && <VisibilitySheet />}
      {sheet === 'devices' && <DevicesSheet />}
      {openRoomId && <ChatRoom key={openRoomId} roomId={openRoomId} />}
      <ProfileSheet />
      {adminOpen && (
        <Suspense fallback={null}>
          <AdminScreen />
        </Suspense>
      )}
      {sheet === 'pin' && <PinSheet />}
      <ReportSheet />
      <LegalSheet />
      <PhotoViewer />
      <ConfirmDialog />
      <CallOverlay />
      <Toasts />
    </div>
  );
}
