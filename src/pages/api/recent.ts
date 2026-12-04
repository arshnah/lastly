import type { NextApiRequest, NextApiResponse } from 'next';
import { getTheme, escapeXML, truncate, card, sendSvg, sendError } from '@/lib/svg';
import { parseSource, parseUsername, getRecent, SourceError } from '@/lib/listenbrainz';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const theme = getTheme(req.query.theme, req.query.bg, req.query.radius);
  const src = parseSource(req.query.source);
  try {
    const user = parseUsername(req.query.username);
    if (!user) return sendError(res, 'username query param is required', theme);

    const recent = await getRecent(src, user);

    const rows = recent
      .map((t, i) => {
        const artist = t.artist || 'Unknown Artist';
        const live = t.nowPlaying ? '  ♫' : '';
        const label = truncate(`${t.name || 'Unknown Track'} - ${artist}`, 50);
        return `
      <text x="20" y="${100 + i * 18}" class="index">${i + 1}.</text>
      <text x="50" y="${100 + i * 18}" class="item">${escapeXML(label)}${live}</text>`;
      })
      .join('');

    const body = `
      <text x="20" y="40" class="title">Recent Tracks for ${escapeXML(user)}</text>
      <text x="20" y="80" class="section-title">Recent 5 Tracks</text>${rows}`;

    sendSvg(res, card(500, 200, theme, body), 300);
  } catch (err) {
    sendError(res, err instanceof SourceError ? err.message : `Error fetching data from ${src.label}`, theme);
  }
}
