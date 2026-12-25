// 지역 검색. OpenStreetMap Nominatim 을 서버가 대신 불러 준다 —
// 같은 검색어는 기억해 두고, 바깥 서비스에는 1초에 한 번만 묻는다(이용 규칙).
export interface Place {
  name: string;
  detail: string;
  lat: number;
  lng: number;
  box: [number, number, number, number] | null; // s, w, n, e
}

const cache = new Map<string, Place[]>();
const CACHE_MAX = 500;
let chain: Promise<unknown> = Promise.resolve();
let lastCall = 0;
/** 차례를 기다리는 검색. 한 사람이 쏟아 내면 모두의 검색이 끝없이 밀리므로 줄을 짧게 둔다 */
let waiting = 0;
const MAX_WAITING = 5;
export class SearchBusy extends Error {}

async function fetchPlaces(query: string): Promise<Place[]> {
  const wait = lastCall + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();

  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '6');
  url.searchParams.set('accept-language', 'ko');
  url.searchParams.set('q', query);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'location-chat-dev/0.1' },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`geocode ${res.status}`);
  const rows = (await res.json()) as {
    name?: string;
    display_name: string;
    lat: string;
    lon: string;
    boundingbox?: [string, string, string, string];
  }[];
  return rows.map((r) => {
    const parts = r.display_name.split(', ');
    const name = r.name || parts[0];
    const b = r.boundingbox?.map(Number);
    return {
      name,
      detail: parts.slice(1, 4).join(', '),
      lat: Number(r.lat),
      lng: Number(r.lon),
      box: b && b.length === 4 ? [b[0], b[2], b[1], b[3]] : null,
    };
  });
}

export function searchPlaces(raw: string): Promise<Place[]> {
  const query = raw.trim().toLowerCase().slice(0, 80);
  if (query.length < 2) return Promise.resolve([]);
  const hit = cache.get(query);
  if (hit) return Promise.resolve(hit);

  if (waiting >= MAX_WAITING) return Promise.reject(new SearchBusy());
  waiting++;
  const job = chain.then(async () => {
    const again = cache.get(query);
    if (again) return again;
    const places = await fetchPlaces(query);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(query, places);
    return places;
  });
  chain = job.catch(() => undefined).finally(() => void waiting--);
  return job;
}
