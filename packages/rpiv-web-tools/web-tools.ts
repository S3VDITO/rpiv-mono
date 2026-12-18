/**
 * rpiv-web-tools — body
 *
 * Provides `web_search` and `web_fetch` tools backed by the pluggable search
 * providers registered in `providers/index.ts` (each implements
 * `SearchProvider`; the `FullProvider` subset also exposes `fetch()`), plus
 * the `/web-tools` slash command for provider and API key configuration.
 *
 * API key resolution precedence per provider (first wins):
 *   1. Per-provider environment variable (e.g. BRAVE_SEARCH_API_KEY, TAVILY_API_KEY)
 *   2. apiKeys[provider] field in ~/.config/rpiv-web-tools/config.json
 *   3. (Brave only, legacy) apiKey field in config.json
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationResult,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { validateGuidanceFields } from "@juicesharp/rpiv-config";
import { Type } from "typebox";
import { getConfigPath, readConfig, type WebToolsConfig, writeConfig } from "./providers/config.ts";
import { createSearchProvider } from "./providers/factory.ts";
import { assertTextContentType, fetchViaGenericHtml, parseAndAssertHttpUrl } from "./providers/fetch-helpers.ts";
import { PROVIDERS } from "./providers/index.ts";
import { GITHUB_TOKEN_ENV_VAR, getActiveGitHubInterceptor, getInterceptors } from "./providers/interceptors/index.ts";
import type { FetchResponse, FullProvider, ProviderMeta, SearchProvider, SearchResult } from "./providers/types.ts";

// ---------------------------------------------------------------------------
// Tunables and external surface
// ---------------------------------------------------------------------------

const MIN_SEARCH_RESULTS = 1;
const MAX_SEARCH_RESULTS = 10;
const DEFAULT_SEARCH_RESULTS = 5;

const SEARCH_RESULT_PREVIEW_LIMIT = 5;
const FETCH_PREVIEW_LINE_LIMIT = 15;
const API_KEY_MASK_VISIBLE_CHARS = 4;

const FETCH_TEMP_DIR_PREFIX = "rpiv-fetch-";
const FETCH_TEMP_FILE_NAME = "content.txt";

const CONFIG_PATH = getConfigPath();

const WEB_TOOLS_COMMAND_NAME = "web-tools";
const SHOW_FLAG = "--show";
const UNSET_LABEL = "(not set)";

const DEFAULT_PROVIDER_NAME = "brave";

// Brave is the only provider whose key was historically stored at the top
// level (config.apiKey) before the per-provider apiKeys map. The legacy
// field is auto-migrated to apiKeys.brave on the next save by
// /web-tools (the dispatch deletes apiKey from the saved object).
const LEGACY_TOP_LEVEL_KEY_PROVIDER = "brave";

// ---------------------------------------------------------------------------
// Config persistence — schema + reader/writer live in providers/config.ts.
// ---------------------------------------------------------------------------

const loadConfig = readConfig;
const saveConfig = writeConfig;

// ---------------------------------------------------------------------------
// Executor guidance — overrides + defaults
// ---------------------------------------------------------------------------

// validateGuidanceFields is now imported from @juicesharp/rpiv-config

export const DEFAULT_WEB_SEARCH_SNIPPET = "Search the web for up-to-date information";
export const DEFAULT_WEB_SEARCH_GUIDELINES: string[] = [
	"Use web_search for information beyond your training data — recent events, current library versions, live API documentation.",
	'Use the current year from "Current date:" in your context when searching for recent information or documentation.',
	'After answering using search results, include a "Sources:" section listing relevant URLs as markdown hyperlinks: [Title](URL). Never skip this.',
	"Domain filtering is supported to include or block specific websites.",
	"If no API key is configured, ask the user to run /web-tools before proceeding.",
];

export const DEFAULT_WEB_FETCH_SNIPPET = "Fetch and read content from a specific URL";
export const DEFAULT_WEB_FETCH_GUIDELINES: string[] = [
	"Use web_fetch to read the full content of a specific URL — documentation pages, blog posts, API references found via web_search.",
	"web_fetch is complementary to web_search: search finds URLs, fetch reads them.",
	'After answering using fetched content, include a "Sources:" section with a markdown hyperlink to the fetched URL.',
	"Large responses are truncated and spilled to a temp file — the temp path is reported in the result details.",
];

// ---------------------------------------------------------------------------
// API key resolution + masking
// ---------------------------------------------------------------------------

/** The provider's key from the environment: `envVar`, else `fallbackEnvVar`.
 * Carries WHICH variable matched — the picker marker, `--show`, and the
 * `/web-tools` prompt all owe the user the name, not just a masked value
 * (a `ZHIPUAI_API_KEY` set by another tool for another purpose looks
 * identical to a deliberate `ZAI_CN_API_KEY` once masked). */
