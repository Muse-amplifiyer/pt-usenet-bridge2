# PT Usenet Bridge v2 — spec (draft, prepared 2026-11-29)

Question it answers, in Lancelot's words (2026-11-29): if he has to
self-host anyway, can a better add-on be built that does not rely on
PornTube at all — a massive generic catalog of as many adult movies as
possible — with streams resolved via Usenet indexers and Easynews?

## Decision gate first — do NOT build v2 before the v1 test

v2 reuses v1's two unproven assumptions, so a v1 failure is a v2
failure too:

1. **Althub actually indexes these titles** under the cleaned
   queries the bridge produces. Only a live search with his key proves it.
2. **NuVio beta 4 consumes a plain `nzbUrl` + `servers` stream.**
   AIOStreams docs say Stremio NNTP is only supported by Stremio
   Desktop v5 / Android TV; NuVio's on-device Usenet engine is not a
   guarantee it reads this format the same way.

Test order (already in the v1 README): mainstream `tt...` title in
AIOStreams first to prove the Usenet path, then the bridge on
`pt:prt:1164858` (HouseHumpers / Lulu Chu / Liora Vane). If either
fails, fix that layer — v2 does not fix it.

## What v2 is

One Cloudflare Worker, same single-file / no-build shape as v1, but
with catalogs + meta, not stream-only:

- **Catalogs** from a metadata source (TPDB, see below), paginated
  properly, so there is no 100-item cap to work around.
- **Meta** per item: clean title, performers, studio, date, poster.
- **Streams** per item: Althub (Newznab) *and* Easynews searched in
  parallel, from the clean metadata title — not from a release
  filename, and not through PornTube or AIOStreams at all.
- **Playback**: NZB streams via Stremio NNTP (`nzbUrl` + `servers`,
  as v1 already returns) and/or Easynews direct HTTP streams (no
  NNTP needed for those).

IDs would be the metadata source's own IDs (e.g. `tpdb:<scene-id>`),
never `pt:` — that is what removes the AIOStreams `pt:` gate entirely.

## Catalog source — the honest limit

There is **no single complete adult equivalent of TMDB**. The closest
canonical sources, verified 2026-11-29:

- **ThePornDB (TPDB)** — "the catalogue the Stash ecosystem uses for
  scenes and movies". It runs Stash-Box software: GraphQL endpoint
  `https://theporndb.net/graphql`, open registration, API token at
  `https://theporndb.net/user/api-tokens`.
  - ⚠️ Access method needs a live check before building: the
    Stash-Box docs point to GraphQL (`queryScenes` / `searchScene`
    style queries). A separate code reference describes a REST
    `/scenes` endpoint with a `parse` search parameter — that is
    second-hand and unverified against the live API. Do not build
    on the REST claim until it is tested with a real token.
