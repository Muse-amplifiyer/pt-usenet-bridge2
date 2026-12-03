// PT Usenet Bridge — Cloudflare Worker (single file, no dependencies, no build step)
// Purpose: AIOStreams' built-in Newznab addon rejects Porn Tube IDs (pt:/porndb:)
// because it only accepts imdb/kitsu/mal/tmdb/tvdb IDs, so it never text-searches
// for them. This addon accepts pt:/porndb: IDs, fetches the Porn Tube meta
// (whose `name` is the release filename), cleans it to searchable queries,
// searches Althub (Newznab t=search&q=...) and returns standard Stremio
// NZB streams ({ nzbUrl, servers, fileIdx }) that Stremio v5 /
// NuVio's on-device Usenet engine can play. The stream shape deliberately
// mirrors AIOStreams' own NZB streams (builtins/base/debrid.ts):
// fileIdx = index of the largest video file inside the NZB, resolved by
// fetching and parsing the NZB here. v1.0 sent fileMustInclude as a regex
// string instead — AIOStreams never emits that field, and stremio-core
// types it as a list of strings, so NuVio dropped those streams after
// listing them (flash, then gone). v1.1 fixes that.
//
// YOUR SECRETS GO IN THE WORKER DASHBOARD (Settings > Variables), NEVER in
// this file and never sent to Muse:
//   ALTHUB_API_KEY  — your Althub API key (from AIOStreams > Newznab > Althub)
//   ALTHUB_URL      — optional, default https://api.althub.co.za/api
//   PORNTUBE_BASE   — your Porn Tube base URL: everything in your Porn Tube
//                     manifest URL BEFORE "/manifest.json"
//                     (starts https://ptube.ers.pw/eyJ...)
//   NNTP_SERVER     — REQUIRED, one server in Stremio form:
//                     nntps://user:pass@news.example.com:563/5
//                     NuVio refuses addon NZB streams that carry no
//                     servers ("the add-on did not provide any Usenet
//                     servers") — even when NuVio's own Integrations >
//                     Usenet is configured (beta 4). That integration only
//                     drives NuVio's own built-in search; it is NOT a
//                     fallback for streams an addon hands over. The old
//                     note here saying to leave this empty was wrong.
//   MAX_RESULTS     — optional, default 5
//
// Install in NuVio alongside (not instead of) Porn Tube + AIOStreams:
//   https://<your-worker-name>.<your-subdomain>.workers.dev/manifest.json

const DEFAULT_ALTHUB_URL = 'https://api.althub.co.za/api';
const BRIDGE_VERSION = '1.7.1'; // shown in /debug/* output so we can prove which code is live

// v1.7.1: NZBFinder 403s the Worker even on t=caps (no credentials
// required) — the Worker itself is blocked at the edge, not the key.
// nzbfinder.ws sits behind Cloudflare; Worker egress comes from a shared
// datacenter pool with a non-browser TLS fingerprint, and a spoofed Chrome
// UA does not fix that. The docs ask for a UA that represents the
// application, so send an honest app UA (+ Accept) to NZBFinder instead
// of the Chrome string. If caps still 403s, the block is IP/TLS-level
// and the Worker route to NZBFinder is dead (Oracle VPS or back to
// Usenet-Crawler, which answers the Worker fine).
function headersFor(url) {
  if (String(url || '').includes('nzbfinder.ws')) {
    return { 'User-Agent': 'pt-usenet-bridge/1.7.1', 'Accept': 'application/xml, text/xml, */*' };
  }
  return { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };
}
const VIDEO_EXTS = ['mkv', 'mp4', 'avi', 'm2ts', 'ts', 'wmv', 'mov'];
const VIDEO_EXT_RE = /\.(mkv|mp4|avi|m2ts|ts|wmv|mov)$/i;

// NZBFinder's own docs (nzbfinder.ws/help/api, read 2026-12-02) say the key
// goes as apikey=... — the third-party wiki claim that NZBFinder wants
// api_token was WRONG, and v1.6 (api_token) 403'd for exactly that reason:
// with no recognized apikey the request arrives unauthenticated and
// NZBFinder answers 403. So: apikey everywhere, for every indexer.

