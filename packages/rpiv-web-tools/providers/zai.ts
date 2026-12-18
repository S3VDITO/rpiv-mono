import type { FetchResponse, FullProvider, SearchProvider, SearchResponse, SearchResult } from "./types.ts";

const ZAI_GLOBAL_HOST = "https://api.z.ai/api";
const ZAI_GLOBAL_SEARCH_ENGINE = "search-prime";
const ZAI_SEARCH_PATH = "/paas/v4/web_search";
const ZAI_READER_PATH = "/paas/v4/reader";
const ZAI_CN_HOST = "https://open.bigmodel.cn/api";
const ZAI_CN_SEARCH_ENGINE = "search_pro";

// Producer-side payload budgets, mirroring exa.ts. The GLM wire carries no
// per-row/per-page size knob, so both caps are applied client-side during
// boundary normalization:
//   - search snippets at 300 chars (Exa's EXA_MAX_SNIPPET_CHARACTERS budget) —
//     the web_search envelope has no truncate-then-spill defense, so bounding
//     happens here;
//   - reader content at 1M chars (Exa's EXA_MAX_FETCH_CHARACTERS budget) —
//     above the orchestrator's DEFAULT_MAX_BYTES, so web_fetch's
//     truncate-then-spill path still handles presentation; when the cap
//     actually fires, zaiBoundedReaderText prepends a truncation marker — at
//     the head, the only part truncateHead keeps inline — so both the inline
//     result and the spill file say the tail was dropped, and the
//     orchestrator's "full content" footer cannot overpromise what they hold.
const ZAI_MAX_SNIPPET_CHARACTERS = 300;
const ZAI_MAX_FETCH_CHARACTERS = 1_000_000;

export const ZAI_API_KEY_ENV_VAR = "ZAI_API_KEY";
export const ZAI_PROVIDER_META = {
	name: "zai",
	label: "Z.AI (GLM)",
	envVar: ZAI_API_KEY_ENV_VAR,
	roles: ["search", "fetch"] as const,
} as const;

export const ZAI_CN_API_KEY_ENV_VAR = "ZAI_CN_API_KEY";
// The official zhipuai SDK documents ZHIPUAI_API_KEY as the default env var
// for exactly these open.bigmodel.cn credentials; read as a fallback when
// ZAI_CN_API_KEY is unset (same chain as You.com's YDC_API_KEY).
export const ZAI_CN_FALLBACK_ENV_VAR = "ZHIPUAI_API_KEY";
export const ZAI_CN_PROVIDER_META = {
	name: "zai-cn",
	label: "Z.AI (GLM, CN)",
	envVar: ZAI_CN_API_KEY_ENV_VAR,
	fallbackEnvVar: ZAI_CN_FALLBACK_ENV_VAR,
	roles: ["search"] as const,
} as const;

// Wire fields are `unknown` until the boundary normalizers prove them strings —
// the static type must not vouch for the vendor's shape.
interface ZaiRawSearchResult {
	title?: unknown;
	link?: unknown;
	content?: unknown;
}

interface ZaiSearchResponse {
	id?: string;
	created?: number;
	search_result?: ZaiRawSearchResult[];
}

interface ZaiReaderResult {
	content?: unknown;
	title?: unknown;
}

interface ZaiReaderResponse {
	reader_result?: ZaiReaderResult;
}

function isOptionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

function normalizeZaiResults(results: ZaiRawSearchResult[], label: string): SearchResult[] {
	return results.map((r) => {
		// The caller's Array.isArray guard proves the container only — vendor
		// shape drift can still deliver null/primitive rows, and a bare TypeError
		// from the deref below would bypass the labeled strict-envelope error.
		if (typeof r !== "object" || r === null || Array.isArray(r)) {
			throw new Error(`${label} Search API error: unexpected search_result row shape (expected objects)`);
		}
		// Same strictness one level down: a non-string field either throws a bare
		// TypeError on `.slice` (number) or coerces silently into the string-typed
		// SearchResult envelope (array, object).
		if (!isOptionalString(r.title) || !isOptionalString(r.link) || !isOptionalString(r.content)) {
			throw new Error(
				`${label} Search API error: unexpected search_result row shape (expected string title/link/content)`,
			);
		}
		return {
			title: r.title ?? "",
			url: r.link ?? "",
			snippet: (r.content ?? "").slice(0, ZAI_MAX_SNIPPET_CHARACTERS),
		};
	});
}