- **StashDB** — same Stash-Box software, GraphQL at
  `stashdb.org/graphql`, scenes with title / date / studio /
  performers / tags / pHash fingerprints, `queryScenes` /
  `searchScene` / `findSceneByFingerprint`. Best as enrichment /
  fallback, not the primary catalog (manual curation, smaller
  coverage than TPDB's automated scraping).

Coverage will still be patchy for tube-only, JAV, amateur and older
material. That is a property of adult metadata, not of this build.

### The catalog route, decided 2026-11-30: Althub as the catalog

The catalog is built from **Althub itself** (`t=search`, `cat=6000` =
XXX, `limit=100`, `offset` for pages — Newznab's standard search
params). Everything listed exists as an NZB, so everything listed is
playable by construction. No PornTube, no TPDB needed for the core;
TPDB is an optional later layer for posters only.

**Why this runs on the Oracle VPS, not the Worker:** Althub limits
each key to 2 IP addresses at once and a Worker egresses from a
rotating pool, so the Worker gets refused. The VPS has one static
public IP = one Althub slot, permanently. Same box runs the bridge
search and the catalogs.

**IDs:** `althub:<guid>` — Althub's release GUID from the search
result. The stream handler then fetches that exact NZB with
`t=get&id=<guid>` — no title search, no guessing. That is the big
reliability win over the v1 bridge.

**Catalogs (3, one addon):**
1. **Latest** — no query, `cat=6000`, newest first. Stremio `skip`
   maps to Althub `offset` (100 per page). This is the "browse
   everything" list.
2. **Studios** — a `genre` dropdown. Stremio genres are a fixed list
   declared in the manifest, and the manifest must stay under 8KB,
   so this is the top ~30–50 studios, learned from Althub results
   (seeded with the big ones, refreshed on the VPS). Picking one runs
   `q=<studio> cat=6000`.
3. **Search** — a search-only catalog (`search` extra, `isRequired:
   true`, so it stays out of Discover). The user types a performer,
   a studio, or a title; the addon runs `q=<text> cat=6000`.

**Performer vs studio — where each comes from:**
- **Studio** = first token of the release filename (e.g.
  `HouseHumpers`). Reliable — the studio is almost always first.
- **Performer** = name tokens in the filename between the date and
  the scene title (e.g. `Lulu Chu`, `Liora Vane`), parsed with the
  same cleaner the v1 bridge already has. Best-effort only: some
  releases name no performer, JAV/compilations/amateur use different
  conventions, stage names have variants. So performers are NOT a
  fixed catalog list — there are thousands of them and the manifest
  caps at 8KB. The performer path is Search (type "Lulu Chu" →
  her scenes), plus the meta page lists performers as cast, and
  tapping one in Stremio runs that same search.
- **Posters:** Althub provides none, so items show title text with
  studio/date/size in the description. TPDB could add posters later
  (phase 2), looked up by title/performers.

**Meta:** per item, the NZB title parsed into studio, performers,
date, scene title, size. No TPDB call needed for the core.

**Streams:** from the catalog item, `t=get` the NZB, parse its
files, `fileIdx` of the largest video file (same as v1.1), `servers`
from the VPS env or NuVio's own NNTP.

**Scale, honestly:** "all" means everything Althub has under XXX,
browsable and searchable — not one literal list of 100,000 items.
Stremio pages 100 at a time and Newznab `offset` has practical caps
(indexers typically stop deep paging somewhere in the low thousands;
Althub's exact cap is unproven — verify live). Latest + Search +
Studio-genre covers real use; nobody scrolls to item 50,000.

**Build order:**
1. Oracle VPS up (static IP, takes 1 Althub slot).
2. Move the v1 bridge search onto the VPS to prove Althub answers
   from a fixed IP (re-test the HouseHumpers item).
3. Add the 3 catalog handlers + meta handler.
4. Test: Latest browse, a studio genre, a performer search
   ("Lulu Chu").
5. Posters via TPDB later, only if wanted.

## Streams — both sources, in parallel

Reuse v1's proven pieces: the title cleaner and the Newznab XML
parser (both tested locally 2026-11-29).

- **Althub** (`https://api.althub.co.za/api`, verified host):
  `t=search&q=<clean title>`, max 2 queries per click, most
  specific first, stop at first hits, 1-hour Worker-cache, stop
  immediately on 429 with no retry. Verified caps: Trial 500 API +
  100 NZB/day for 14 days, Free 100 API + 25 NZB/day no expiry,
  Premium $10/yr ($25/3yr, $40/5yr), Lifetime $55. On Free that is
  ~50 title clicks/day at 2 queries/click. Check the Althub key has
  no IP whitelist on — a whitelisted key fails from a Worker.
  The "~1 request / 10 minutes or risk an IP ban" frequency rule is
  **UNVERIFIED** (neither published review mentions it); treat as
  cautious guidance only. The daily cap is the verified hard limit.
- **Easynews** — members API at `https://members.easynews.com`,
  HTTP Basic Auth with the Easynews username/password. It returns
  direct HTTP video URLs, so those streams need no NNTP server.
  Precedent: the Easynews++ Stremio addon uses exactly this API
  (search + direct streams, with title-variant searches in
  parallel). Its `strictTitleMatching` defaults to `true` — loose
  matching with several title variants is the fix for the 1% hit
  rate PornTube's Easynews integration gives (strict matching
  against a release filename). Global Search 2.0 supports AND/OR/
  exclusion terms; exact-phrase and wildcard searches are
  unsupported.
  - ⚠️ Easynews credentials would live in Worker Variables alongside
    the Althub key. Same rule as v1: never in the code, never sent
    to Muse.

## Pagination — the 100-item cap, solved properly

Stremio catalogs paginate with `skip`: standard page size is 100,
`skip` is a multiple of 100, and returning fewer than 100 items
signals the end of the catalog. v2 must declare `skip` in the
catalog `extra` and translate it to the metadata source's page /
offset (TPDB/Stash-Box GraphQL `page` + `per_page`, or Althub
`offset`). The 100 is a page size, not a hard cap — PornTube's cap
is PornTube's implementation, not Stremio's.

Catalogs to offer (draft): Latest scenes, by studio, by performer
(searchable catalog, `search` in `extra`, `isRequired: false` so it
still browses), plus a search-only catalog if browsing gets noisy.

## Hosting and cost — same as v1

Cloudflare Workers, phone-only deploy, no build / Docker / VPS /
SSH: paste the file, add variables, deploy. Free tier: 100,000
requests/day, 10 ms CPU per request (waiting on Althub / TPDB /
Easynews does not count as CPU). One play is one Worker request;
even 100 clicks/day is 0.1% of the free tier. Paid is $5/month
minimum if ever outgrown. ElfHosted ($9–18/month managed) and a
~$5/month VPS are worse fits for a phone-only user.

Secrets in Worker Variables only: `ALTHUB_API_KEY`,
`TPDB_API_TOKEN`, `EASYNEWS_USER`, `EASYNEWS_PASS`,
`NNTP_SERVER` (optional), `PORNTUBE_BASE` no longer needed in v2.

## What v2 does NOT do

- It does not make Althub index titles it does not have, and it
  does not make NuVio read NZB streams it cannot read — see the
  decision gate.
- It does not create a complete catalog of "all adult movies".
  TPDB + StashDB are the closest canonical sources; anything not
  in them (or not in Althub) is not in v2 either.
- It does not remove the Althub daily caps; Premium $10/yr is the
  cheap fix if the Free cap bites.

## Build order if he says go

1. v1 live test (gate above) — 10 minutes of his time, no code.
2. TPDB GraphQL probe with his token: one `queryScenes` call,
   confirm fields (title, performers, studio, date, poster, URL)
   and pagination. Settles REST-vs-GraphQL.
3. Althub category check: one `t=search` with the XXX category,
   confirm it lists playable releases.
4. v2 Worker: catalog + meta handlers (TPDB), stream handler
   (Althub + Easynews in parallel, reusing v1 cleaner/parser),
   `skip` pagination, 1-hour cache, 429 stop.
5. Test on the HouseHumpers item and on 2–3 TPDB scenes he picks,
   in NuVio direct (not wrapped in AIOStreams first).

## Sources checked 2026-11-29

- Stash-Box ecosystem docs (DeepWiki): TPDB GraphQL endpoint,
  token location, open registration.
- StashDB docs (DeepWiki): scene model, `stashdb.org/graphql`,
  `queryScenes` / `searchScene`.
- Stremio addon SDK docs: catalog `skip` pagination, standard
  100-item page.
- Easynews++ docs (DeepWiki): members API base URL, Basic Auth,
  parallel title-variant search, `strictTitleMatching`.
- Easynews help: Global Search 2.0 supported/unsupported methods.
- Althub facts as corrected in the 2026-11-29 thread (host, plans,
  caps, IP-whitelist warning, unverified frequency rule).