interface EnvApiKey {
	value: string;
	source: string;
}

function envApiKey(meta: ProviderMeta): EnvApiKey | undefined {
	for (const name of [meta.envVar, meta.fallbackEnvVar]) {
		const value = name ? process.env[name]?.trim() : undefined;
		if (name && value) return { value, source: name };
	}
	return undefined;
}

function resolveProviderApiKey(providerName: string, config: WebToolsConfig): string | undefined {
	const meta = PROVIDERS.find((p) => p.name === providerName);
	if (!meta) return undefined;

	const envKey = envApiKey(meta);
	if (envKey) return envKey.value;

	const configKey = config.apiKeys?.[providerName]?.trim();
	if (configKey) return configKey;

	if (providerName === LEGACY_TOP_LEVEL_KEY_PROVIDER) {
		return config.apiKey?.trim() || undefined;
	}

	return undefined;
}

// Lazy migration of the pre-multi-provider config shape. The top-level
// `apiKey` is Brave's: resolveProviderApiKey honours it as Brave's last
// fallback, so it must survive EVERY save — including a save for a different
// provider whose env-resolved key leaves nothing to write under
// apiKeys[<selected>]. The delete used to run unconditionally while the
// migration only happened when Brave itself was the selection, so switching
// away from Brave on the legacy shape dropped the credential. An existing
// apiKeys.brave wins over the legacy value, mirroring the read-side order.
function migrateLegacyApiKey(config: WebToolsConfig): WebToolsConfig {
	const legacy = config.apiKey?.trim();
	if (!legacy) return config;
	const { apiKey: _legacy, ...rest } = config;
	return {
		...rest,
		apiKeys: {
			...rest.apiKeys,
			[LEGACY_TOP_LEVEL_KEY_PROVIDER]: rest.apiKeys?.[LEGACY_TOP_LEVEL_KEY_PROVIDER] ?? legacy,
		},
	};
}

// Generic per-provider base-URL resolution: env → config.baseUrls[name] →
// meta.defaultBaseUrl → "". Providers without baseUrlEnvVar (hosted ones)
// short-circuit to "". The orchestrator only calls this for providers that
// declare baseUrlEnvVar, so the empty-string fallback is a safety net rather
// than a runtime path.
function resolveProviderBaseUrl(meta: ProviderMeta, config: WebToolsConfig): string {
	if (!meta.baseUrlEnvVar) return "";
	const envUrl = process.env[meta.baseUrlEnvVar]?.trim();
	if (envUrl) return envUrl;
	const configUrl = config.baseUrls?.[meta.name]?.trim();
	if (configUrl) return configUrl;
	return meta.defaultBaseUrl ?? "";
}

// Known provider names — derived once from PROVIDERS so validation and error
// messages stay in sync when a provider is added or removed.
const KNOWN_PROVIDER_NAMES = PROVIDERS.map((p) => p.name) as readonly string[];

// "Configured" = usable without further setup: a hosted provider with a
// resolved API key, or a self-hosted one with an explicit base URL (env or
// config). The bare default URL doesn't count — it's just a hint that the user
// hasn't touched the setting yet. Shared by the /web-tools picker markers and
// the model-visible `web_search` provider enum.
function isProviderConfigured(meta: ProviderMeta, config: WebToolsConfig): boolean {
	if (meta.baseUrlEnvVar) {
		return Boolean(process.env[meta.baseUrlEnvVar]?.trim() || config.baseUrls?.[meta.name]?.trim());
	}
	return resolveProviderApiKey(meta.name, config) !== undefined;
}

