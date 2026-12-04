import type { NextApiRequest, NextApiResponse } from 'next';
import { getTheme, escapeXML, truncate, card, sendSvg, sendError } from '@/lib/svg';
import { parseSource, parseUsername, parsePeriod, getTopArtists, SourceError } from '@/lib/listenbrainz';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const theme = getTheme(req.query.theme, req.query.bg, req.query.radius);
  const src = parseSource(req.query.source);
  try {
    const user = parseUsername(req.query.username);
    if (!user) return sendError(res, 'username query param is required', theme);
    const period = parsePeriod(req.query.period);

    const items = await getTopArtists(src, user, period);

    const rows = items
      .map((item, i) => {
        const label = truncate(item.name, 48);
        return `
      <text x="20" y="${100 + i * 18}" class="index">${i + 1}.</text>
      <text x="50" y="${100 + i * 18}" class="item">${escapeXML(label)}</text>`;
      })
      .join('');

    const body = `
      <text x="20" y="40" class="title">Top Artists for ${escapeXML(user)}</text>
      <text x="20" y="80" class="section-title">Top 5 Artists</text>${rows}`;

    sendSvg(res, card(500, 200, theme, body));
  } catch (err) {
    sendError(res, err instanceof SourceError ? err.message : `Error fetching data from ${src.label}`, theme);
  }
}
