import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { PROFILE_MIN_ZOOM, USERS_MIN_ZOOM, type Cluster, type MapDelta, type PublicUser } from '../../../shared/types';
import { retryGeo } from '../geo';
import { VISIBILITY } from '../components/Visibility';
import { IconClose, IconList, IconLocate, IconMinus, IconPlus, IconSearch, IconTag } from '../icons';
import { getSocket } from '../socket';
import { openProfile, openSheet, statusOf, toast, useStore } from '../store';
import { initial, tint } from '../util';

// 지도 그림은 열쇠 없이 쓸 수 있는 OpenStreetMap 기본 지도. 정식 출시 때는 유료 지도 공급자로 바꾼다(.env 의 VITE_TILE_URL).
const TILE_URL = import.meta.env.VITE_TILE_URL ?? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_CREDIT =
  import.meta.env.VITE_TILE_CREDIT ?? '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 기여자';
/** 위치를 아직 모를 때 보여 주는 곳: 서울시청 */
const FALLBACK: L.LatLngTuple = [37.5665, 126.978];
/** 서버가 1초마다 위치를 보내므로 그 사이를 이만큼에 걸쳐 미끄러지듯 잇는다 */
const GLIDE_MS = 1050;

interface Place {
  name: string;
  detail: string;
  lat: number;
  lng: number;
  box: [number, number, number, number] | null;
}