function getVisibleProviderNames(config: WebToolsConfig): {
	active: { name: string; source: "env" | "config" | "default" };
	names: string[];
} {
	const active = resolveActiveProviderName(config);
	const configured = PROVIDERS.filter((meta) => isProviderConfigured(meta, config)).map((meta) => meta.name);
	const names = configured.filter((name) => name !== active.name);
	if (KNOWN_PROVIDER_NAMES.includes(active.name)) names.unshift(active.name);
	if (names.length === 0) names.push(DEFAULT_PROVIDER_NAME);
	return { active, names };
}

function providerSelectionDescription(names: readonly string[], active: { name: string; source: string }): string {
	return (
		"Search provider to use for this call only, overriding the active provider set via /web-tools. " +
		`Configured providers: ${names.join(", ")}. Default provider: ${active.name} (source: ${active.source}). ` +
		"Omit to use the configured active provider. The named provider must have its API key/URL configured or the call throws."
	);
}

// Uniform "unknown provider" error for both the per-call override path and the
// WEB_SEARCH_PROVIDER env path so misconfiguration surfaces the same shape.
function assertKnownProvider(name: string): void {
	if (!KNOWN_PROVIDER_NAMES.includes(name)) {
		throw new Error(`Unknown web_search provider: "${name}". Valid providers: ${KNOWN_PROVIDER_NAMES.join(", ")}.`);
	}
}

// Active-provider resolution for display + selection surfaces (env over config
// over default). Returns the raw name + its source — does NOT validate. A bogus
// WEB_SEARCH_PROVIDER renders in --show/picker (honest display) and only throws
// on the next web_search, via instantiateProvider's assertKnownProvider.
function resolveActiveProviderName(config: WebToolsConfig): {
	name: string;
	source: "env" | "config" | "default";
} {
	const envProvider = process.env.WEB_SEARCH_PROVIDER?.trim();
	if (envProvider) return { name: envProvider, source: "env" };
	if (config.provider) return { name: config.provider, source: "config" };
	return { name: DEFAULT_PROVIDER_NAME, source: "default" };
}

// Centralized instantiation: resolve provider name + creds, build via the
// factory. Called by both registerWebSearchTool and registerWebFetchTool.
//
// `override` lets a single tool call target a different provider than the
// active one without mutating persisted state. Resolution (4-tier, first wins):
//   providerName = override ?? WEB_SEARCH_PROVIDER ?? config.provider ?? DEFAULT_PROVIDER_NAME
//   1. override (per-call `provider` param) — validated against PROVIDERS;
//      unknown names throw so callers can detect misconfiguration.
//   2. WEB_SEARCH_PROVIDER env var — validated like the override, but ONLY
//      when it is the resolving tier: an override wins without consulting
//      (or validating) the env, so a bogus env var cannot defeat a valid
//      per-call override. Lets an operator pin a backend without editing
//      config.json.
//   3. config.provider (the /web-tools-selected default)
//   4. DEFAULT_PROVIDER_NAME ("brave")
// Key/baseURL resolution always reads from env/config under the resolved
// provider name, so an override/env pin still needs its own credentials.
function instantiateProvider(
	config: WebToolsConfig,
	override?: string,
): {
	providerName: string;
	provider: SearchProvider | FullProvider;
} {
	let providerName: string;
	if (override !== undefined) {
		assertKnownProvider(override);
		providerName = override;
	} else {
		// Single env read via the shared resolver (one snapshot — no double
		// read), validated only when env actually won the resolution.
		const active = resolveActiveProviderName(config);
		if (active.source === "env") assertKnownProvider(active.name);
		providerName = active.name;
	}
	const apiKey = resolveProviderApiKey(providerName, config);
	const meta = PROVIDERS.find((p) => p.name === providerName);
	const baseUrl = meta?.baseUrlEnvVar ? resolveProviderBaseUrl(meta, config) : undefined;
	const provider = createSearchProvider(providerName, { apiKey: apiKey ?? "", baseUrl });
	return { providerName, provider };
}

