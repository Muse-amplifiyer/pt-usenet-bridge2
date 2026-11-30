# PT Usenet Bridge — test prototype

Built 2026-11-29 for the NuVio / AIOStreams thread: AIOStreams' built-in
Newznab addon rejects Porn Tube IDs (`pt:` / `porndb:`) before it ever
searches, so no setting in AIOStreams can give you Usenet streams for
those catalog items. This bridge does the missing step.

## What it does

1. NuVio asks the bridge for streams for e.g. `pt:prt:1164858`.
2. Bridge fetches that item's Porn Tube meta — verified live 2026-11-29:
   `pt:prt:1164858` returns name
   `HouseHumpers.26.11.27.Lulu.Chu.And.Liora.Vane.Newlywed.Open.House.XXX.1080p.HEVC.x265.PRT`
3. It cleans that filename to search queries, in order:
   `HouseHumpers Lulu Chu Liora Vane Newlywed Open House` →
   `Lulu Chu Liora Vane Newlywed Open House` →
   `HouseHumpers Newlywed Open House` → `Newlywed Open House`,
   and stops at the first query Althub answers.
4. It searches Althub with Newznab `t=search&q=...` and returns standard
   Stremio NZB streams: `{ nzbUrl, servers, fileMustInclude }` — the
   format in the Stremio addon SDK docs
   (https://stremio.github.io/stremio-addon-sdk/api/responses/stream.html):
   `nzbUrl` is the NZB download URL, `servers` is your NNTP server in
   `nntps://user:pass@host:port/connections` form.

## What was tested here (no live Althub key — yours stays with you)

- `node --check worker.js` — syntax OK.
- Title cleaner on the verified example + 2 variants — queries above.
- Newznab XML parser on a sample Althub-style item — title, NZB URL,
  size (1.0 GB), date parsed; `&amp;` in the NZB URL is decoded
  (that bug was caught and fixed in testing).
- Full `/stream/movie/pt:prt:1164858.json` flow with stubbed fetch —
  returns 1 stream with `nzbUrl` + `servers` + `fileMustInclude`;
  a mainstream `tt...` ID correctly returns empty (bridge only
  handles `pt:` / `porndb:`).

## What is NOT yet proven

- Whether Althub actually indexes these adult releases under those
  cleaned titles (only your live key + a real search can prove that).
- Whether NuVio beta 4 consumes a plain `nzbUrl` + `servers` stream.
  AIOStreams docs say Stremio NNTP is only supported by Stremio
  Desktop v5 / Android TV; NuVio beta 4 has its own on-device Usenet
  engine, but that is not a guarantee it reads this format the same
  way. Test order matters: prove the Usenet path with a mainstream
  `tt...` title in AIOStreams first, then test this bridge on the
  HouseHumpers item above.

## Deploy from this repo (fixes the dashboard uploader error)

If Cloudflare's dashboard rejects an uploaded `.js` file with "This
uploader does not yet support projects that require a build process",
don't upload the file — either paste `worker.js` into a Hello World
worker's Edit Code screen, or deploy from this repo:

- Dashboard: Workers & Pages → Create → **Import a repository** →
  pick this repo → Deploy (uses `wrangler.toml`, no build step).
- CLI: `npx wrangler deploy` from this folder.

## Deploy from your phone (no computer, no build step)

Cloudflare Workers, free tier:
1. In your phone browser: dash.cloudflare.com → Workers & Pages →
   Create → paste the whole of `worker.js` → Deploy.
2. Worker → Settings → Variables, add (never send these to Muse):
   - `ALTHUB_API_KEY` — your Althub key (same one as in AIOStreams)
   - `PORNTUBE_BASE` — your Porn Tube base URL: everything in one of
     your Porn Tube manifest URLs before `/manifest.json`
     (starts `https://ptube.ers.pw/eyJ...`)
   - `NNTP_SERVER` — optional: `nntps://user:pass@news.example.com:563/5`
     (your NNTP host/port/user/pass, 5 connections). Leave it out if
     NuVio itself already has your NNTP provider configured.
   - `ALTHUB_URL` — leave unset unless your Althub URL differs from
     `https://api.althub.co.za/api`
3. Deploy again, copy the Worker URL, install in NuVio:
   `https://<your-worker>.<your-subdomain>.workers.dev/manifest.json`
   alongside Porn Tube + AIOStreams (do not remove either).
4. Test on the HouseHumpers item (`pt:prt:1164858`). If it returns
   `PT Usenet …` streams, the bridge works and any miss after that is
   Althub not indexing that title. If it returns nothing, check the
   Worker logs (Observability tab) — the bridge returns empty streams
   instead of errors, so the log is where the failed step shows.

## Also in this folder

- `aiostreams-config-excludeUncached-off.json` — your exact config
  from 2026-11-29 with only two changes: `excludeUncached: true → false`
  (Usenet is uncached by definition, so `true` filters every Usenet hit
  out) and Statistics enabled so you can see which filter removes what.
  All 17 presets and the `stremio_nntp` service are unchanged.
  Import it in AIOStreams, fill in NNTP + Althub details in the UI
  (the export strips credentials — that is expected, not a bug).

## Files

- `worker.js` — the whole addon, single file.
- `aiostreams-config-excludeUncached-off.json` — patched AIOStreams config.
- `README.md` — this file.
