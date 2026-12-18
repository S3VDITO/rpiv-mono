import { stubFetch } from "@juicesharp/rpiv-test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertTextContentType, fetchUrlOrThrow, isHtmlContentType, parseAndAssertHttpUrl } from "./fetch-helpers.ts";

// Direct unit coverage for the shared guards. Until now they were exercised
// only through web_fetch.execute in index.test.ts, which pinned the
// case-insensitive deny-list via one brave fixture and left isHtmlContentType's
// case fold and the post-redirect URL re-validation without a focused test.

describe("isHtmlContentType", () => {
	it.each(["text/html", "Text/HTML", "TEXT/HTML; charset=utf-8", "application/xhtml+xml;text/html"])(
		"matches %s case-insensitively",
		(contentType) => {
			expect(isHtmlContentType(contentType)).toBe(true);
		},
	);

	it.each(["application/json", "text/plain", "", "application/xhtml+xml"])("rejects %s", (contentType) => {
		expect(isHtmlContentType(contentType)).toBe(false);
	});
});

describe("assertTextContentType", () => {
	it.each(["image/png", "Image/JPEG", "VIDEO/MP4", "audio/ogg; codecs=opus", "Text/HTML; image/png"])(
		"rejects %s regardless of case",
		(contentType) => {
			expect(() => assertTextContentType(contentType)).toThrow(/Unsupported content type/);
		},
	);

	it.each(["text/html; charset=utf-8", "application/json", "", "font/woff2", "application/pdf"])(
		"passes %s — deny-list only, absence and non-listed types are not rejection",
		(contentType) => {
			expect(() => assertTextContentType(contentType)).not.toThrow();
		},
	);
});

describe("parseAndAssertHttpUrl", () => {
	it.each([
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1:8080/",
		"http://10.0.0.5/",
		"http://192.168.1.1/",
		"http://localhost/",
		"http://[::1]/",
		"ftp://example.com/file",
	])("refuses %s", (raw) => {
		expect(() => parseAndAssertHttpUrl(raw)).toThrow(
			/Refusing to fetch private\/loopback address|Unsupported URL protocol/,
		);
	});

	it("accepts a public https host", () => {
		expect(parseAndAssertHttpUrl("https://example.com/a?b=c").hostname).toBe("example.com");
	});
});

describe("fetchUrlOrThrow — post-redirect URL re-validation", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	// The pre-dispatch guard validates the literal the model supplied; a public
	// host can still 30x to a private address. The final URL (what fetch
	// actually connected to) is checked again before any body byte is read.
	it("refuses a redirect whose final URL is a private address", async () => {
		stubFetch([
			{
				match: () => true,
				response: () => {
					const res = new Response("metadata", { status: 200 });
					Object.defineProperty(res, "url", { value: "http://169.254.169.254/latest/meta-data/" });
					return res;
				},
			},
		]);
		await expect(fetchUrlOrThrow("https://attacker.example/x", undefined)).rejects.toThrow(
			/Refusing redirect from https:\/\/attacker\.example\/x: Refusing to fetch private\/loopback address: 169\.254\.169\.254/,
		);
	});

	it("refuses a redirect to loopback and to a non-http scheme", async () => {
		stubFetch([
			{
				match: (u) => u.includes("/to-loopback"),
				response: () => {
					const res = new Response("x", { status: 200 });
					Object.defineProperty(res, "url", { value: "http://127.0.0.1:8080/admin" });
					return res;
				},
			},
			{
				match: (u) => u.includes("/to-ftp"),
				response: () => {
					const res = new Response("x", { status: 200 });
					Object.defineProperty(res, "url", { value: "ftp://example.com/etc" });
					return res;
				},
			},
		]);
		await expect(fetchUrlOrThrow("https://attacker.example/to-loopback", undefined)).rejects.toThrow(/127\.0\.0\.1/);
		await expect(fetchUrlOrThrow("https://attacker.example/to-ftp", undefined)).rejects.toThrow(
			/Unsupported URL protocol/,
		);
	});

	it("follows a redirect that lands on a public host", async () => {
		stubFetch([
			{
				match: () => true,
				response: () => {
					const res = new Response("ok", { status: 200 });
					Object.defineProperty(res, "url", { value: "https://cdn.example.com/final" });
					return res;
				},
			},
		]);
		const res = await fetchUrlOrThrow("https://attacker.example/x", undefined);
		expect(await res.text()).toBe("ok");
	});

	// A hand-constructed Response (every stub in this suite, and any non-standard
	// fetch shim) carries an empty url; only a real fetch populates it, and only
	// a real fetch can have followed a redirect — so empty means "nothing to check".
	it("passes a response with no url (synthetic Response)", async () => {
		stubFetch([{ match: () => true, response: () => new Response("ok", { status: 200 }) }]);
		const res = await fetchUrlOrThrow("https://example.com/", undefined);
		expect(await res.text()).toBe("ok");
	});
});