interface Pin {
  marker: L.Marker;
  user: PublicUser;
  on: boolean;
  from: [number, number];
  to: [number, number];
  t0: number;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function pinIcon(u: PublicUser, on: boolean): L.DivIcon {
  const face = u.avatar ? `<img src="${esc(u.avatar)}" alt="" draggable="false">` : esc(initial(u.nickname));
  // 지금 상태를 적어 두었으면 소개 대신 보여 준다
  const line = statusOf(u) || u.bio;
  const bio = line ? `<i>${esc(line)}</i>` : '';
  return L.divIcon({
    className: 'pin-wrap',
    iconSize: [46, 46],
    iconAnchor: [23, 23],
    html: `<div class="pin${on ? '' : ' off'}" style="--h:${tint(u.id)}"><div class="pin-face">${face}</div><div class="pin-card"><b>${esc(u.nickname)}</b>${bio}</div></div>`,
  });
}

function clusterIcon(count: number): L.DivIcon {
  const size = count < 10 ? 46 : count < 100 ? 56 : 68;
  return L.divIcon({
    className: 'pin-wrap',
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    html: `<div class="cluster" style="width:${size}px;height:${size}px">${count > 999 ? '999+' : count}<small>명</small></div>`,
  });
}

export default function MapScreen({ active }: { active: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const zoomTarget = useRef<number | null>(null);
  const zoomBy = useRef<(delta: number) => void>(() => undefined);
  const [mode, setMode] = useState<'users' | 'clusters'>('users');
  const [nearby, setNearby] = useState(0);
  const [zoom, setZoom] = useState(16);
  const myPos = useStore((s) => s.myPos);
  const geoError = useStore((s) => s.geoError);
  const visibility = useStore((s) => s.me?.visibility ?? 'all');
  const tagFilter = useStore((s) => s.tagFilter);
  const connected = useStore((s) => s.connected);

  // ── 지도와 실시간 표시

  useEffect(() => {
    const start = useStore.getState().myPos;
    const map = L.map(el.current!, {
      center: start ? [start.lat, start.lng] : FALLBACK,
      zoom: 16,
      minZoom: 3,
      maxZoom: 19,
      zoomControl: false,
      worldCopyJump: true,
      zoomSnap: 0.5,
      maxBounds: [
        [-85, -360],
        [85, 360],
      ],
    });
    mapRef.current = map;
    map.attributionControl.setPrefix(false);
    map.attributionControl.setPosition('bottomleft');
    // 지도 그림을 어디서 받을지는 서버 설정(MAP_TILE_URL)이 정한다
    const tiles = useStore.getState().mapTiles;
    L.tileLayer(tiles?.url ?? TILE_URL, {
      attribution: tiles?.attribution ?? TILE_CREDIT,
      maxZoom: 19,
      maxNativeZoom: tiles?.maxZoom ?? 19,
      updateWhenIdle: false,
      keepBuffer: 3,
    }).addTo(map);

    const pins = new Map<string, Pin>();
    const moving = new Set<Pin>();
    let clusters: L.Marker[] = [];
    let raf = 0;

    const step = (now: number) => {
      raf = 0;
      for (const pin of moving) {
        const t = Math.min(1, (now - pin.t0) / GLIDE_MS);
        pin.marker.setLatLng([pin.from[0] + (pin.to[0] - pin.from[0]) * t, pin.from[1] + (pin.to[1] - pin.from[1]) * t]);
        if (t >= 1) moving.delete(pin);
      }
      if (moving.size) raf = requestAnimationFrame(step);
    };

    const clearPins = () => {
      for (const pin of pins.values()) pin.marker.remove();
      pins.clear();
      moving.clear();
    };
    const clearClusters = () => {
      for (const m of clusters) m.remove();
      clusters = [];
    };

    const moveTo = (pin: Pin, lat: number, lng: number) => {
      if (lat === pin.to[0] && lng === pin.to[1]) return;
      const cur = pin.marker.getLatLng();
      pin.from = [cur.lat, cur.lng];
      pin.to = [lat, lng];
      pin.t0 = performance.now();
      // 화면이 가려져 있으면 움직임을 그리지 않고 바로 옮긴다
      if (document.visibilityState === 'visible') {
        moving.add(pin);
        if (!raf) raf = requestAnimationFrame(step);
      } else pin.marker.setLatLng(pin.to);
    };

    const onDelta = (d: MapDelta) => {
      if (d.reset) {
        clearPins();
        clearClusters();
        setMode('users');
      }
      for (const id of d.rm) {
        const pin = pins.get(id);
        if (!pin) continue;
        pin.marker.remove();
        moving.delete(pin);
        pins.delete(id);
      }
      for (const u of d.up) {
        let pin = pins.get(u.id);
        if (!pin) {
          if (!u.p) continue;
          const user = u.p;
          const marker = L.marker([u.lat, u.lng], { icon: pinIcon(user, u.on), keyboard: false, riseOnHover: true }).addTo(map);
          pin = { marker, user, on: u.on, from: [u.lat, u.lng], to: [u.lat, u.lng], t0: 0 };
          const created = pin;
          marker.on('click', () => openProfile(created.user));
          pins.set(u.id, pin);
          continue;
        }
        if (u.p || u.on !== pin.on) {
          if (u.p) pin.user = u.p;
          pin.on = u.on;
          pin.marker.setIcon(pinIcon(pin.user, pin.on));
        }
        moveTo(pin, u.lat, u.lng);
      }
      const mv = d.mv;
      if (mv) {
        for (let i = 0; i + 2 < mv.length; i += 3) {
          const pin = pins.get(mv[i] as string);
          if (pin) moveTo(pin, mv[i + 1] as number, mv[i + 2] as number);
        }
      }
      setNearby(pins.size);
    };

    const onClusters = ({ clusters: list }: { clusters: Cluster[] }) => {
      clearPins();
      clearClusters();
      setMode('clusters');
      setNearby(list.reduce((n, c) => n + c[2], 0));
      clusters = list.map(([lat, lng, count]) =>
        L.marker([lat, lng], { icon: clusterIcon(count), keyboard: false })
          .on('click', () => ((zoomTarget.current = null), map.flyTo([lat, lng], Math.max(USERS_MIN_ZOOM + 1, map.getZoom() + 3), { duration: 0.6 })))
          .addTo(map),
      );
    };

    let reportTimer = 0;
    const report = () => {
      clearTimeout(reportTimer);
      reportTimer = window.setTimeout(() => {
        const b = map.getBounds().pad(0.15);
        getSocket()?.emit('map:view', {
          s: b.getSouth(),
          w: b.getWest(),
          n: b.getNorth(),
          e: b.getEast(),
          zoom: Math.floor(map.getZoom()),
          tags: useStore.getState().tagFilter,
        });
      }, 120);
    };
    const onZoom = () => {
      const z = map.getZoom();
      el.current?.classList.toggle('show-profiles', z >= PROFILE_MIN_ZOOM);
      setZoom(z);
    };

    // 확대·축소 단추를 빠르게 여러 번 눌러도 누른 만큼 움직이게 한다
    // (Leaflet 은 움직이는 도중의 요청을 버리므로 목표 단계를 따로 기억한다)
    zoomTarget.current = map.getZoom();
    const chase = () => {
      if (zoomTarget.current !== null && zoomTarget.current !== map.getZoom()) map.setZoom(zoomTarget.current);
    };
    zoomBy.current = (delta: number) => {
      const base = zoomTarget.current ?? map.getZoom();
      zoomTarget.current = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), Math.round(base) + delta));
      map.setZoom(zoomTarget.current);
    };
    map.on('zoomend', chase);
    // 손가락으로 직접 확대·축소하면 그 단계를 새 기준으로 삼는다
    el.current!.addEventListener('touchstart', () => (zoomTarget.current = null), { passive: true });
    el.current!.addEventListener('wheel', () => (zoomTarget.current = null), { passive: true });

    map.on('moveend zoomend', report);
    map.on('zoomend', onZoom);
    onZoom();
    report();
    // 관심사 거르기를 바꾸면 보던 자리를 다시 받는다
    const unfilter = useStore.subscribe((s, was) => s.tagFilter !== was.tagFilter && report());

    // 소켓은 로그인 직후 만들어지므로 이 화면이 뜰 때는 이미 있다
    const socket = getSocket();
    socket?.on('map:delta', onDelta);
    socket?.on('map:clusters', onClusters);
    socket?.on('init', report);

    return () => {
      unfilter();
      socket?.off('map:delta', onDelta);
      socket?.off('map:clusters', onClusters);
      socket?.off('init', report);
      cancelAnimationFrame(raf);
      clearTimeout(reportTimer);
      map.remove();
      mapRef.current = null;
      selfRef.current = null;
      centered.current = false;
    };
  }, []);

  // ── 내 위치

  const selfRef = useRef<{ dot: L.Marker; halo: L.Circle } | null>(null);
  const centered = useRef(false);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!myPos) {
      // 위치 권한이 꺼졌다. 예전 자리를 지금 위치인 것처럼 남겨 두지 않는다
      selfRef.current?.dot.remove();
      selfRef.current?.halo.remove();
      selfRef.current = null;
      return;
    }
    const at: L.LatLngTuple = [myPos.lat, myPos.lng];
    if (!selfRef.current) {
      const dot = L.marker(at, {
        icon: L.divIcon({ className: 'pin-wrap', iconSize: [24, 24], iconAnchor: [12, 12], html: '<div class="me-dot"></div>' }),
        interactive: false,
        zIndexOffset: 2000,
      }).addTo(map);
      const halo = L.circle(at, { radius: 0, stroke: false, fillColor: '#6b4de6', fillOpacity: 0.1, interactive: false }).addTo(map);
      selfRef.current = { dot, halo };
    }
    selfRef.current.dot.setLatLng(at);
    selfRef.current.halo.setLatLng(at).setRadius(myPos.acc < 400 ? myPos.acc : 0);
    if (!centered.current) {
      centered.current = true;
      map.setView(at, Math.max(map.getZoom(), 16), { animate: false });
    }
  }, [myPos]);

  useEffect(() => {
    if (active) mapRef.current?.invalidateSize();
  }, [active]);

  const goToMe = () => {
    if (!myPos) {
      if (geoError === 'denied') toast('브라우저 설정에서 위치 권한을 허용해 주세요', 'error');
      else {
        retryGeo();
        toast('내 위치를 찾는 중이에요');
      }
      return;
    }
    zoomTarget.current = null;
    mapRef.current?.flyTo([myPos.lat, myPos.lng], Math.max(mapRef.current.getZoom(), 16), { duration: 0.6 });
  };

  // ── 지역 검색

  const [query, setQuery] = useState('');
  const [places, setPlaces] = useState<Place[] | null>(null);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setPlaces(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`, { signal: ctrl.signal });
        const body = await res.json();
        setPlaces(body.places ?? []);
      } catch (e) {
        if ((e as Error).name !== 'AbortError') setPlaces([]);
      } finally {
        if (!ctrl.signal.aborted) setSearching(false);
      }
    }, 450);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query]);

  const goToPlace = (p: Place) => {
    const map = mapRef.current;
    if (!map) return;
    zoomTarget.current = null;
    if (p.box) map.fitBounds([[p.box[0], p.box[1]], [p.box[2], p.box[3]]], { maxZoom: 16, animate: false });
    else map.setView([p.lat, p.lng], 15, { animate: false });
    setQuery('');
    setPlaces(null);
    inputRef.current?.blur();
  };

  const shown = VISIBILITY.find((v) => v.id === visibility)!;
  const nobody = tagFilter.length ? '고른 관심사를 가진 사람이 이곳에 없어요' : null;
  const hint = !connected
    ? '다시 연결하는 중이에요'
    : mode === 'clusters'
      ? nearby
        ? '확대하면 대화할 수 있는 사람들이 보여요'
        : (nobody ?? '이 지역에는 지금 접속한 사람이 없어요')
      : nearby === 0
        ? (nobody ?? '이 근처에는 지금 접속한 사람이 없어요')
        : zoom >= PROFILE_MIN_ZOOM
          ? `근처에 ${nearby}명 · 눌러서 말을 걸어 보세요`
          : `${nearby}명 · 더 확대하면 프로필이 보여요`;

  return (
    <div className="map-screen">
      <div ref={el} className="map" />

      <div className="map-top">
        <form
          className="search"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            if (places?.[0]) goToPlace(places[0]);
          }}
        >
          <IconSearch size={20} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="동네, 역, 장소 검색"
            aria-label="지역 검색"
            enterKeyHint="search"
            autoComplete="off"
          />
          {query && (
            <button type="button" className="search-clear" aria-label="검색어 지우기" onClick={() => setQuery('')}>
              <IconClose size={18} />
            </button>
          )}
        </form>
        {query.trim().length >= 2 && (
          <ul className="search-results">
            {searching && !places && <li className="muted">찾는 중이에요</li>}
            {places?.length === 0 && <li className="muted">찾는 곳이 없어요. 다른 이름으로 검색해 보세요</li>}
            {places?.map((p, i) => (
              <li key={i}>
                <button onClick={() => goToPlace(p)}>
                  <b>{p.name}</b>
                  {p.detail && <span>{p.detail}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="map-chips">
          <button className={visibility === 'all' ? '' : 'on'} onClick={() => openSheet('visibility')}>
            <shown.Icon size={17} /> {shown.short}
          </button>
          <button onClick={() => openSheet('people')}>
            <IconList size={17} /> 내 주변
          </button>
          <button className={tagFilter.length ? 'on' : ''} onClick={() => openSheet('tags')}>
            <IconTag size={17} /> {tagFilter.length === 1 ? tagFilter[0] : tagFilter.length ? `관심사 ${tagFilter.length}` : '관심사'}
          </button>
        </div>
        {geoError && (
          <div className="map-banner">
            <span>
              {geoError === 'denied'
                ? '위치 권한이 꺼져 있어요. 켜면 지도에 내가 표시돼요'
                : '내 위치를 찾지 못했어요'}
            </span>
            <button onClick={retryGeo}>다시 시도</button>
          </div>
        )}
      </div>

      <div className="map-controls">
        <button aria-label="확대" onClick={() => zoomBy.current(1)}>
          <IconPlus size={22} />
        </button>
        <button aria-label="축소" onClick={() => zoomBy.current(-1)}>
          <IconMinus size={22} />
        </button>
        <button className="locate" aria-label="내 위치로" onClick={goToMe}>
          <IconLocate size={22} />
        </button>
      </div>

      <div className="map-hint">{hint}</div>
    </div>
  );
}