// Parse an NZB document: list its files with their (decoded) names and
// total segment bytes, in document order. The streaming server picks the
// file by index (fileIdx), so the index here must be the file's position
// in the NZB — the same thing AIOStreams does for its own NZB streams.
function parseNzbFiles(xml) {
  const files = [];
  const fileRe = /<file[^>]*subject="([^"]*)"[^>]*>([\s\S]*?)<\/file>/gi;
  let m;
  while ((m = fileRe.exec(xml))) {
    const subject = unescapeXml(m[1]);
    const body = m[2];
    let bytes = 0;
    const segRe = /<segment[^>]*bytes="(\d+)"[^>]*>/gi;
    let s;
    while ((s = segRe.exec(body))) bytes += Number(s[1]);
    // Filename is usually the quoted name, else the first token ending
    // in a video extension, else the subject's first token.
    const quoted = subject.match(/"([^"]+)"/);
    const extTok = subject.match(/([^\s"]+\.(?:mkv|mp4|avi|m2ts|ts|wmv|mov))/i);
    const name = (quoted && quoted[1]) || (extTok && extTok[1]) || subject.split(/\s+/)[0] || subject;
    files.push({ name: name.trim(), bytes });
  }
  return files;
}

// Largest video file in the NZB, as { index, name, size } — or null if
// the NZB can't be fetched/parsed. Callers fall back to no fileIdx
// (largest file) rather than dropping the stream.
//
// v1.5: the parsed result is cached 24h in the Worker cache, keyed by
// nzbUrl. NZBs are immutable, so a re-list / re-click of the same title
// costs 0 NZB downloads. That matters because every NZB download counts
// against the indexer's daily NZB cap: on Usenet-Crawler free, the bridge
// used to re-download up to 5 NZBs on EVERY click (4 in the 2026-11-30
// debug run), plus 1 more when NuVio fetched the NZB to play — enough to
// hit the free cap (real-world ~27 API calls/day, NZBs similarly tight)
// and 429 the play attempt. With the cache, only the first click of a
// title costs NZB downloads; re-clicks and re-lists are free. It does NOT
// fix the free cap for fresh titles — one new title still costs up to 5
// NZB downloads — it just stops the same title burning the cap twice.
async function resolveNzbFile(nzbUrl) {
  const cache = (typeof caches !== 'undefined') ? caches.default : null;
  if (cache) {
    try {
      const hit = await cache.match(nzbUrl);
      if (hit) return await hit.json();
    } catch { /* cache miss — fetch below */ }
  }
  try {
    const res = await fetch(nzbUrl, { headers: headersFor(nzbUrl) });
    if (!res.ok) return null;
    const files = parseNzbFiles(await res.text());
    let best = null;
    files.forEach((f, i) => {
      if (VIDEO_EXT_RE.test(f.name) && (!best || f.bytes > best.size)) {
        best = { index: i, name: f.name, size: f.bytes };
      }
    });
    if (best && cache) {
      try {
        await cache.put(nzbUrl, new Response(JSON.stringify(best), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } }));
      } catch { /* caching is best-effort; the result is still returned */ }
    }
    return best;
  } catch { return null; }
}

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