function maskApiKey(key: string | undefined): string {
	if (!key) return UNSET_LABEL;
	const head = key.slice(0, API_KEY_MASK_VISIBLE_CHARS);
	const tail = key.slice(-API_KEY_MASK_VISIBLE_CHARS);
	return `${head}...${tail}`;
}

function clampSearchResultCount(requested: number | undefined): number {
	const value = requested ?? DEFAULT_SEARCH_RESULTS;
	return Math.min(Math.max(value, MIN_SEARCH_RESULTS), MAX_SEARCH_RESULTS);
}

// ---------------------------------------------------------------------------
// web_fetch helpers
// ---------------------------------------------------------------------------

interface FetchDetails {
	url: string;
	title?: string;
	contentType?: string;
	contentLength?: number;
	truncation?: TruncationResult;
	fullOutputPath?: string;
}

async function spillFullContentToTempFile(content: string): Promise<string> {
	const tempDir = await mkdtemp(join(tmpdir(), FETCH_TEMP_DIR_PREFIX));
	const tempFile = join(tempDir, FETCH_TEMP_FILE_NAME);
	await writeFile(tempFile, content, "utf8");
	return tempFile;
}

function formatTruncationFooter(truncation: TruncationResult, tempFile: string): string {
	const truncatedLines = truncation.totalLines - truncation.outputLines;
	const truncatedBytes = truncation.totalBytes - truncation.outputBytes;
	return (
		`\n\n[Content truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines` +
		` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).` +
		` ${truncatedLines} lines (${formatSize(truncatedBytes)}) omitted.` +
		` Full content saved to: ${tempFile}]`
	);
}

function formatFetchHeader(url: string, title: string | undefined, contentType: string): string {
	const lines = [`**Fetched:** ${url}`];
	if (title) lines.push(`**Title:** ${title}`);
	if (contentType) lines.push(`**Content-Type:** ${contentType}`);
	return `${lines.join("\n")}\n\n`;
}

// ---------------------------------------------------------------------------
// web_search result rendering
// ---------------------------------------------------------------------------

function formatSearchResultsBody(response: { query: string; results: SearchResult[] }): string {
	let text = `**Search results for "${response.query}":**\n\n`;
	response.results.forEach((r, i) => {
		text += `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.snippet}\n\n`;
	});
	return text.trimEnd();
}

function buildEmptyResultsEnvelope(query: string, providerName: string) {
	return {
		content: [{ type: "text" as const, text: `No results found for "${query}".` }],
		details: { query, backend: providerName, resultCount: 0 },
	};
}

// ---------------------------------------------------------------------------
// Tool registrars
// ---------------------------------------------------------------------------

