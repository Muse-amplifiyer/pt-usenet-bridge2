// PT Usenet Bridge — Cloudflare Worker (single file, no dependencies, no build step)
// Purpose: AIOStreams' built-in Newznab addon rejects Porn Tube IDs (pt:/porndb:)
// because it only accepts imdb/kitsu/mal/tmdb/tvdb IDs, so it never text-searches
// for them. This addon accepts pt:/porndb: IDs, fetches the Porn Tube meta
// (whose `name` is the release filename), cleans it to searchable queries,
// searches Althub (Newznab t=search&q=...) and returns standard Stremio
// NZB streams ({ nzbUrl, servers, fileMustInclude }) that Stremio v5 /
// NuVio's on-device Usenet engine can play.
//
// YOUR SECRETS GO IN THE WORKER DASHBOARD (Settings > Variables), NEVER in
// this file and never sent to Muse:
//   ALTHUB_API_KEY  — your Althub API key (from AIOStreams > Newznab > Althub)
//   ALTHUB_URL      — optional, default https://api.althub.co.za/api
//   PORNTUBE_BASE   — your Porn Tube base URL: everything in your Porn Tube
//                     manifest URL BEFORE "/manifest.json"
//                     (starts https://ptube.ers.pw/eyJ...)
//   NNTP_SERVER     — optional, one server in Stremio form:
//                     nntps://user:pass@news.example.com:563/5
//                     Leave empty if NuVio itself already has your NNTP
//                     provider configured; the NZB URL still works then.
//   MAX_RESULTS     — optional, default 5
//
// Install in NuVio alongside (not instead of) Porn Tube + AIOStreams:
//   https://<your-worker-name>.<your-subdomain>.workers.dev/manifest.json

const DEFAULT_ALTHUB_URL = 'https://api.althub.co.za/api';
const VIDEO_EXT = '/\\.(mkv|mp4|avi|m2ts|ts|wmv|mov)$/i';

// Tokens stripped from the END of a release filename, repeatedly.
const TRAILING_JUNK = /^(xxx|prt|hevc|h\.?265|x265|x264|avc|h\.?264|1080p|720p|2160p|4k|web-?dl|webrip|blu-?ray|hdr|dolby|dts|aac|ac3|10bit|8bit|proper|repack)$/i;
const DATE_TRIPLE = /^\d{2}$/; // YY MM DD as three separate dot-tokens, e.g. 26.11.27

function cleanTitle(releaseName) {
  // "HouseHumpers.26.11.27.Lulu.Chu.And.Liora.Vane.Newlywed.Open.House.XXX.1080p.HEVC.x265.PRT"
  let tokens = String(releaseName || '')
    .replace(/_/g, '.')
    .split('.')
    .map(t => t.trim())
    .filter(Boolean);
  // Strip trailing codec / resolution / tag tokens.
  while (tokens.length && TRAILING_JUNK.test(tokens[tokens.length - 1])) tokens.pop();
  // Strip a YY.MM.DD date triple wherever it sits (usually token 1).
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (DATE_TRIPLE.test(tokens[i]) && /^\d{2}$/.test(tokens[i + 1]) && /^\d{2}$/.test(tokens[i + 2])) {
      tokens.splice(i, 3);
      break;
    }
  }
  // Also strip a single YYYY.MM.DD / YYYY-MM-DD style token if present.
  tokens = tokens.filter(t => !/^\d{4}[-.]\d{2}[-.]\d{2}$/.test(t));
  const studio = tokens[0] || '';
  const rest = tokens.slice(1).filter(t => !/^and$/i.test(t));
  const titleTail = rest.slice(-3); // last 3 words are usually the scene title
  const queries = [
    [studio, ...rest].join(' '),
    rest.join(' '),
    [studio, ...titleTail].join(' '),
    titleTail.join(' '),
  ];
  // Dedupe, drop empties / single-word queries (too broad for an indexer).
  const seen = new Set();
  return queries.map(q => q.replace(/\s+/g, ' ').trim())
    .filter(q => q && q.split(' ').length >= 2 && !seen.has(q) && seen.add(q));
}

function unescapeXml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'");
}

function parseNewznabXml(xml) {
  // Minimal RSS parsing — no XML library on Workers. Items carry the NZB
  // download URL in <enclosure url="..."> and size in newznab:attr.
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml))) {
    const body = m[1];
    const title = (body.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i) || [])[1];
    const enclosure = (body.match(/<enclosure[^>]*url="([^"]+)"/i) || [])[1];
    const sizeAttr = (body.match(/<newznab:attr[^>]*name="size"[^>]*value="(\d+)"/i) || [])[1];
    const sizeEl = (body.match(/<enclosure[^>]*length="(\d+)"/i) || [])[1];
    const pubDate = (body.match(/<pubDate>([^<]+)<\/pubDate>/i) || [])[1];
    if (title && enclosure) {
      items.push({
        title: unescapeXml(title).trim(),
        nzbUrl: unescapeXml(enclosure).trim(),
        size: Number(sizeAttr || sizeEl || 0),
        pubDate: pubDate || '',
      });
    }
  }
  return items;
}

