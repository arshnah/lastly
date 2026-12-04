import axios from 'axios';

const API = 'https://api.listenbrainz.org/1';
const TIMEOUT = 8000;

export class ListenBrainzError extends Error {}

// The public ?period= values are kept as they've always been so existing
// embeds keep working; each maps to the nearest ListenBrainz stats range.
const RANGES = {
  overall: 'all_time',
  '7day': 'week',
  '1month': 'month',
  '3month': 'quarter',
  '6month': 'half_yearly',
  '12month': 'year',
} as const;
export type Period = keyof typeof RANGES;

export function parsePeriod(p: unknown): Period {
  const v = Array.isArray(p) ? p[0] : p;
  return typeof v === 'string' && v in RANGES ? (v as Period) : 'overall';
}

export function parseUsername(u: unknown): string | null {
  const name = Array.isArray(u) ? u[0] : u;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

// Accepts a comma-separated value or repeated params, e.g. ?username=a,b or
// ?username=a&username=b. De-duped, order preserved. Used to merge accounts.
export function parseUsernames(u: unknown): string[] {
  const raw = Array.isArray(u) ? u.join(',') : typeof u === 'string' ? u : '';
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      out.push(name);
    }
  }
  return out;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Transient extends Error {
  waitMs: number;
  constructor(waitMs = 300) {
    super('transient');
    this.waitMs = waitMs;
  }
}

async function getOnce(url: string, params: Record<string, string | number>) {
  const r = await axios.get(url, { params, timeout: TIMEOUT, validateStatus: () => true });
  // 204: stats exist as an endpoint but haven't been calculated for this user/range yet
  if (r.status === 204) return null;
  if (r.status >= 200 && r.status < 300) return r.data;
  if (r.status === 429) {
    // 30 requests per 10s per IP; wait out the window if it's short
    const resetIn = Number(r.headers['x-ratelimit-reset-in']);
    throw new Transient(Number.isFinite(resetIn) ? Math.min(resetIn + 0.2, 4) * 1000 : 1000);
  }
  if (r.status >= 500) throw new Transient();
  throw new ListenBrainzError(r.data?.error || `ListenBrainz returned ${r.status}`);
}

async function get(path: string, params: Record<string, string | number> = {}) {
  const url = `${API}${path}`;
  try {
    return await getOnce(url, params);
  } catch (err) {
    // one retry after a short backoff, so a transient hiccup doesn't surface
    // as zeroed-out stats
    if (err instanceof ListenBrainzError) throw err;
    await sleep(err instanceof Transient ? err.waitMs : 300);
    try {
      return await getOnce(url, params);
    } catch (retryErr) {
      if (retryErr instanceof ListenBrainzError) throw retryErr;
      throw new ListenBrainzError('Could not reach ListenBrainz');
    }
  }
}

const enc = encodeURIComponent;
const norm = (s?: string | null) => (s || '').trim().toLowerCase();

export interface Listen {
  name: string;
  // the full credit as submitted, e.g. "Don Toliver, Rema"
  artist: string;
  // the first credited artist, used for play counts
  primaryArtist: string;
  album: string;
  nowPlaying: boolean;
  // unix seconds; null while it's still playing
  listenedAt: number | null;
  durationMs?: number;
  recordingMbid?: string;
  artistMbid?: string;
  caaReleaseMbid?: string;
  caaId?: number;
  originUrl?: string;
}

function toListen(raw: any, nowPlaying: boolean): Listen | null {
  const m = raw?.track_metadata;
  if (!m?.track_name) return null;
  const info = m.additional_info || {};
  const map = m.mbid_mapping || {};
  const credit = Array.isArray(map.artists) ? map.artists[0] : undefined;
  const artistNames: string[] = Array.isArray(info.artist_names) ? info.artist_names : [];
  const durationMs = Number(info.duration_ms) || (Number(info.duration) ? Number(info.duration) * 1000 : undefined);

  return {
    name: m.track_name,
    artist: m.artist_name || '',
    primaryArtist: credit?.artist_credit_name || artistNames[0] || m.artist_name || '',
    album: m.release_name || '',
    nowPlaying,
    listenedAt: nowPlaying ? null : Number(raw.listened_at) || null,
    durationMs,
    recordingMbid: map.recording_mbid || info.recording_mbid || undefined,
    artistMbid: credit?.artist_mbid || map.artist_mbids?.[0] || info.artist_mbids?.[0] || undefined,
    caaReleaseMbid: map.caa_release_mbid || info.release_mbid || undefined,
    caaId: Number(map.caa_id) || undefined,
    originUrl: typeof info.origin_url === 'string' && /^https?:\/\//.test(info.origin_url) ? info.origin_url : undefined,
  };
}

export async function getPlayingNow(user: string): Promise<Listen | null> {
  const d = await get(`/user/${enc(user)}/playing-now`);
  return toListen(d?.payload?.listens?.[0], true);
}

export async function getListens(user: string, count: number): Promise<Listen[]> {
  const d = await get(`/user/${enc(user)}/listens`, { count });
  const raw: any[] = d?.payload?.listens ?? [];
  return raw.map((l) => toListen(l, false)).filter((l): l is Listen => Boolean(l));
}

