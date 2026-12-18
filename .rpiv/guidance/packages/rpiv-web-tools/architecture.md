# rpiv-web-tools

## Monorepo Context
Sibling Pi extension in `rpiv-mono`. Lockstep version with the rest of the `@juicesharp/rpiv-*` family — never bump independently. Listed in `siblings.ts`; peer-pinned by `rpiv-pi` as `"*"`. Provides `web_search`/`web_fetch` consumed by the web-search-class agent in `rpiv-pi/agents/`.

## Responsibility
Pi extension exposing two tools (`web_search`, `web_fetch`) and one `/web-tools` slash command for configuration. Search is backed by a registry of twelve configurable providers (selected per-call, by env, or via `config.provider` — see below) — hosted REST vendors (Brave, Tavily, Serper, Exa, You.com, Jina, Firecrawl, Perplexity, Z.AI (GLM), Z.AI (GLM, CN)) plus self-hosted (SearXNG, Ollama). Fetch dispatches three ways (URL interceptors → provider native fetch → generic HTML-to-text fallback), with truncation-and-temp-file-spill for context-safe payload sizes.

## Dependencies
- **`@earendil-works/pi-coding-agent`** (peer): `ExtensionAPI`, truncation helpers, default size limits
- **`@earendil-works/pi-tui`** (peer): rendering primitives
- **`typebox`** (`peerDependencies: "*"`, host-provided): tool parameter + config schemas. Pi supplies and aliases `typebox` at load time, so it is never a `dependencies` entry (v2.12.0, #282)
- **`@juicesharp/rpiv-config`**: `configPath`, `loadJsonConfigWithLegacyFallback`, `saveJsonConfig`, `validateGuidanceFields`, `GuidanceFieldsSchema`
- **Twelve configurable search providers** (hosted REST vendors + self-hosted SearXNG/Ollama): credentialed; key resolved env-first, config-second
- Node built-ins for config persistence + temp-file spill

## Consumers
- **Pi extension host**: loads via `pi.extensions: ["./index.ts"]`
- **`rpiv-pi`**: lists in `peerDependencies` and `siblings.ts`; the web-search-class agent declares `web_search, web_fetch` in its tool allowlist

## Module Structure
```
.
├── index.ts                  — Pi extension entry + barrel re-exports
├── web-tools.ts              — Composer: config persistence, key/base-URL resolution, three-way fetch dispatch, tool + command registration
└── providers/                — Provider registry; each vendor owns its client end-to-end
    ├── types.ts              — Stable provider contracts (see below)
    ├── config.ts             — WebToolsConfig schema/IO (provider, apiKeys, baseUrls, guidance, interceptors)
    ├── factory.ts            — createSearchProvider(name, creds) → SearchProvider | FullProvider
    ├── fetch-helpers.ts      — Shared HTTP/fetch utilities for provider clients
    ├── index.ts              — Barrel: re-exports types, providers, factory, and `PROVIDERS` metadata array
    ├── <vendor>.ts ×11       — brave, tavily, serper, exa, youcom, jina, firecrawl, perplexity, zai (hosts both Z.AI markets), searxng, ollama — 12 providers in 11 vendor files
    └── interceptors/         — URL interceptors (host specialists, e.g. GitHub clone-and-read) + chain
```

Stable types (`providers/types.ts`):
```ts
interface SearchResult { title: string; url: string; snippet: string; }
interface SearchResponse { query: string; results: SearchResult[]; }
interface FetchResponse { text: string; title?: string; contentType?: string; contentLength?: number; }
interface SearchProvider { readonly name; readonly label; readonly envVar;
  search(query: string, maxResults: number, signal?: AbortSignal): Promise<SearchResponse>; }
interface FetchProvider { /* …same readonly fields… */
  fetch(url: string, raw: boolean, signal?: AbortSignal): Promise<FetchResponse>; }
type FullProvider = SearchProvider & FetchProvider;   // role-split: search-only vs full
type ProviderRole = "search" | "fetch";
interface ProviderMeta { name; label; envVar?; fallbackEnvVar?; baseUrlEnvVar?; defaultBaseUrl?;
  roles: ReadonlyArray<ProviderRole>; configure?(ui, current): Promise<ProviderConfigChange | null>; }
// configure() UI contract: ProviderConfigUi, ProviderConfigCurrent, ProviderConfigChange
```

`web-tools.ts` is metadata-driven: it reads the `PROVIDERS` `ProviderMeta[]` for resolution and UI listing and never depends on a specific vendor's wire shape. Capability is structural, never rostered: a provider is search-only iff it implements `SearchProvider` alone (`roles: ["search"]`), and full (`SearchProvider & FetchProvider`) iff it also implements `fetch()`; the orchestrator narrows on `"fetch" in provider` when dispatching (`roles` is a hand-written hint, kept honest by the `PROVIDERS roles invariant` test in `index.test.ts` — the invariant loop covers `PROVIDERS` entries only, so a META exported from the barrel but omitted from the array escapes it). The one dual-market vendor illustrates the split: `providers/zai.ts` hosts both Z.AI markets — Z.AI (GLM) is a full provider (native `fetch()`), while Z.AI (GLM, CN) implements `SearchProvider` only (its reader endpoint is unprobed — fail-closed search-only).

## Active-Provider Selection (four-tier chain, first wins)
`instantiateProvider(config, override?)` (web-tools.ts:175-198) is the single instantiation path shared by both tools: **per-call `provider` tool parameter → `WEB_SEARCH_PROVIDER` env var → `config.provider` → default (brave)**. `web_search`'s optional `provider` param (web-tools.ts:331-341) is a TypeBox union of the CONFIGURED provider names (`getVisibleProviderNames`: `isProviderConfigured` — a resolved key, or an explicit base URL for self-hosted — plus the active provider; `brave` when nothing is) and targets a different backend for a single call without mutating saved config; unknown names throw the uniform `Unknown web_search provider` error, and a named provider still needs its own credentials — never a silent fallback. Advertising every backend let models fill the optional param with an unconfigured provider (`brave`) and override the user's choice (#204). The enum is built at registration, so a successful `/web-tools` save calls `refreshWebSearchSchema` (re-registers `web_search`; Pi replaces a re-registered tool's definition). `isProviderConfigured` is shared with the `/web-tools` picker's `(configured)` marker. `WEB_SEARCH_PROVIDER` lets an operator pin the backend without editing config; it is validated **lazily**: `resolveActiveProviderName` does not validate, so a bogus value renders honestly in `/web-tools --show`/picker and only throws when env is actually the resolving tier for a call (an override wins without consulting it).

## API Key Resolution (env wins over config, per provider)
Search supports twelve providers; key resolution is a **per-provider env-then-config chain**: the provider's own environment variable takes priority (each provider's META owns its `envVar`, plus an optional `fallbackEnvVar` read when it is unset — You.com's `YDC_API_KEY`, Z.AI (GLM, CN)'s `ZHIPUAI_API_KEY`; every surface that shows a resolved env key — the `/web-tools` prompt and notify, `--show`, the picker — names WHICH variable matched, not just a masked value, because the two are indistinguishable once masked), the persisted config's `apiKeys[<provider>]` field fills in if env is absent, and missing credentials surface as a thrown `Error` at tool entry — never as a degraded fallback. A top-level legacy `config.apiKey` is honored as a fallback **for Brave only** (`LEGACY_TOP_LEVEL_KEY_PROVIDER`), regardless of the active provider; `/web-tools` deletes it from the saved shape on first save (lazy migration). Config is read via `loadJsonConfigWithLegacyFallback` (`readConfig`, providers/config.ts:147): `XDG_CONFIG_HOME` is honored when set, with a one-way fallback to the legacy `~/.config` path only when no file exists at the new location; a JSON parse failure returns an empty config, while a schema violation degrades **per-field** (`salvageConfig` drops only the offending paths — `{}` is the floor, never the default response to a partially-bad file). The persisted config file is written with `0o600` permissions.

## Base-URL Resolution (self-hosted providers)
`resolveProviderBaseUrl(meta, config)`: providers that declare `baseUrlEnvVar` (self-hosted SearXNG, Ollama) resolve their endpoint **env → `config.baseUrls[<provider>]` → `meta.defaultBaseUrl` → `""`**. Hosted providers (no `baseUrlEnvVar`) short-circuit to `""`. The `configure()` META hook lets such providers drive a richer `/web-tools` prompt instead of the default single-key input.

## Three-Way web_fetch Dispatch
`web_fetch` resolves a body in priority order (web-tools.ts:440-461): **(1)** URL interceptors (`providers/interceptors/`, currently GitHub; cheap-reject `null` for unrelated hosts; enabled either by end-user `config.interceptors.github` boolean-or-options OR by an embedding consumer via `registerWebTools(pi, { interceptors: { github: true } })` — default OFF, end-user config wins, an explicit `false` overrides a consumer default) → **(2)** the active provider's native `fetch()` when `"fetch" in provider` (full providers) → **(3)** generic HTML-to-text fallback. The factory returns `SearchProvider | FullProvider`; consumers narrow on `"fetch" in provider`.

## Outbound API Call Shape
See providers/brave.ts:31-55 for the canonical client shape (`URL`+`searchParams.set`, `AbortSignal` forwarding, `!res.ok` throw, boundary normalization; SSRF guard `parseAndAssertHttpUrl` rejects non-http(s) protocols and loopback/RFC1918/link-local hosts); the rules are enumerated under Architectural Boundaries below.

## Truncate-Then-Spill Pattern (for large payloads)
See web-tools.ts:464-483 for the spill sequence (`truncateHead` → `spillFullContentToTempFile` → `details.fullOutputPath` + truncation footer). The architectural rule: **never return more than the truncation budget inline**, even if the caller has room.

## Architectural Boundaries
- **NO retry/backoff/throttle** — vendor 429s surface as a thrown error to the agent
- **NO hand-concatenated query strings** — always `new URL(...)` + `searchParams.set`
- **Vendor JSON normalized at the boundary** — internal result shape isolates the rest of the file from vendor-API changes
- **Hard failures throw `Error`** — the host turns it into a tool-error message; never return success-shaped envelopes for failures
- **SSRF guard on every fetched URL** — `parseAndAssertHttpUrl` + private/loopback hostname rejection before any request, and again on the **final** URL after the generic HTTP tier has followed redirects (`redirect: "follow"` can land on a private address the pre-dispatch check never saw)
- **Config file mode 0o600** — secrets at rest; config loader returns `{}` on parse failure (never crashes)
- **`web_fetch` text-only** — `image/`, `video/`, `audio/` content types throw `Unsupported content type`; enforced post-dispatch by the orchestrator's `assertTextContentType` guard, which runs after every dispatch tier (URL interceptor → native provider `fetch()` → generic-HTML fallback; the fallback tier additionally passes the identical in-helper deny-list in `providers/fetch-helpers.ts`)

<important if="you are adding a new web tool to this extension">
## Adding a Tool
1. **Auth source**: reuse the existing credential resolver when adding another endpoint under the same vendor; otherwise add a parallel resolver with its own env-var + config-field
2. **API client**: own banner section per client; URL via `URL`+`searchParams`, forward the caller's `AbortSignal`, throw on `!res.ok`
3. **Boundary normalization**: every client returns an internal shape — vendor JSON never leaks
4. **Tool registration**: snake_case name, TypeBox params, dual-channel envelope (`content` + typed `details`)
5. **Spill discipline**: large output is truncated inline and spilled to a temp file recorded in `details.fullOutputPath`
6. **Render**: theme-token styling only — no raw ANSI
</important>

<important if="you are adding, removing, or renaming a search provider">
## Provider Roster Fanout
Any roster change (provider added, removed, or renamed) updates every count-bearing surface in the same commit:
1. **Prose counts** — run the roster grep and update every hit (case-insensitive: the cover strip text is uppercase): `grep -rin "twelve" packages/rpiv-web-tools .rpiv/guidance packages/rpiv-site/src/content/extensions`. The paths are scoped to the roster-bearing trees — wider rpiv-site prose and `dist`/build caches use the word "twelve" without carrying this roster, so those hits must not be edited — and the grep's own pattern line in this rule is not a roster surface, so never edit it either. Today the hits are this guidance file, `README.md`, `docs/providers.md`, `docs/self-hosted.md`, `docs/cover.svg` (strip text + provider grid — one tile per provider), and the site tagline (`packages/rpiv-site/src/content/extensions/rpiv-web-tools.md` — schema-validated at build, never rendered), `docs/cover.test.ts` (the `COUNT_WORDS` entry at the new index), and the `CHANGELOG.md` `[Unreleased]` bullet.
2. **Grep-blind surfaces** — surfaces the count-word grep cannot reach because they carry names, not counts. Text: `docs/tools.md` (the valid-providers error list and the dispatch tier lists), `docs/configuration.md` (the env-var table), `package.json` `description` + `keywords` (the roster the site actually renders via the site's `loadSiblings()`), `README.md`'s roster sentence, and the `CHANGELOG.md` `[Unreleased]` bullet recording the roster change. Binary: `docs/cover.png` (re-rasterize from the updated SVG with `rsvg-convert -w 1280 -h 800 docs/cover.svg -o docs/cover.png`; any viewBox-honoring rasterizer works — the re-rasterize itself is the manual step: `docs/cover.test.ts` guards the SVG↔registry edge and pins the PNG's rasterizer dimensions only, it cannot detect a same-size stale rasterization). `docs/cover.test.ts` needs no edit to its assertions for a roster change under twenty providers — it derives tile count, tile labels in roster order, the aria-label/strip/footer count words, and a geometry check (every tile inside the panel and the viewBox) from `PROVIDERS` and the SVG. The geometry check is the one that bites: the grid is 6 cols × 2 rows and **full at twelve** — a 13th provider fails it until `cover.svg` is re-laid out (a 7th column overflows the 1280-wide viewBox, a 3rd row the 800-high one), so budget the re-layout into the roster change. Past twenty, extend its `COUNT_WORDS`.
3. **Test edits, not just runs** — a roster change breaks the hard-coded expectations in `packages/rpiv-web-tools/index.test.ts`: update `"/web-tools command"` › `"lists active provider first with a ✓ marker"` (the exact roster-name tail), the `"PROVIDERS roles invariant — roles mirrors structural capability"` block (`toHaveLength`, search-only/full tallies), the file-level `beforeEach` env wipe (every env var the new provider reads, fallbacks included), `PROVIDER_MATRIX` and `FETCH_ERROR_MATRIX` (one row per new provider that has a wire / a `fetch()`), the search-only tier-3 fallback `describe.each`, and the picker-label rows, then run the file.
</important>