async function handleStream(env, videoId, diag) {
  const id = decodeURIComponent(videoId);
  if (!/^pt:/i.test(id) && !/^porndb:/i.test(id)) { if (diag) diag.notes.push('id is not pt:/porndb:'); return { streams: [] }; }
  if (diag) { diag.hasAlthubKey = !!env.ALTHUB_API_KEY; diag.hasPorntubeBase = !!env.PORNTUBE_BASE; }
  if (!env.ALTHUB_API_KEY || !env.PORNTUBE_BASE) { if (diag) diag.notes.push('missing ALTHUB_API_KEY or PORNTUBE_BASE variable'); return { streams: [] }; }

  // 1. Porn Tube meta — its `name` IS the release filename.
  let releaseName = '';
  try {
    const metaRes = await fetch(
      `${String(env.PORNTUBE_BASE).replace(/\/$/, '')}/meta/movie/${encodeURIComponent(id)}.json`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } }
    );
    if (!metaRes.ok) { if (diag) diag.notes.push('PornTube meta fetch failed: HTTP ' + metaRes.status + ' (PORNTUBE_BASE is probably wrong — needs the full prefix before /manifest.json)'); return { streams: [] }; }
    const meta = await metaRes.json();
    releaseName = meta?.meta?.name || meta?.meta?.title || '';
    if (diag) diag.metaOk = true;
  } catch { if (diag) diag.notes.push('PornTube meta fetch threw (network/DNS)'); return { streams: [] }; }
  if (!releaseName) { if (diag) diag.notes.push('PornTube meta had no name/title'); return { streams: [] }; }
  if (diag) diag.releaseName = releaseName;

  // 2. Clean filename -> query candidates, try in order, stop at first hits.
  const queries = cleanTitle(releaseName);
  if (diag) diag.queries = queries;
  const althubUrl = String(env.ALTHUB_URL || DEFAULT_ALTHUB_URL).replace(/\/$/, '');
  const maxResults = Number(env.MAX_RESULTS || 5);
  const servers = env.NNTP_SERVER ? [String(env.NNTP_SERVER).trim()] : undefined;
  const seen = new Set();
  let found = [];
  // Indexer limits are daily counts, and the live indexer here is
  // NZBFinder (its URL/key sit in the ALTHUB_URL / ALTHUB_API_KEY
  // slots — the names are historical). Paid tiers (2026 review):
  // Basic EUR 10/yr 5,000 API calls, Pro EUR 20/yr 20,000,
  // Elite EUR 35/yr unlimited; NZB grabs unlimited on paid tiers.
  // Free is 25 API + 5 NZB/day.
  // A "~1 req / 10 min or risk an IP ban" frequency rule is UNVERIFIED —
  // reviews only say hitting the API too often can get an IP banned for a
  // while. The limits below are cautious insurance either way. So:
  // - try the cleaned queries in order, most specific first, stop at first hits
  // - then a studio-only fallback query, kept only if its items actually
  //   match the scene title (scored below) — a bare studio word alone
  //   would otherwise return the wrong scene
  // - every search sends cat=6000 (XXX): some indexers leave adult out of
  //   an uncategorised search, and Porn Tube items are all adult anyway
  // - cache Althub responses for 1h in the Worker cache so re-clicks cost 0 hits
  // - on 429, STOP immediately and return empty — retrying makes the ban worse.
  // Worst case per fresh click is 5 API calls + up to 5 NZB downloads
  // (one per stream, to resolve fileIdx — now cached 24h, see
  // resolveNzbFile — so re-clicks cost 0 NZB downloads). On Crawler free
  // that is roughly 1 fresh title a day before the cap bites; the search
  // cache above only covers the API side.
  const cache = caches.default;
  const studio = (queries[0] || '').split(' ')[0] || '';
  const titleTailWords = (queries[queries.length - 1] || '').split(' ').filter(Boolean);
  const mustWords = [...new Set([studio.toLowerCase(), ...titleTailWords.map(w => w.toLowerCase())])].filter(w => w.length >= 2);
  const scoreItem = (title) => {
    const norm = ' ' + String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
    return mustWords.reduce((n, w) => n + (norm.includes(' ' + w + ' ') ? 1 : 0), 0);
  };
  const allQueries = [...queries];
  if (studio && !allQueries.includes(studio)) allQueries.push(studio);
  if (diag) diag.perQuery = {};
  for (const q of allQueries) {
    try {
      const url = `${althubUrl}?t=search&q=${encodeURIComponent(q)}&cat=6000&apikey=${encodeURIComponent(env.ALTHUB_API_KEY)}&limit=50`;
      let res = await cache.match(url);
      if (!res) {
        res = await fetch(url, { headers: headersFor(url) });
        if (diag) diag.althubStatus = diag.althubStatus || {};
        if (diag) diag.althubStatus[q] = res.status;
        if (res.status === 429) { if (diag) diag.notes.push('Althub returned 429 (rate limited)'); return { streams: [] }; }
        if (!res.ok) continue;
        const toCache = new Response(await res.clone().text(), { headers: { 'Content-Type': 'application/xml', 'Cache-Control': 'max-age=3600' } });
        try { await cache.put(url, toCache.clone()); } catch {}
        res = toCache;
      }
      const xmlText = await res.text();
      // Newznab answers errors as HTTP 200 with an <error> element and no
      // <item>s — e.g. a bad/typo'd key looks exactly like "0 items" unless
      // you read the error. Surface it in the debug output.
      const errTag = xmlText.match(/<error[^>]*>/i);
      if (errTag && diag && !diag.althubError) {
        const code = (errTag[0].match(/code="([^"]*)"/i) || [])[1] || '?';
        const desc = (errTag[0].match(/description="([^"]*)"/i) || [])[1] || '';
        diag.althubError = code + ': ' + desc;
      }
      let items = parseNewznabXml(xmlText)
        .filter(it => !seen.has(it.nzbUrl) && seen.add(it.nzbUrl));
      if (diag) diag.perQuery[q] = items.length;
      if (diag) diag.itemsFound = (diag.itemsFound || 0) + items.length;
      // Studio-only fallback: only keep items that actually match the
      // scene title, otherwise it returns the wrong HouseHumpers scene.
      if (q === studio) items = items.filter(it => scoreItem(it.title) >= 2);
      if (items.length) {
        // Best title match first, not just indexer order.
        found = items.map(it => ({ it, s: scoreItem(it.title) }))
          .sort((a, b) => b.s - a.s).map(x => x.it);
        break;
      }
    } catch { /* try next query */ }
  }

  // Resolve the video file inside each NZB (AIOStreams' own format:
  // fileIdx, not fileMustInclude — see header note). Done in parallel;
  // a failed resolve just omits fileIdx for that stream.
  const chosen = found.slice(0, maxResults);
  const resolved = await Promise.all(chosen.map(it => resolveNzbFile(it.nzbUrl)));
  const streams = chosen.map((it, i) => {
    const res = resolutionOf(it.title);
    const file = resolved[i];
    const stream = {
      name: `PT Usenet${res ? ' ' + res : ''}`,
      title: `${it.title}${it.size ? '\n📦 ' + fmtSize(it.size) : ''}${it.pubDate ? '\n📅 ' + it.pubDate : ''}`,
      description: `${it.title}${it.size ? '\n📦 ' + fmtSize(it.size) : ''}`,
      nzbUrl: it.nzbUrl,
    };
    if (file) {
      stream.fileIdx = file.index;
      stream.behaviorHints = { filename: file.name, videoSize: file.size };
    }
    if (servers) stream.servers = servers;
    return stream;
  });
  if (diag) {
    diag.streamsReturned = streams.length;
    diag.streamsWithFileIdx = streams.filter(s => s.fileIdx !== undefined).length;
    diag.streamsWithServers = streams.filter(s => s.servers).length;
    if (!streams.length) diag.notes.push('Althub search returned no items for any query (title may not be indexed, or not under these words — try another/older item)');
  }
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
    const debugMatch = url.pathname.match(/^\/debug\/movie\/(.+)\.json$/);
    if (url.pathname === '/debug/search') {
      // Raw Althub search test, no Porn Tube involved: answers whether
      // Althub returns anything at all for a word, e.g. ?q=Dune vs
      // ?q=HouseHumpers. Output has no secrets (titles only).
      const q = url.searchParams.get('q') || '';
      const althubUrl = String(env.ALTHUB_URL || DEFAULT_ALTHUB_URL).replace(/\/$/, '');
      const out = { version: BRIDGE_VERSION, q, hasAlthubKey: !!env.ALTHUB_API_KEY, tries: [] };
      // t=caps needs no credentials (NZBFinder docs) — it tests pure
      // reachability. caps 200 + search 403 = auth problem (key/param).
      // caps 403 too = the Worker itself is blocked at the edge, and no
      // key or parameter name will fix it.
      try {
        const c = await fetch(`${althubUrl}?t=caps`, { headers: headersFor(althubUrl) });
        out.capsStatus = c.status;
      } catch (e) { out.capsStatus = 'fetch threw: ' + String(e && e.message || e); }
      for (const cat of ['6000', '']) {
        try {
          const u = `${althubUrl}?t=search&q=${encodeURIComponent(q)}${cat ? '&cat=' + cat : ''}&apikey=${encodeURIComponent(env.ALTHUB_API_KEY || '')}&limit=10`;
          const r = await fetch(u, { headers: headersFor(u) });
          const t = await r.text();
          const errTag = t.match(/<error[^>]*>/i);
          const items = parseNewznabXml(t);
          out.tries.push({
            cat: cat || '(none)', status: r.status,
            error: errTag ? ((errTag[0].match(/code="([^"]*)"/i) || [])[1] || '?') + ': ' + ((errTag[0].match(/description="([^"]*)"/i) || [])[1] || '') : null,
            count: items.length,
            titles: items.slice(0, 5).map(i => i.title),
          });
        } catch (e) {
          out.tries.push({ cat: cat || '(none)', error: 'fetch threw: ' + String(e && e.message || e) });
        }
      }
      return new Response(JSON.stringify(out, null, 2), { headers: cors });
    }
    if (debugMatch) {
      // No secrets in this output: only booleans, counts and statuses.
      const diag = { version: BRIDGE_VERSION, id: decodeURIComponent(debugMatch[1]), hasNntpServer: !!env.NNTP_SERVER, notes: [] };
      try {
        const body = await handleStream(env, debugMatch[1], diag);
        diag.streamsReturned = body.streams.length;
        return new Response(JSON.stringify(diag, null, 2), { headers: cors });
      } catch (e) {
        diag.notes.push('worker threw: ' + String(e && e.message || e));
        return new Response(JSON.stringify(diag, null, 2), { headers: cors });
      }
    }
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
export { cleanTitle, parseNewznabXml, parseNzbFiles, resolveNzbFile };
