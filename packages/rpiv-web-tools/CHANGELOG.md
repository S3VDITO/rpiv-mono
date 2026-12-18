# Changelog

All notable changes to `@juicesharp/rpiv-web-tools` are documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Z.AI (GLM) and Z.AI (GLM, CN) search providers.** Two new `zai` backends
  for Z.AI's web-search API. `zai` talks to the global endpoint
  (`https://api.z.ai/api`, search engine `search-prime`) and is configured with
  a pay-as-you-go key from chat.z.ai via `ZAI_API_KEY`; `zai-cn` talks to the
  China-market endpoint (`https://open.bigmodel.cn/api`, search engine
  `search_pro`) and is configured with a key from bigmodel.cn via
  `ZAI_CN_API_KEY`. The two markets' keys do not interchange — a key from the
  other market, including Z.AI Coding-Plan keys, is not entitled for web search
  and fails with an authentication error. `web_fetch` on `zai` uses Z.AI's
  native reader endpoint and returns markdown; `zai-cn` ships search-only, so
  its `web_fetch` falls through to the built-in HTTP + HTML-to-text pipeline
  (honours `raw`).
- **`ZHIPUAI_API_KEY` works as a fallback key for `zai-cn`** — the official
  zhipuai SDK's documented default for exactly these `open.bigmodel.cn`
  credentials, read when `ZAI_CN_API_KEY` is unset (same chain as You.com's
  `YDC_API_KEY`).
