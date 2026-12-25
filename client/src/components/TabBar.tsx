import { IconChat, IconFriends, IconMap, IconMe } from '../icons';
import { setTab, useStore, type Tab } from '../store';

const TABS: { id: Tab; label: string; Icon: typeof IconMap }[] = [
  { id: 'map', label: '지도', Icon: IconMap },
  { id: 'chats', label: '채팅', Icon: IconChat },
  { id: 'friends', label: '친구', Icon: IconFriends },
  { id: 'me', label: '내 정보', Icon: IconMe },
];

export default function TabBar() {
  const tab = useStore((s) => s.tab);
  const unread = useStore((s) => Object.values(s.rooms).reduce((n, r) => n + r.unread, 0));
  const requests = useStore((s) => s.requestsIn.length);
  const badge: Partial<Record<Tab, number>> = { chats: unread, friends: requests };

  return (
    <nav className="tabbar" aria-label="메뉴">
      {TABS.map(({ id, label, Icon }) => (
        <button key={id} className={tab === id ? 'on' : ''} aria-current={tab === id ? 'page' : undefined} onClick={() => setTab(id)}>
          <span className="tab-icon">
            <Icon size={25} solid={tab === id} />
            {!!badge[id] && <span className="badge">{badge[id]! > 99 ? '99+' : badge[id]}</span>}
          </span>
          <span className="tab-label">{label}</span>
        </button>
      ))}
    </nav>
  );
}