function resolutionOf(title) {
  const m = String(title).match(/\b(2160p|1440p|1080p|720p|576p|480p|4K)\b/i);
  return m ? m[1].toUpperCase() : '';
}

function fmtSize(bytes) {
  if (!bytes) return '';
  const gb = bytes / 1e9;
  return gb >= 1 ? gb.toFixed(1) + ' GB' : Math.round(bytes / 1e6) + ' MB';
}

async function handleStream(env, videoId) {
  const id = decodeURIComponent(videoId);
  if (!/^pt:/i.test(id) && !/^porndb:/i.test(id)) return { streams: [] };
  if (!env.ALTHUB_API_KEY || !env.PORNTUBE_BASE) return { streams: [] };

  // 1. Porn Tube meta — its `name` IS the release filename.
  let releaseName = '';
  try {
    const metaRes = await fetch(
      `${String(env.PORNTUBE_BASE).replace(/\/$/, '')}/meta/movie/${encodeURIComponent(id)}.json`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } }
    );
    if (!metaRes.ok) return { streams: [] };
    const meta = await metaRes.json();
    releaseName = meta?.meta?.name || meta?.meta?.title || '';
  } catch { return { streams: [] }; }
  if (!releaseName) return { streams: [] };

  // 2. Clean filename -> query candidates, try in order, stop at first hits.
  const queries = cleanTitle(releaseName);
  const althubUrl = String(env.ALTHUB_URL || DEFAULT_ALTHUB_URL).replace(/\/$/, '');
  const maxResults = Number(env.MAX_RESULTS || 5);
  const servers = env.NNTP_SERVER ? [String(env.NNTP_SERVER).trim()] : undefined;
  const seen = new Set();
  let found = [];
  // Althub: the verified hard limit is the daily cap (Free: 100 API req/day).
  // A "~1 req / 10 min or risk an IP ban" frequency rule is UNVERIFIED —
  // reviews only say hitting the API too often can get an IP banned for a
  // while. The limits below are cautious insurance either way. So:
  // - at most 2 queries per click, first (most specific) first, stop at first hits
  // - cache Althub responses for 1h in the Worker cache so re-clicks cost 0 hits
  // - on 429, STOP immediately and return empty — retrying makes the ban worse.
  const cache = caches.default;
  for (const q of queries.slice(0, 2)) {
    try {
      const url = `${althubUrl}?t=search&q=${encodeURIComponent(q)}&apikey=${encodeURIComponent(env.ALTHUB_API_KEY)}&limit=50`;
      let res = await cache.match(url);
      if (!res) {
        res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } });
        if (res.status === 429) return { streams: [] };
        if (!res.ok) continue;
        const toCache = new Response(await res.clone().text(), { headers: { 'Content-Type': 'application/xml', 'Cache-Control': 'max-age=3600' } });
        try { await cache.put(url, toCache.clone()); } catch {}
        res = toCache;
      }
      const items = parseNewznabXml(await res.text())
        .filter(it => !seen.has(it.nzbUrl) && seen.add(it.nzbUrl));
      if (items.length) { found = items; break; }
    } catch { /* try next query */ }
  }

  const streams = found.slice(0, maxResults).map(it => {
    const res = resolutionOf(it.title);
    const stream = {
      name: `PT Usenet${res ? ' ' + res : ''}`,
      title: `${it.title}${it.size ? '\n📦 ' + fmtSize(it.size) : ''}${it.pubDate ? '\n📅 ' + it.pubDate : ''}`,
      description: `${it.title}${it.size ? '\n📦 ' + fmtSize(it.size) : ''}`,
      nzbUrl: it.nzbUrl,
      fileMustInclude: VIDEO_EXT,
    };
    if (servers) stream.servers = servers;
    return stream;
  });
  return { streams };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
    if (url.pathname === '/manifest.json' || url.pathname === '/') {
      return new Response(JSON.stringify({
        id: 'community.pt-usenet-bridge',
        version: '1.0.0',
        name: 'PT Usenet Bridge',
        description: 'Usenet (Newznab/Althub) streams for Porn Tube items. Needs your Althub key + Porn Tube base URL in Worker variables.',
        logo: 'https://ptube.ers.pw/ptube-logo.png',
        behaviorHints: { adult: true, configurable: true },
        resources: ['stream'],
        types: ['movie'],
        idPrefixes: ['pt', 'porndb'],
        catalogs: [],
      }), { headers: cors });
    }
    const streamMatch = url.pathname.match(/^\/stream\/movie\/(.+)\.json$/);
    if (streamMatch) {
      try {
        const body = await handleStream(env, streamMatch[1]);
        return new Response(JSON.stringify(body), { headers: cors });
      } catch {
        return new Response(JSON.stringify({ streams: [] }), { headers: cors });
      }
    }
    return new Response(JSON.stringify({ streams: [] }), { status: 404, headers: cors });
  },
};

// Exported for local testing only (not used by Workers).
export { cleanTitle, parseNewznabXml };