- **Z.AI strict response envelopes.** A 2xx body that is not JSON or is a
  literal `null`, a `search_result` that is missing or not an array, rows that
  are null or primitive, and `title`/`link`/`content` row fields (or the
  reader's `content`) that are not strings all throw deterministic labeled
  shape-drift errors instead of leaking a bare `SyntaxError`/`TypeError`,
  echoing a success status, or coercing silently. Non-2xx bodies are bounded
  at 2k characters before they are embedded in an error.
- **Z.AI payload budgets.** Search snippets truncate at 300 characters and
  reader content at 1M characters (Exa's snippet/fetch budgets — the GLM wire
  carries no size knob), so an oversized GLM response cannot flow unbounded
  into the `web_search` envelope, which has no truncate-then-spill defense.
  When the reader cap fires, a truncation marker is prepended to the content
  so it survives the orchestrator's inline `truncateHead` window: the inline
  result and the spill file both say the tail was dropped.
- **`/web-tools` Enter keeps an env-resolved key.** Selecting a provider whose
  key comes from an environment variable and pressing Enter on the empty key
  input now persists the provider switch without writing a config key —
  previously the flow aborted as "unchanged" even though the picker had
  marked the provider `(configured)`.
- **`web_fetch` HTML extraction is content-type case-insensitive.** A
  `Text/HTML` response is stripped to text exactly like `text/html`, matching
  the binary deny-list's case-insensitive match.

### Changed

- Sync guidance, site tagline, README and npm cover art to the twelve-provider
  roster (adds Z.AI tiles).
- `web_fetch` runs the text-only content-type guard after every dispatch tier
  (URL interceptor, native provider fetch, generic HTML fallback), not only
  the generic fallback; the binary deny-list matches case-insensitively
  (`Image/JPEG` rejects like `image/jpeg`).
- The `/web-tools` docs fanout rule now discovers count-bearing prose via a
  case-insensitive roster grep scoped to the roster-bearing trees, enumerates
  the name-bearing surfaces the grep cannot read (`docs/tools.md` provider
  lists, `docs/configuration.md` env-var table, `package.json` description and
  keywords, cover PNG — the re-rasterize stays a manual step), and treats the
  hard-coded test expectations as an edit surface. A new `docs/cover.test.ts`
  fails CI when `docs/cover.svg` drifts from the provider registry — tile
  count, tile labels in roster order, the aria-label/strip/footer count
  words, and a geometry check that every tile sits inside the panel and the
  viewBox (the 6×2 grid is full at twelve, so a 13th provider must re-lay out
  the SVG rather than append to it); it pins the PNG's rasterizer dimensions
  only.

### Fixed

- **`/web-tools` no longer drops the legacy top-level Brave key when saving a
  different provider.** The lazy migration only ran when Brave itself was the
  selection, while the legacy `apiKey` field was deleted on every save — so
  switching to another provider (including via the new env-key Enter path)
  silently removed the Brave credential. Every save now carries the legacy
  value into `apiKeys.brave` before the field is dropped; an existing
  `apiKeys.brave` still wins.
- **`/web-tools` re-reads the config right before writing it.** The save used
  to spread a snapshot taken before the awaited prompts, so a key another
  session stored while the prompt was open was overwritten. Only the fields
  the command owns (`provider`, `apiKeys[<selected>]`, the legacy migration)
  are layered on the fresh read.
- **`/web-tools` prompt and notify describe the credential that actually
  runs.** Environment keys win over config at read time, so when one is set
  the prompt leads with it (naming the variable) and the notify says it stays
  active even after a key is typed — previously both described the config
  key the runtime never consulted. The picker, `--show`, prompt and notify
  now name **which** variable resolved (`ZAI_CN_API_KEY` vs its
  `ZHIPUAI_API_KEY` fallback), not just a masked value.
- **Z.AI user cancel is no longer reported as vendor shape drift.** An
  `AbortError` raised while the 2xx body was still streaming was relabelled
  as `unexpected response body (expected JSON)` and persisted in the
  transcript as a vendor fault; it now propagates untouched, and genuine
  parse failures carry the underlying error as `cause`.
- **Z.AI truncation marker is part of the 1M budget, not on top of it**, and
  search results are sliced to the caller's clamped `maxResults` client-side
  (`count` is a request, not a contract). The missing-key error for `zai-cn`
  names the `ZHIPUAI_API_KEY` fallback as well.
- **`web_fetch` refuses redirects that land on a private address.** The
  generic HTTP tier re-runs the SSRF guard on the final URL after
  `redirect: "follow"`; a public URL that 302s to loopback/RFC1918/link-local
  is rejected before any body byte is read.

## [2.16.0] - 2026-11-26

## [2.15.0] - 2026-10-24

### Added

- **You.com reads `YDC_API_KEY` too.** That is the name You.com's own SDK and the LangChain, CrewAI and DSPy integrations use, so one exported key now works across tools. `YOUCOM_API_KEY` still comes first when both are set, so existing setups behave exactly as before. Thanks @brainsparker ([#90](https://github.com/juicesharp/rpiv-mono/pull/90)).

## [2.14.2] - 2026-10-23

## [2.14.1] - 2026-10-23

## [2.14.0] - 2026-10-23

## [2.13.10] - 2026-10-23

## [2.13.9] - 2026-10-17

### Changed

- Faster extension startup: relative imports now name the published `.ts` files instead of nonexistent `.js` targets, so Pi's loader (jiti) no longer runs fallback resolution for each of them on every launch. Runtime behavior is unchanged. Thanks @ry4nyu for #306, and @szastupov for #304.

## [2.13.8] - 2026-10-12

## [2.13.7] - 2026-10-12

### Fixed

- `web_search` no longer runs on an unconfigured provider the model picked itself. The `provider` parameter used to list every supported backend, so a model could pass `provider: "brave"` and override the provider chosen in `/web-tools`. It now lists only configured providers (a resolved API key, or an explicit base URL) plus the active one, the description names the default provider and its source, and saving in `/web-tools` refreshes the list without a restart (#204, #256).

## [2.13.6] - 2026-10-12

## [2.13.5] - 2026-10-12

## [2.13.4] - 2026-10-11

## [2.13.3] - 2026-10-11

## [2.13.2] - 2026-10-11

## [2.13.1] - 2026-10-11

## [2.13.0] - 2026-10-11

## [2.12.0] - 2026-09-30

### Fixed

- **`typebox` is declared as a `peerDependencies: "*"` entry, no longer a `dependencies` entry.** Pi provides `typebox` to extensions and aliases the bare specifier to its own bundled copy at load time, so the copy this manifest installed was dead weight at best and a second live instance at worst. Pi 0.99.1 warns at every startup about the old shape ("Host-provided extension packages must be declared in peerDependencies with a \"*\" range, not dependencies: typebox"); this clears it once the release is installed. Contributed in #282; reported in #266, #268, #272 and #277.

## [2.11.0] - 2026-09-21

## [2.10.1] - 2026-09-13

## [2.10.0] - 2026-09-12

## [2.9.0] - 2026-09-01

## [2.8.0] - 2026-08-29

## [2.7.1] - 2026-08-24

## [2.7.0] - 2026-08-21

## [2.6.4] - 2026-08-20

## [2.6.3] - 2026-08-20

## [2.6.2] - 2026-08-18

## [2.6.1] - 2026-08-17

### Added

- Package card cover on pi.dev: `package.json` now declares `pi.image` pointing at the package's `docs/cover.png`.

### Changed

- `readConfig` now degrades per field on a schema violation instead of returning an empty config: only the offending paths are dropped (schema-driven via `Value.Errors`), so one wrong-typed leaf — e.g. `guidance.web_search.description` after its enrollment in the shared `GuidanceFieldsSchema` — no longer wipes provider, API keys, base URLs, interceptors and guidance for the session (or on disk via the next `/web-tools` save). An empty config remains the floor when nothing salvageable is left; unknown-key pass-through is unchanged.

## [2.6.0] - 2026-08-15

## [2.5.2] - 2026-08-14

## [2.5.1] - 2026-08-14

## [2.5.0] - 2026-08-13

## [2.4.0] - 2026-08-03

## [2.3.1] - 2026-07-31

## [2.3.0] - 2026-07-31

## [2.2.0] - 2026-07-29

## [2.1.0] - 2026-07-23

### Changed
- README rewritten to follow the documentation standard shared across all packages.
- npm tarball now includes the versioned `docs/` reference and no longer ships cover or screenshot art.

## [2.0.0] - 2026-07-21

### Added
- Add optional `provider` parameter to `web_search` to target a different search backend for a single call without changing the saved provider.
- Add `WEB_SEARCH_PROVIDER` environment variable to pin the active search provider; a per-call override still takes precedence, and unknown names fail only when a search actually runs.
- Read configuration from `XDG_CONFIG_HOME` when set, falling back to the legacy `~/.config` location only when no config file exists at the new path.

### Fixed
- Raise the Exa fetch character limit to match the live API, so `web_fetch` now detects truncation and saves the full content to a recoverable temp file.
- Register tools correctly under installers that do not materialize peer dependencies.
- Exclude test files from the published package so standalone installs no longer fail on a missing private test dependency.

## [1.20.0] - 2026-06-15

### Fixed
- Jina search now handles the Search API returning `data` as a direct array (not just a `{ data: [...] }` envelope), so `web_search` no longer yields zero results against that response shape (#73).

## [1.19.1] - 2026-06-10

## [1.19.0] - 2026-06-09

## [1.18.2] - 2026-06-04

## [1.18.1] - 2026-06-04

## [1.18.0] - 2026-06-04

### Changed
- Drop Notes column from the providers table in the README.

## [1.17.1] - 2026-06-01

### Added
- **You.com search+fetch provider** — new `FullProvider` backed by You.com's Search API (`POST /v1/search`) and Contents API (`POST /v1/contents`). Returns native markdown with `contentType: "text/markdown"`. Configure via `YOUCOM_API_KEY` env var or `apiKeys.youcom` in `~/.config/rpiv-web-tools/config.json`. `web_fetch` uses the Contents API for clean markdown extraction (same path as Jina/Firecrawl).
- **Perplexity search provider** — search-only `SearchProvider` posting to `POST https://api.perplexity.ai/search` with `Authorization: Bearer $PERPLEXITY_API_KEY`. Configure via env var or `/web-tools` (paste the key from [docs.perplexity.ai](https://docs.perplexity.ai/)). `web_fetch` falls through to the shared raw-HTTP + htmlToText pipeline (same path as Brave/Serper/SearXNG). $5/1K requests, 50 RPS tier-independent rate limit. See README provider table.

## [1.17.0] - 2026-06-01

## [1.16.1] - 2026-05-30

## [1.16.0] - 2026-05-30

## [1.15.0] - 2026-05-28

### Added
- **GitHub URL interceptor** — `web_fetch` can route github.com URLs through `gh` / `git` for full repository content (file tree, README, file contents) instead of the rendered HTML page. **Off by default** to preserve existing behavior. Opt in via `"interceptors": { "github": true }` in `~/.config/rpiv-web-tools/config.json` (end-user) or `registerWebTools(pi, { interceptors: { github: true } })` (consumer extensions). Power-user object form available for tuning `maxRepoSizeMB` (default 350), `cloneTimeoutSeconds` (default 30), and `clonePath` (default `$TMPDIR/pi-github-repos`). See README §GitHub URL interceptor.
- `/web-tools --show` now reports URL interceptor state at the bottom of its output (enabled/disabled, masked `GITHUB_TOKEN`, `clonePath`, threshold).
- Programmatic `RegisterOptions` parameter: `registerWebTools(pi, { interceptors?: { github?: boolean } })`.
- New exports: `GitHubInterceptor`, `parseGitHubUrl`, `GitHubUrlInfo`, `GITHUB_TOKEN_ENV_VAR`, `resolveGitHubOptions`, `UrlInterceptor`, `FetchProvider`, `FullProvider`, `ProviderRole`.

### Changed
- **Provider role split.** `SearchProvider` is now search-only (no `fetch()` method). Providers with native fetch endpoints — Tavily, Exa, Jina, Firecrawl, Ollama — implement the new `FullProvider = SearchProvider & FetchProvider`; search-only providers — Brave, Serper, SearXNG — implement `SearchProvider`. `ProviderMeta.roles: ReadonlyArray<"search" | "fetch">` makes capability explicit.
- `web_fetch` dispatch is now three-way: URL interceptor chain → provider's native `fetch()` when present → shared `fetchViaGenericHtml` fallback. Brave/Serper/SearXNG previously each carried their own `fetch()` method that wrapped the shared pipeline; same observable behavior, single helper now.
- `createSearchProvider(name, creds)` return type widened from `SearchProvider` to `SearchProvider | FullProvider`. Narrow with `"fetch" in provider`.
- Config schema gained a top-level `interceptors` key. Existing config files keep working unchanged.

### Removed
- Per-provider `fetch()` methods on `BraveProvider`, `SerperProvider`, and `SearxngProvider`. The shared `fetchViaGenericHtml` helper in `providers/fetch-helpers.ts` is invoked by the orchestrator's fallback branch.

### Breaking / Upgrade Notes
- Consumers that imported `SearchProvider` and called `.fetch()` on it will get a TypeScript error. Migrate the type to `FullProvider` (Tavily/Exa/Jina/Firecrawl/Ollama users) or narrow generic code with `"fetch" in provider`.
- Consumers that called `new BraveProvider(key).fetch(...)`, `new SerperProvider(key).fetch(...)`, or `new SearxngProvider(...).fetch(...)` directly should use `fetchViaGenericHtml(url, raw, signal)` from `providers/fetch-helpers.ts` instead.
- No config migration required for existing users — released `provider` / `apiKeys` / `baseUrls` / `apiKey` (legacy) / `guidance` keys all behave unchanged.

## [1.14.7] - 2026-05-28

## [1.14.6] - 2026-05-28

## [1.14.5] - 2026-05-28

## [1.14.4] - 2026-05-28

## [1.14.3] - 2026-05-28

## [1.14.2] - 2026-05-28

## [1.14.1] - 2026-05-28

## [1.14.0] - 2026-05-28

### Added
- Ollama search provider supporting both local instances and cloud (ollama.com), with configurable base URL and optional API key.

### Changed
- `/web-search-config` command renamed to `/web-tools`.
- Cover artwork redesigned with all eight provider logos.

## [1.13.0] - 2026-05-25

## [1.12.0] - 2026-05-21

### Added
- New `searxng` search provider for self-hosted [SearXNG](https://docs.searxng.org/) instances. Configure via `SEARXNG_URL` env var or `baseUrls.searxng` in `~/.config/rpiv-web-tools/config.json` (defaults to `http://localhost:8080`); optional `SEARXNG_API_KEY` / `apiKeys.searxng` for instances behind a Bearer-auth proxy. `/web-search-config` prompts for the URL first, then the optional key. `web_fetch` reuses the shared HTTP + htmlToText pipeline (same path as Brave/Serper). A `403` response from the instance attaches an actionable hint that `json` likely needs to be enabled under `search.formats` in `settings.yml`.

### Changed
- **Breaking (provider factory):** `createSearchProvider(name, apiKey: string)` is now `createSearchProvider(name, creds: ProviderCredentials)` where `ProviderCredentials = { apiKey?: string; baseUrl?: string }`. The six hosted providers still receive their key transparently via `creds.apiKey`; direct downstream callers must update to the options-bag form. SearXNG uses the new `baseUrl` slot.
- README clarifies that the SSRF guard applies to URLs `web_fetch` retrieves, not to the SearXNG search endpoint (which intentionally supports loopback for self-hosted instances).
- README adds a Docker recipe for running SearXNG locally with persistent settings.

### Fixed
- Harden SearXNG provider against misconfigured URLs: reject non-HTTP schemes at construction, strip multiple trailing slashes, and surface a dedicated `401` hint for auth-proxy rejections.

### Breaking / Upgrade Notes
- `createSearchProvider(name, apiKey)` callers must update to `createSearchProvider(name, { apiKey, baseUrl })`.

## [1.11.0] - 2026-05-20

### Changed
- Relocate npm + MIT badges from the cover area to the License section in README.

## [1.10.2] - 2026-05-20

### Changed
- Refresh npm cover (`docs/cover.{svg,png}`): align with the unified card layout used across the `@juicesharp/rpiv-*` family and add a provider chip strip surfacing all six backends (Brave active, plus Tavily, Serper, Exa, Jina, Firecrawl) with the `/web-search-config` hint.

## [1.10.1] - 2026-05-19

## [1.10.0] - 2026-05-19

## [1.9.2] - 2026-05-19

## [1.9.1] - 2026-05-19

## [1.9.0] - 2026-05-18

## [1.8.3] - 2026-05-18

## [1.8.2] - 2026-05-17

## [1.8.1] - 2026-05-17

### Fixed
- `/web-search-config` now persists settings to disk before applying them in memory, preventing silent reverts on write failure.

## [1.8.0] - 2026-05-16

### Added
- Multi-provider web search with support for Tavily, Exa, Jina, and Firecrawl alongside Brave and Serper.
- `/web-search-config` shows the active provider first with a ✓ marker, marks configured providers, and preserves existing API keys on empty input.

### Changed
- Update README and npm metadata to document the six-provider search architecture.

### Fixed
- `/web-search-config` notifications and input titles now display clean provider labels.
- Reject loopback and private-network URLs to prevent SSRF via Brave/Serper raw fetch.
- Handle empty response bodies from Jina fetch correctly.

## [1.7.0] - 2026-05-15

## [1.6.1] - 2026-05-14

## [1.6.0] - 2026-05-14

## [1.5.2] - 2026-05-13

### Added
- Per-tool guidance overrides for `web_search` and `web_fetch` via `~/.config/rpiv-web-tools/config.json`.

### Changed
- README documents the nested guidance shape and `web_fetch` reach.

## [1.5.1] - 2026-05-13

## [1.5.0] - 2026-05-12

## [1.4.2] - 2026-05-11

## [1.4.1] - 2026-05-11

## [1.4.0] - 2026-05-10

## [1.3.1] - 2026-05-10

## [1.3.0] - 2026-05-08

## [1.2.1] - 2026-05-07

## [1.2.0] - 2026-05-07

## [1.1.5] - 2026-05-05

### Documentation
- README: documented the `web_search` and `web_fetch` tool schemas so consumers can see the parameter surface without reading the source.

## [1.1.4] - 2026-05-03

## [1.1.3] - 2026-05-03

## [1.1.2] - 2026-05-03

## [1.1.1] - 2026-05-03

## [1.1.0] - 2026-05-03

## [1.0.19] - 2026-05-03

## [1.0.18] - 2026-05-02

## [1.0.17] - 2026-05-02

## [1.0.16] - 2026-05-02

## [1.0.15] - 2026-05-02

## [1.0.14] - 2026-05-01

### Changed
- Cover redesigned as a macOS-style terminal-window screenshot demonstrating the extension's hero feature.

## [1.0.13] - 2026-05-01

### Added
- `docs/vertical-cover.{svg,png}` — portrait-orientation hero artwork (1280×800 canvas; PNG downscaled to 320×711).

### Changed
- Cover canvas extended from 1280×640 to 1280×800 with refreshed crop marks/footer.
- README hero swapped from `docs/cover.png` to `docs/vertical-cover.png`, rendered at `width="160"`. The `<a>` wrapper around the `<picture>` was removed so the image is no longer a clickable link to the package directory.

## [1.0.12] - 2026-05-01

### Added
- `docs/cover.png` — package hero (rasterized from `docs/cover.svg` via `rsvg-convert`, 1280×640).

### Changed
- README hero: open with a `<picture>`-wrapped `cover.png` above the shield badges so pi.dev's package-card image extractor picks the friendly artwork instead of the npm version shield. Existing `docs/config.jpg` screenshot retained below the description.

## [1.0.11] - 2026-04-30

### Changed
- README rewritten with a user-outcome opener ("Let the model search the web and read pages") and a new `## Features` section (Brave-backed search 1–10 results, raw/text fetch modes, large-page spillover to temp file, interactive `/web-search-config` setup writing chmod 0600 config). `package.json` `description` synced.

## [1.0.10] - 2026-04-30

## [1.0.9] - 2026-04-30

## [1.0.8] - 2026-04-29

## [1.0.7] - 2026-04-29

## [1.0.6] - 2026-04-29

## [1.0.5] - 2026-04-29

## [1.0.4] - 2026-04-28

## [1.0.3] - 2026-04-28

## [1.0.2] - 2026-04-28

## [1.0.1] - 2026-04-28

## [1.0.0] - 2026-04-28

## [0.13.0] - 2026-04-28

## [0.12.7] - 2026-04-26

## [0.12.6] - 2026-04-26

## [0.12.5] - 2026-04-24

## [0.12.4] - 2026-04-24

## [0.12.3] - 2026-04-24

## [0.12.2] - 2026-04-24

## [0.12.1] - 2026-04-24

## [0.12.0] - 2026-04-24

## [0.11.7] - 2026-04-23

## [0.11.6] - 2026-04-22

## [0.11.5] - 2026-04-22

## [0.11.4] - 2026-04-21

## [0.11.3] - 2026-04-21

## [0.11.2] - 2026-04-21

## [0.11.1] - 2026-04-20

## [0.11.0] - 2026-04-20

## [0.10.0] - 2026-04-20

## [0.9.1] - 2026-04-20

## [0.9.0] - 2026-04-19

## [0.8.3] - 2026-04-19

## [0.8.2] - 2026-04-19

## [0.8.1] - 2026-04-19

## [0.8.0] - 2026-04-19

## [0.7.0] - 2026-04-18

## [0.6.1] - 2026-04-18

## [0.6.0] — 2026-04-18

### Changed
- Consolidated into the `juicesharp/rpiv-mono` monorepo. Version aligned to the rpiv-pi family lockstep starting point. No runtime behavior change from `0.1.2`.