// Non-2xx bodies are diagnostics, not content: vendor error pages can be
// arbitrarily large HTML, and the strict-envelope branch already documents
// embedding large payloads in errors as a defect class — bound the tail
// before it reaches a thrown Error.
const ZAI_MAX_ERROR_BODY_CHARACTERS = 2_000;

function boundedErrorBody(text: string): string {
	return text.length > ZAI_MAX_ERROR_BODY_CHARACTERS
		? `${text.slice(0, ZAI_MAX_ERROR_BODY_CHARACTERS)}...[error body truncated]`
		: text;
}

// A 2xx body that is not JSON would surface as a bare SyntaxError from
// res.json() — route it through the same labeled strict-envelope error as the
// shape checks at the call sites so the defect names its source.
async function parseJsonOrThrow<T>(res: Response, errorPrefix: string, signal?: AbortSignal): Promise<T> {
	try {
		return (await res.json()) as T;
	} catch (error) {
		// A user cancel surfaces here too: the forwarded signal aborts the body
		// read after the headers have already passed res.ok. Relabelling that as
		// a vendor shape-drift fault would persist a user action in the transcript
		// as the vendor's defect — let the abort propagate untouched.
		if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
		throw new Error(`${errorPrefix}: unexpected response body (expected JSON)`, { cause: error });
	}
}

// Reader-cap boundary with an honest truncation marker: when the GLM reader
// returns more than ZAI_MAX_FETCH_CHARACTERS, the tail is dropped here. The
// marker goes at the HEAD — truncateHead keeps only the first ~50 KB of the
// body inline, so a tail marker would be reachable only by reading the spill
// file to its end; at the head it lands in both the inline result and the
// spill file, keeping the orchestrator's "Full content saved to" footer from
// overpromising.
function zaiBoundedReaderText(content: string): string {
	if (content.length <= ZAI_MAX_FETCH_CHARACTERS) {
		return content;
	}
	const marker = `[Z.AI provider truncation: the GLM reader returned ${content.length} characters; the text is capped at ${ZAI_MAX_FETCH_CHARACTERS} characters including this notice, and everything past that was dropped at the provider boundary and is absent from the full-output file.]\n\n`;
	// The marker is part of the budget, not on top of it: the body gets what is
	// left after the marker so the returned text honours the cap exactly.
	return marker + content.slice(0, ZAI_MAX_FETCH_CHARACTERS - marker.length);
}

// Missing-key message that names every variable the provider would accept —
// for zai-cn the primary and the zhipuai-SDK fallback — so the user is told
// which exports would fix it, not just the one that happens to be first.
function missingKeyMessage(envVars: readonly string[]): string {
	const [primary, ...fallbacks] = envVars;
	const fallbackNote = fallbacks.length ? ` (nor is the ${fallbacks.join(" / ")} fallback)` : "";
	return `${primary} is not set${fallbackNote}. Run /web-tools to configure, or export the env var.`;
}