// What's playing right now (if anything) followed by the latest listens.
export async function getRecent(user: string, limit = 5): Promise<Listen[]> {
  const [now, listens] = await Promise.all([getPlayingNow(user).catch(() => null), getListens(user, limit)]);
  return (now ? [now, ...listens] : listens).slice(0, limit);
}

export async function getListenCount(user: string): Promise<number> {
  const d = await get(`/user/${enc(user)}/listen-count`);
  return Number(d?.payload?.count) || 0;
}

type StatKind = 'artists' | 'recordings' | 'releases';

async function stats(user: string, kind: StatKind, range: string, count: number, offset = 0) {
  const d = await get(`/stats/user/${enc(user)}/${kind}`, { range, count, offset });
  return d?.payload ?? null;
}

export interface TopItem {
  name: string;
  artist?: string;
}

// Listens matched to MusicBrainz and ones that aren't come back as separate
// rows with the same name, so the same artist can sit in the top 5 twice.
// Ask for extra rows, fold same-named ones together, re-rank.
async function top(user: string, kind: StatKind, period: Period, limit: number, pick: (r: any) => TopItem) {
  const p = await stats(user, kind, RANGES[period], limit * 4);
  const merged = new Map<string, TopItem & { plays: number }>();
  for (const row of p?.[kind] ?? []) {
    const item = pick(row);
    if (!item.name) continue;
    const key = `${norm(item.name)}|${norm(item.artist)}`;
    const seen = merged.get(key);
    if (seen) seen.plays += Number(row.listen_count) || 0;
    else merged.set(key, { ...item, plays: Number(row.listen_count) || 0 });
  }
  return Array.from(merged.values())
    .sort((a, b) => b.plays - a.plays)
    .slice(0, limit)
    .map(({ name, artist }) => ({ name, artist }));
}

export function getTopArtists(user: string, period: Period, limit = 5): Promise<TopItem[]> {
  return top(user, 'artists', period, limit, (a) => ({ name: a.artist_name }));
}

export function getTopTracks(user: string, period: Period, limit = 5): Promise<TopItem[]> {
  return top(user, 'recordings', period, limit, (r) => ({ name: r.track_name, artist: r.artist_name }));
}

export function getTopAlbums(user: string, period: Period, limit = 5): Promise<TopItem[]> {
  return top(user, 'releases', period, limit, (r) => ({ name: r.release_name, artist: r.artist_name }));
}

export async function getArtistCount(user: string): Promise<number> {
  const p = await stats(user, 'artists', 'all_time', 1);
  return Number(p?.total_artist_count) || 0;
}

// ListenBrainz has no "how often has this user played X" lookup, so play
// counts come from the user's all-time artist/recording stats. Those are
// recomputed at most daily, so pages are kept per warm instance for a while.
const STATS_TTL = 6 * 60 * 60 * 1000;
const PAGE = 1000;
const MAX_PAGES = 5;
const statsCache = new Map<string, { at: number; value: Promise<any> }>();

function allTime(user: string, kind: StatKind, offset = 0): Promise<any> {
  const key = `${norm(user)}|${kind}|${offset}`;
  const hit = statsCache.get(key);
  if (hit && Date.now() - hit.at < STATS_TTL) return hit.value;
  if (statsCache.size > 200) statsCache.clear();
  const value = stats(user, kind, 'all_time', PAGE, offset);
  value.catch(() => statsCache.delete(key));
  statsCache.set(key, { at: Date.now(), value });
  return value;
}

// Some listens of a song get matched to MusicBrainz and some don't, and the
// stats list those separately, so both the MBID and the plain names count.
function matchers(l: Listen) {
  const names = new Set([norm(l.primaryArtist), norm(l.artist)].filter(Boolean));
  const title = norm(l.name);
  const isArtist = (mbid?: string | null, name?: string) =>
    Boolean(l.artistMbid && mbid === l.artistMbid) || names.has(norm(name));
  const isTrack = (mbid?: string | null, track?: string, artist?: string) =>
    Boolean(l.recordingMbid && mbid === l.recordingMbid) || (norm(track) === title && names.has(norm(artist)));
  return { isArtist, isTrack };
}

const sum = (rows: any[]) => rows.reduce((n, r) => n + (Number(r.listen_count) || 0), 0);

function trackPlays(entries: any[], l: Listen): number {
  const { isTrack } = matchers(l);
  return sum(entries.filter((r) => isTrack(r.recording_mbid, r.track_name, r.artist_name)));
}

