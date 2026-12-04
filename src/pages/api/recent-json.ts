import type { NextApiRequest, NextApiResponse } from 'next';
import { parseSource, parseUsername, getRecent, coverArtUrl, SourceError } from '@/lib/listenbrainz';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "04 Dec 2026, 09:41" in UTC, the same shape this endpoint has always returned
function formatDate(unix: number): string {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// JSON sibling to now-playing.ts's SVG output, for consumers that want to
// render their own UI (e.g. a native React "last played" card) instead of
// embedding an image.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const src = parseSource(req.query.source);
  try {
    const user = parseUsername(req.query.username);
    if (!user) return res.status(400).json({ ok: false, error: 'username query param is required' });

    const [track] = await getRecent(src, user, 1);
    if (!track) return res.status(200).json({ ok: false });

    const url =
      track.originUrl ||
      (src.key === 'sonosphere'
        ? `https://sonosphere.fm/music/${encodeURIComponent(track.artist)}/_/${encodeURIComponent(track.name)}`
        : track.recordingMbid
          ? `https://musicbrainz.org/recording/${track.recordingMbid}`
          : `https://listenbrainz.org/user/${encodeURIComponent(user)}/`);

    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
    return res.status(200).json({
      ok: true,
      song: track.name,
      artist: track.artist || 'Unknown Artist',
      album: track.album,
      coverArt: await coverArtUrl(track),
      nowPlaying: track.nowPlaying,
      url,
      date: track.listenedAt ? formatDate(track.listenedAt) : track.nowPlaying ? 'Now playing' : '',
    });
  } catch (err) {
    return res.status(200).json({ ok: false, error: err instanceof SourceError ? err.message : `Error fetching data from ${src.label}` });
  }
}