// Shared search wire for both GLM markets: one POST to /paas/v4/web_search
// carrying { search_engine, search_query, count }. Host, engine, and identity
// (envVars/label) are injected by the callers — ZaiClientBase.search passes its
// constructor-injected region config; ZaiCnProvider.search pins the CN market.
// Module-private on purpose: the registry surface is the provider classes.
async function zaiWebSearch(
	host: string,
	engine: string,
	apiKey: string,
	envVars: readonly string[],
	label: string,
	query: string,
	maxResults: number,
	signal?: AbortSignal,
): Promise<SearchResponse> {
	if (!apiKey) {
		throw new Error(missingKeyMessage(envVars));
	}

	const res = await fetch(`${host}${ZAI_SEARCH_PATH}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			search_engine: engine,
			search_query: query,
			count: maxResults,
		}),
		signal,
	});

	if (!res.ok) {
		const text = await res.text();
		throw new Error(`${label} Search API error (${res.status}): ${boundedErrorBody(text)}`);
	}

	const raw = await parseJsonOrThrow<ZaiSearchResponse>(res, `${label} Search API error`, signal);
	// A literal `null` body is valid JSON and would dereference to a bare
	// TypeError below — fold it into the same strict-envelope error.
	if (raw == null || !Array.isArray(raw.search_result)) {
		// Strict-envelope defect, not an HTTP failure: res.ok already passed, so
		// echoing res.status would misreport a shape break as a success code, and
		// re-serializing raw would embed an arbitrarily large payload in the error.
		// The message stays deterministic so the wire-contract tests can pin it.
		throw new Error(`${label} Search API error: unexpected search_result shape (expected an array)`);
	}
	// `count` is a request, not a contract: validate every row the vendor sent
	// (shape drift beyond the requested window is still drift), then honour the
	// caller's clamped maxResults client-side like jina/searxng do.
	return { query, results: normalizeZaiResults(raw.search_result, label).slice(0, maxResults) };
}

// Shared GLM wire client. Identity (name/label/envVar) is declared abstract so
// each region subclass bakes its own META; host + search engine are injected
// by the constructor, so a second region reuses search()/fetch() unchanged.
// Not exported — the registry surface is the pair of concrete providers, never
// the base. SSRF guarding is not duplicated here: the orchestrator's
// parseAndAssertHttpUrl runs before any provider dispatch.
abstract class ZaiClientBase {
	abstract readonly name: string;
	abstract readonly label: string;
	abstract readonly envVar: string;

	private readonly apiKey: string;
	private readonly host: string;
	private readonly searchEngine: string;

	constructor(apiKey: string, host: string, searchEngine: string) {
		this.apiKey = apiKey;
		this.host = host;
		this.searchEngine = searchEngine;
	}

	async search(query: string, maxResults: number, signal?: AbortSignal): Promise<SearchResponse> {
		return zaiWebSearch(
			this.host,
			this.searchEngine,
			this.apiKey,
			[this.envVar],
			this.label,
			query,
			maxResults,
			signal,
		);
	}

	async fetch(url: string, _raw: boolean, signal?: AbortSignal): Promise<FetchResponse> {
		if (!this.apiKey) {
			throw new Error(missingKeyMessage([this.envVar]));
		}

		const res = await fetch(`${this.host}${ZAI_READER_PATH}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${this.apiKey}`,
			},
			body: JSON.stringify({
				url,
				return_format: "markdown",
				retain_images: false,
			}),
			signal,
		});

		if (!res.ok) {
			const text = await res.text();
			throw new Error(`${this.label} Fetch API error (${res.status}): ${boundedErrorBody(text)}`);
		}

		const data = await parseJsonOrThrow<ZaiReaderResponse>(res, `${this.label} Fetch API error`, signal);
		// Same literal-`null` fold as the search wire: only `result?.content` is
		// null-guarded below, so `data` itself must be proven an object first.
		if (data == null || typeof data !== "object") {
			throw new Error(`${this.label} Fetch API error: unexpected response body shape (expected an object)`);
		}
		const result = data.reader_result;
		const content = result?.content;
		// Strict on the field type too: a non-string content (number, object)
		// passes a truthiness check and then throws a bare TypeError on `.slice`.
		if (typeof content !== "string" || !content) {
			throw new Error(`${this.label} Fetch API error: no content returned for ${url}`);
		}
		const title = result?.title;

		return {
			text: zaiBoundedReaderText(content),
			title: typeof title === "string" && title ? title : undefined,
			contentType: "text/markdown",
		};
	}
}

export class ZaiProvider extends ZaiClientBase implements FullProvider {
	readonly name = ZAI_PROVIDER_META.name;
	readonly label = ZAI_PROVIDER_META.label;
	readonly envVar = ZAI_PROVIDER_META.envVar;

	constructor(apiKey: string) {
		super(apiKey, ZAI_GLOBAL_HOST, ZAI_GLOBAL_SEARCH_ENGINE);
	}
}

// CN region (open.bigmodel.cn). Ships search-only: the GLM reader endpoint on
// this market could not be live-probed with an entitled pay-as-you-go key at
// implement time, and an unverified fetch path must not ship as a trusted
// FullProvider (fail-closed). Deliberately NOT a ZaiClientBase subclass — the
// base structurally exposes fetch(), and the orchestrator's `"fetch" in
// provider` narrowing would route tier-2 dispatch to the unprobed endpoint.
// web_fetch still works for this provider via the generic HTML fallback.
export class ZaiCnProvider implements SearchProvider {
	readonly name = ZAI_CN_PROVIDER_META.name;
	readonly label = ZAI_CN_PROVIDER_META.label;
	readonly envVar = ZAI_CN_PROVIDER_META.envVar;

	constructor(private readonly apiKey: string) {}

	async search(query: string, maxResults: number, signal?: AbortSignal): Promise<SearchResponse> {
		return zaiWebSearch(
			ZAI_CN_HOST,
			ZAI_CN_SEARCH_ENGINE,
			this.apiKey,
			[ZAI_CN_PROVIDER_META.envVar, ZAI_CN_FALLBACK_ENV_VAR],
			this.label,
			query,
			maxResults,
			signal,
		);
	}
}