export function registerWebSearchTool(pi: ExtensionAPI): void {
	const config = loadConfig();
	const guidance = validateGuidanceFields(config.guidance?.web_search);
	const visibleProviders = getVisibleProviderNames(config);

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web for information. Returns a list of results with titles, URLs, and snippets. Use when you need current information not in your training data.",
		promptSnippet: guidance.promptSnippet ?? DEFAULT_WEB_SEARCH_SNIPPET,
		promptGuidelines: guidance.promptGuidelines ?? DEFAULT_WEB_SEARCH_GUIDELINES,
		parameters: Type.Object({
			query: Type.String({
				description: "The search query. Be specific and use natural language.",
			}),
			max_results: Type.Optional(
				Type.Number({
					description: `Maximum number of results to return (${MIN_SEARCH_RESULTS}-${MAX_SEARCH_RESULTS}). Default: ${DEFAULT_SEARCH_RESULTS}.`,
					default: DEFAULT_SEARCH_RESULTS,
					minimum: MIN_SEARCH_RESULTS,
					maximum: MAX_SEARCH_RESULTS,
				}),
			),
			provider: Type.Optional(
				Type.Union(
					visibleProviders.names.map((name) => Type.Literal(name)),
					{ description: providerSelectionDescription(visibleProviders.names, visibleProviders.active) },
				),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const maxResults = clampSearchResultCount(params.max_results);
			const config = loadConfig();
			const { providerName, provider } = instantiateProvider(config, params.provider);

			onUpdate?.({
				content: [{ type: "text", text: `Searching ${provider.label} for: "${params.query}"...` }],
				details: { query: params.query, backend: providerName, resultCount: 0 },
			});

			const response = await provider.search(params.query, maxResults, signal);

			if (response.results.length === 0) {
				return buildEmptyResultsEnvelope(params.query, providerName);
			}

			return {
				content: [{ type: "text", text: formatSearchResultsBody(response) }],
				details: {
					query: params.query,
					backend: providerName,
					resultCount: response.results.length,
					results: response.results,
				},
			};
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("WebSearch "));
			text += theme.fg("accent", `"${args.query}"`);
			if (args.provider) {
				text += theme.fg("dim", ` via ${args.provider}`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			if (isPartial) {
				return new Text(theme.fg("warning", "Searching..."), 0, 0);
			}
			const details = result.details as { resultCount?: number; results?: SearchResult[] };
			const count = details?.resultCount ?? 0;
			let text = theme.fg("success", `✓ ${count} result${count !== 1 ? "s" : ""}`);
			if (expanded && details?.results) {
				text += renderSearchResultsPreview(details.results, theme);
			}
			return new Text(text, 0, 0);
		},
	});
}

function renderSearchResultsPreview(results: SearchResult[], theme: Theme): string {
	let text = "";
	for (const r of results.slice(0, SEARCH_RESULT_PREVIEW_LIMIT)) {
		text += `\n  ${theme.fg("dim", `• ${r.title}`)}`;
	}
	if (results.length > SEARCH_RESULT_PREVIEW_LIMIT) {
		text += `\n  ${theme.fg("dim", `... and ${results.length - SEARCH_RESULT_PREVIEW_LIMIT} more`)}`;
	}
	return text;
}

export function registerWebFetchTool(pi: ExtensionAPI): void {
	const guidance = validateGuidanceFields(loadConfig().guidance?.web_fetch);

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch the content of a specific URL. Returns text content for HTML pages (tags stripped), raw text for plain text or JSON. Supports http and https only. Content is truncated to avoid overwhelming the context window.",
		promptSnippet: guidance.promptSnippet ?? DEFAULT_WEB_FETCH_SNIPPET,
		promptGuidelines: guidance.promptGuidelines ?? DEFAULT_WEB_FETCH_GUIDELINES,
		parameters: Type.Object({
			url: Type.String({
				description: "The URL to fetch. Must be http or https.",
			}),
			raw: Type.Optional(
				Type.Boolean({
					description: "If true, return the raw HTML instead of extracted text. Default: false.",
					default: false,
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const { url, raw = false } = params;
			parseAndAssertHttpUrl(url);

			onUpdate?.({
				content: [{ type: "text", text: `Fetching: ${url}...` }],
				details: { url } as FetchDetails,
			});

			const config = loadConfig();
			const { provider } = instantiateProvider(config);

			// Three-way capability dispatch:
			//   1. URL interceptors (currently just GitHub) — opt-in URL specialists
			//      that handle their own host pattern. Cheap-reject to null for
			//      unrelated URLs; empty chain (interceptor disabled) is a no-op.
			//   2. Provider's native fetch — full providers
			//      (`SearchProvider & FetchProvider`) have vendor endpoints worth
			//      using.
			//   3. Generic HTML fallback — for search-only providers (implementing
			//      `SearchProvider` only) or any provider that doesn't carry a
			//      `fetch` method.
			let fetchResponse: FetchResponse | undefined;
			for (const interceptor of getInterceptors()) {
				const r = await interceptor.intercept(url, { raw, signal });
				if (r) {
					fetchResponse = r;
					break;
				}
			}
			if (!fetchResponse && "fetch" in provider) {
				fetchResponse = await provider.fetch(url, raw, signal);
			}
			if (!fetchResponse) {
				fetchResponse = await fetchViaGenericHtml(url, raw, signal);
			}
			// Post-dispatch text guard: tiers 1-2 (interceptor / native fetch) bypass fetchViaGenericHtml's in-helper check, so the deny-list must run here too.
			// Deny-list-only by contract — absence is NOT rejection: a missing/empty contentType passes (`?? ""`). Tier-3 upstreams
			// legitimately omit the header, and non-HTML non-binary types (application/json, application/xml) flow through
			// fetchViaGenericHtml, so an allow-list at this all-tiers chokepoint would regress them. Every in-tree tier-1/2 producer
			// hard-codes a text/* type (providers/interceptors/github.ts, providers/*.ts). Pinned by the header-less test in index.test.ts.
			assertTextContentType(fetchResponse.contentType ?? "");
			const { text: bodyText, title, contentType, contentLength } = fetchResponse;

			const truncation = truncateHead(bodyText, {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});

			const details: FetchDetails = {
				url,
				title,
				contentType,
				contentLength,
			};

			let output = truncation.content;
			if (truncation.truncated) {
				const tempFile = await spillFullContentToTempFile(bodyText);
				details.truncation = truncation;
				details.fullOutputPath = tempFile;
				output += formatTruncationFooter(truncation, tempFile);
			}

			return {
				content: [{ type: "text", text: formatFetchHeader(url, title, contentType ?? "") + output }],
				details,
			};
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("WebFetch "));
			text += theme.fg("accent", args.url);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			if (isPartial) {
				return new Text(theme.fg("warning", "Fetching..."), 0, 0);
			}
			const details = result.details as FetchDetails | undefined;
			let text = theme.fg("success", "✓ Fetched");
			if (details?.title) text += theme.fg("muted", `: ${details.title}`);
			if (details?.truncation?.truncated) text += theme.fg("warning", " (truncated)");
			if (expanded) {
				const content = result.content[0];
				if (content?.type === "text") {
					text += renderFetchedContentPreview(content.text, theme);
				}
			}
			return new Text(text, 0, 0);
		},
	});
}

function renderFetchedContentPreview(content: string, theme: Theme): string {
	const lines = content.split("\n");
	const visible = lines.slice(0, FETCH_PREVIEW_LINE_LIMIT);
	let text = "";
	for (const line of visible) {
		text += `\n  ${theme.fg("dim", line)}`;
	}
	if (lines.length > FETCH_PREVIEW_LINE_LIMIT) {
		text += `\n  ${theme.fg("muted", "... (use read tool to see full content)")}`;
	}
	return text;
}

// ---------------------------------------------------------------------------
// /web-tools command
// ---------------------------------------------------------------------------

function formatShowConfigMessage(current: WebToolsConfig): string {
	const lines = ["Web search config:", `  config file: ${CONFIG_PATH}`];

	const { name: providerName, source: providerSource } = resolveActiveProviderName(current);
	lines.push(`  active provider: ${providerName} (source: ${providerSource})`);

	for (const meta of PROVIDERS) {
		const envKey = envApiKey(meta);
		const configKey = current.apiKeys?.[meta.name]?.trim();
		const legacyKey = meta.name === LEGACY_TOP_LEVEL_KEY_PROVIDER ? current.apiKey?.trim() : undefined;
		const resolved = envKey?.value ?? configKey ?? legacyKey;
		// Name the variable that resolved: `ZAI_CN_API_KEY` and its
		// `ZHIPUAI_API_KEY` fallback are indistinguishable once masked.
		const envPart = envKey ? `${envKey.source}=${maskApiKey(envKey.value)}` : UNSET_LABEL;
		lines.push(
			`  ${meta.name}: ${maskApiKey(resolved)} (env: ${envPart}, config: ${maskApiKey(configKey ?? legacyKey)})`,
		);
	}

	// One URL line per provider that declares baseUrlEnvVar. Today this is
	// only SearXNG, but a second self-hosted provider lands without touching
	// this loop.
	for (const meta of PROVIDERS) {
		if (!meta.baseUrlEnvVar) continue;
		const envUrl = process.env[meta.baseUrlEnvVar]?.trim();
		const configUrl = current.baseUrls?.[meta.name]?.trim();
		const resolvedUrl = envUrl || configUrl || meta.defaultBaseUrl || "";
		const urlSource = envUrl ? "env" : configUrl ? "config" : "default";
		lines.push(`  ${meta.name} url: ${resolvedUrl} (source: ${urlSource})`);
	}

	lines.push("");
	lines.push("URL interceptors:");
	const githubInterceptor = getActiveGitHubInterceptor();
	if (githubInterceptor) {
		const opts = githubInterceptor.resolvedOptions;
		const token = process.env[GITHUB_TOKEN_ENV_VAR]?.trim();
		lines.push(
			`  github: enabled (${GITHUB_TOKEN_ENV_VAR}: ${maskApiKey(token)}, maxRepoSizeMB: ${opts.maxRepoSizeMB}, clonePath: ${opts.clonePath})`,
		);
	} else {
		lines.push("  github: disabled");
		lines.push('  ↳ enable:  add  "interceptors": { "github": true }   to config.json');
		lines.push('  ↳ disable: set  "interceptors": { "github": false }  to override a consumer-enabled default');
	}

	return lines.join("\n");
}

// The `web_search` provider enum is built from the config at registration, so a
// saved /web-tools change re-registers the tool: Pi replaces a re-registered
// tool's definition, and without the refresh the model would keep seeing the
// pre-change providers (and default) until the next restart (#204).
function refreshWebSearchSchema(pi: ExtensionAPI): void {
	registerWebSearchTool(pi);
}

export function registerWebSearchConfigCommand(pi: ExtensionAPI): void {
	pi.registerCommand(WEB_TOOLS_COMMAND_NAME, {
		description: "Configure the search provider and API key used by web_search",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui?.notify?.(`/${WEB_TOOLS_COMMAND_NAME} requires interactive mode`, "error");
				return;
			}

			const current = loadConfig();

			if (typeof args === "string" && args.includes(SHOW_FLAG)) {
				ctx.ui.notify(formatShowConfigMessage(current), "info");
				return;
			}

			const activeProvider = resolveActiveProviderName(current).name;
			const orderedMetas = [
				...PROVIDERS.filter((p) => p.name === activeProvider),
				...PROVIDERS.filter((p) => p.name !== activeProvider),
			];
			const hasKey = (p: ProviderMeta) => isProviderConfigured(p, current);
			const labelOf = (p: (typeof PROVIDERS)[number]) => {
				const markers: string[] = [];
				if (p.name === activeProvider) markers.push("✓");
				if (hasKey(p)) markers.push("(configured)");
				return markers.length > 0 ? `${p.label} ${markers.join(" ")}` : p.label;
			};

			const selectedLabel = await ctx.ui.select("Search provider", orderedMetas.map(labelOf), {});
			if (selectedLabel === undefined || selectedLabel === null) {
				ctx.ui.notify("Web search config unchanged", "info");
				return;
			}

			// Match by prefix on the original provider label — robust to any marker
			// suffix (✓, (configured), or any future additions to labelOf above).
			const selectedMeta = PROVIDERS.find(
				(p) => selectedLabel === p.label || selectedLabel.startsWith(`${p.label} `),
			);
			if (!selectedMeta) {
				ctx.ui.notify("Web search config unchanged", "info");
				return;
			}
			const selectedProvider = selectedMeta.name;

			// Providers that declare a `configure` callback own their prompt flow
			// (e.g. SearXNG: URL prompt then optional Bearer key). The orchestrator
			// dispatches generically and owns persistence + notifications.
			if (selectedMeta.configure) {
				const result = await selectedMeta.configure(ctx.ui, {
					baseUrl: current.baseUrls?.[selectedProvider],
					apiKey: current.apiKeys?.[selectedProvider],
				});
				if (!result) {
					ctx.ui.notify("Web search config unchanged", "info");
					return;
				}
				// Re-read right before the write: `current` is a snapshot taken before
				// the awaited prompts, and saveJsonConfig overwrites the whole file —
				// spreading a stale snapshot would silently drop anything a second
				// session saved in the meantime.
				const fresh = loadConfig();
				const toSave = migrateLegacyApiKey({
					...fresh,
					provider: selectedProvider,
					...(result.baseUrl !== undefined && {
						baseUrls: { ...fresh.baseUrls, [selectedProvider]: result.baseUrl },
					}),
					...(result.apiKey ? { apiKeys: { ...fresh.apiKeys, [selectedProvider]: result.apiKey } } : {}),
				});
				if (!saveConfig(toSave)) {
					ctx.ui.notify(
						`Failed to save ${selectedMeta.label} config to ${CONFIG_PATH} — disk write failed`,
						"error",
					);
					return;
				}
				refreshWebSearchSchema(pi);
				ctx.ui.notify(
					result.baseUrl
						? `Saved ${selectedMeta.label} config (url: ${result.baseUrl}) to ${CONFIG_PATH}`
						: `Saved ${selectedMeta.label} config to ${CONFIG_PATH}`,
					"info",
				);
				return;
			}

			const existingKey =
				current.apiKeys?.[selectedProvider] ??
				(selectedProvider === LEGACY_TOP_LEVEL_KEY_PROVIDER ? current.apiKey : undefined);
			// An env-resolved key is real configuration too — the picker already marks
			// the provider "(configured)" on its strength — so Enter must be able to
			// keep one. It is also the credential that RUNS: resolveProviderApiKey
			// returns the env key before ever consulting apiKeys, so the prompt leads
			// with it (the read side's order) and never advertises a typed key as the
			// one that will be used while the variable is set.
			const envKey = envApiKey(selectedMeta);
			const input = await ctx.ui.input(
				`${selectedMeta.label} API key`,
				envKey
					? `${envKey.source} is set (${maskApiKey(envKey.value)}) and takes priority at runtime. Press Enter to keep using it, or type a key to store in config for when ${envKey.source} is unset`
					: existingKey
						? `Press Enter to keep current (${maskApiKey(existingKey)}), or type new key`
						: "...",
			);

			if (input === undefined || input === null) {
				ctx.ui.notify("Web search config unchanged", "info");
				return;
			}

			const trimmed = input.trim();
			// Re-read right before the write: `current` is a snapshot taken before
			// two awaited prompts, and saveJsonConfig overwrites the whole file —
			// spreading a stale snapshot would silently drop anything a second
			// session saved in the meantime. Only the fields this command owns
			// (provider, apiKeys[<selected>]) are layered on the fresh read, so a
			// key another session stored for this provider is kept, not clobbered.
			const fresh = loadConfig();
			const freshExistingKey =
				fresh.apiKeys?.[selectedProvider] ??
				(selectedProvider === LEGACY_TOP_LEVEL_KEY_PROVIDER ? fresh.apiKey : undefined);
			const keyToWrite = trimmed || freshExistingKey;
			if (!keyToWrite && !envKey) {
				ctx.ui.notify("Web search config unchanged", "info");
				return;
			}

			const toSave = migrateLegacyApiKey({
				...fresh,
				provider: selectedProvider,
				...(keyToWrite && { apiKeys: { ...fresh.apiKeys, [selectedProvider]: keyToWrite } }),
			});
			if (!saveConfig(toSave)) {
				// Don't lie about persistence — a "Saved …" message followed by an
				// auth error on the next web_search would point the user at the
				// wrong surface (vendor) instead of the actual cause (disk write).
				ctx.ui.notify(
					`Failed to save ${selectedMeta.label} API key to ${CONFIG_PATH} — disk write failed`,
					"error",
				);
				return;
			}
			refreshWebSearchSchema(pi);
			// The notify names the credential that will actually run: when an env
			// key is set it stays active even after a key is typed, so a bare
			// "Saved" would describe a key the runtime never reads.
			ctx.ui.notify(
				trimmed
					? `Saved ${selectedMeta.label} API key to ${CONFIG_PATH}${
							envKey
								? `; ${envKey.source} (${maskApiKey(envKey.value)}) stays the active credential until it is unset`
								: ""
						}`
					: `Active provider set to ${selectedMeta.label}; ${
							envKey
								? `using ${maskApiKey(envKey.value)} from the environment (${envKey.source})${
										keyToWrite ? "; existing config key kept for when it is unset" : ""
									}`
								: "existing key kept"
						}`,
				"info",
			);
		},
	});
}
