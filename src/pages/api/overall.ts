import type { NextApiRequest, NextApiResponse } from 'next';
import { getTheme, escapeXML, truncate, formatNumber, card, sendSvg, sendError } from '@/lib/svg';
import {
  parseSource,
  parseUsername,
  parsePeriod,
  getListenCount,
  getArtistCount,
  getTopArtists,
  getTopTracks,
  getTopAlbums,
  getRecent,
  SourceError,
} from '@/lib/listenbrainz';

function column(items: string[], x: number, labelX: number, top: number) {
  return items
    .map(
      (label, i) => `
    <text x="${x}" y="${top + i * 25}" class="index">${i + 1}.</text>
    <text x="${labelX}" y="${top + i * 25}" class="item">${escapeXML(label)}</text>`,
    )
    .join('');
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const theme = getTheme(req.query.theme, req.query.bg, req.query.radius);
  const src = parseSource(req.query.source);
  try {
    const user = parseUsername(req.query.username);
    if (!user) return sendError(res, 'username query param is required', theme);
    const period = parsePeriod(req.query.period);

    const [listens, artistCount, artists, tracks, albums, recent] = await Promise.all([
      getListenCount(src, user),
      getArtistCount(src, user),
      getTopArtists(src, user, period),
      getTopTracks(src, user, period),
      getTopAlbums(src, user, period),
      getRecent(src, user),
    ]);

    const body = `
      <text x="20" y="40" class="title">Music Stats for ${escapeXML(user)}</text>
      <text x="20" y="60" class="subtitle">Top Artists, Tracks, and Albums (${period})</text>
      <text x="20" y="120" class="stats">Total Listens: ${formatNumber(listens)}</text>
      <text x="20" y="140" class="stats">Total Artists: ${formatNumber(artistCount)}</text>
      <text x="20" y="180" class="section-title">Top 5 Artists</text>
      ${column(artists.map((a) => truncate(a.name, 30)), 20, 40, 210)}
      <text x="320" y="180" class="section-title">Top 5 Tracks</text>
      ${column(tracks.map((t) => truncate(`${t.name} - ${t.artist || 'Unknown'}`, 32)), 320, 340, 210)}
      <text x="20" y="370" class="section-title">Top 5 Albums</text>
      ${column(albums.map((a) => truncate(`${a.name} - ${a.artist || 'Unknown'}`, 30)), 20, 40, 400)}
      <text x="320" y="370" class="section-title">Recent 5 Tracks</text>
      ${column(recent.map((t) => truncate(`${t.name} - ${t.artist || 'Unknown'}`, 32)), 320, 340, 400)}`;

    sendSvg(res, card(660, 550, theme, body));
  } catch (err) {
    sendError(res, err instanceof SourceError ? err.message : `Error fetching data from ${src.label}`, theme);
  }
}