// `recent` are listens already fetched for the card. Any newer than the stats
// window are added on top, so a song played since the last recalculation
// doesn't sit at 0.
export async function getPlays(user: string, l: Listen, recent: Listen[] = []): Promise<{ artist: number; track: number }> {
  const [artists, first] = await Promise.all([
    allTime(user, 'artists').catch(() => null),
    allTime(user, 'recordings').catch(() => null),
  ]);

  // recordings are sorted by play count, so a track missing from the first
  // page has only a handful of plays; fetch the rest only then
  let recordings: any[] = first?.recordings ?? [];
  const total = Number(first?.total_recording_count) || 0;
  if (!trackPlays(recordings, l) && total > PAGE) {
    const pages = Math.min(MAX_PAGES, Math.ceil(total / PAGE));
    const rest = await Promise.all(
      Array.from({ length: pages - 1 }, (_, i) => allTime(user, 'recordings', (i + 1) * PAGE).catch(() => null)),
    );
    recordings = recordings.concat(...rest.map((p) => p?.recordings ?? []));
  }

  const { isArtist, isTrack } = matchers(l);
  const after = (to: unknown) => recent.filter((r) => r.listenedAt && r.listenedAt > (Number(to) || 0));
  const newArtist = after(artists?.to_ts).filter((r) => isArtist(r.artistMbid, r.primaryArtist) || isArtist(null, r.artist));
  const newTrack = after(first?.to_ts).filter((r) => isTrack(r.recordingMbid, r.name, r.artist) || isTrack(null, r.name, r.primaryArtist));

  return {
    artist: sum((artists?.artists ?? []).filter((a: any) => isArtist(a.artist_mbid, a.artist_name))) + newArtist.length,
    track: trackPlays(recordings, l) + newTrack.length,
  };
}

// ---------- images ----------

function sniffImageType(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) return 'image/webp';
  return 'image/jpeg';
}

// The same cover gets asked for on every refresh while a song plays, so keep
// the last few in memory instead of re-downloading them.
const imageCache = new Map<string, Promise<Buffer | null>>();

function fetchImage(url: string): Promise<Buffer | null> {
  const hit = imageCache.get(url);
  if (hit) return hit;
  if (imageCache.size >= 24) imageCache.delete(imageCache.keys().next().value as string);
  const value = axios
    .get(url, { responseType: 'arraybuffer', timeout: TIMEOUT })
    .then(({ data, headers }) => {
      const type = String(headers['content-type'] || '');
      const buf = Buffer.from(data);
      return type.startsWith('image/') && buf.length ? buf : null;
    })
    .catch(() => null);
  value.then((buf) => buf || imageCache.delete(url));
  imageCache.set(url, value);
  return value;
}

export async function inlineImage(url?: string): Promise<string | null> {
  if (!url) return null;
  const buf = await fetchImage(url);
  return buf ? `data:${sniffImageType(buf)};base64,${buf.toString('base64')}` : null;
}

export async function dominantColor(url?: string): Promise<string | null> {
  if (!url) return null;
  try {
    const buf = await fetchImage(url);
    if (!buf) return null;
    const sharp = (await import('sharp')).default;
    const { data: pixel } = await sharp(buf).resize(1, 1).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const [r, g, b] = pixel;
    return [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

// Cover Art Archive, from the release ListenBrainz matched the listen to.
// With a caa_id the image's archive.org path is known, which skips a redirect.
export function caaUrl(l: Listen, size: 250 | 500 = 500): string | undefined {
  const mbid = l.caaReleaseMbid;
  if (!mbid) return undefined;
  return l.caaId
    ? `https://archive.org/download/mbid-${mbid}/mbid-${mbid}-${l.caaId}_thumb${size}.jpg`
    : `https://coverartarchive.org/release/${mbid}/front-${size}`;
}

async function spotifyArt(originUrl?: string): Promise<string | undefined> {
  if (!originUrl || !/^https:\/\/open\.spotify\.com\//.test(originUrl)) return undefined;
  try {
    const { data } = await axios.get('https://open.spotify.com/oembed', { params: { url: originUrl }, timeout: 6000 });
    return typeof data?.thumbnail_url === 'string' ? data.thumbnail_url : undefined;
  } catch {
    return undefined;
  }
}

async function itunesArt(artist: string, album?: string, track?: string): Promise<string | undefined> {
  const term = `${artist} ${album || track || ''}`.trim();
  if (!term) return undefined;
  try {
    const { data } = await axios.get('https://itunes.apple.com/search', {
      params: { term, entity: 'song', limit: 1 },
      timeout: 6000,
    });
    const art: string | undefined = data?.results?.[0]?.artworkUrl100;
    return art ? art.replace('100x100bb', '600x600bb') : undefined;
  } catch {
    return undefined;
  }
}

// Brand-new releases often aren't matched to MusicBrainz yet, so when there's
// no Cover Art Archive image this falls back to the Spotify cover for Spotify
// listens, then an iTunes search.
export async function coverArt(l: Listen, size: 250 | 500 = 500): Promise<{ url?: string; data: string | null }> {
  const caa = caaUrl(l, size);
  const caaData = await inlineImage(caa);
  if (caaData) return { url: caa, data: caaData };

  const fallback = (await spotifyArt(l.originUrl)) || (await itunesArt(l.primaryArtist || l.artist, l.album, l.name));
  return { url: fallback, data: await inlineImage(fallback) };
}

// URL only, no download: for the JSON endpoint, where the client loads it.
export async function coverArtUrl(l: Listen): Promise<string | null> {
  return caaUrl(l) || (await spotifyArt(l.originUrl)) || (await itunesArt(l.primaryArtist || l.artist, l.album, l.name)) || null;
}
