import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROVIDERS } from "../providers/index.ts";

// docs/cover.svg is hand-authored art that mirrors the provider roster. Nothing
// else binds the two: a roster change that skips the cover ships a stale grid
// to the README hero and the pi.dev package card on the next push (both pull
// docs/cover.png from raw main), and no dims check can detect a same-size
// stale rasterization — re-rasterizing the PNG stays a manual fanout step
// (guidance architecture.md, Provider Roster Fanout). This guard makes
// cover↔roster drift fail CI instead of rotting silently.
const svg = readFileSync(fileURLToPath(new URL("./cover.svg", import.meta.url)), "utf8");

const TILE_WIDTH = 160;
const TILE_HEIGHT = 138;
const RASTERIZED_WIDTH = 1280;
const RASTERIZED_HEIGHT = 800;

const COUNT_WORDS = [
	"ZERO",
	"ONE",
	"TWO",
	"THREE",
	"FOUR",
	"FIVE",
	"SIX",
	"SEVEN",
	"EIGHT",
	"NINE",
	"TEN",
	"ELEVEN",
	"TWELVE",
	"THIRTEEN",
	"FOURTEEN",
	"FIFTEEN",
	"SIXTEEN",
	"SEVENTEEN",
	"EIGHTEEN",
	"NINETEEN",
	"TWENTY",
];

function spelledOutCount(): string {
	const word = COUNT_WORDS[PROVIDERS.length];
	if (!word) {
		throw new Error(
			`No spelled-out count word for ${PROVIDERS.length} providers — extend COUNT_WORDS and update the docs/cover.svg strip text`,
		);
	}
	return word;
}

describe("docs/cover.svg mirrors the provider roster", () => {
	it("renders one tile per PROVIDERS entry", () => {
		const tiles = svg.match(new RegExp(`<rect width="${TILE_WIDTH}" height="${TILE_HEIGHT}" rx="3"`, "g")) ?? [];
		expect(tiles).toHaveLength(PROVIDERS.length);
	});

	// Every tile's name line sits at y="108"; the monogram glyphs inside the
	// nested <svg> sit at y="42" and are not labels. Order is part of the
	// contract — the grid mirrors PROVIDERS top-to-bottom, left-to-right.
	it("tile labels match the provider labels in roster order", () => {
		const tileLabels = [...svg.matchAll(/<text class="serif ink" x="80" y="108"[^>]*>([^<]+)<\/text>/g)].map(
			(m) => m[1],
		);
		expect(tileLabels).toEqual(PROVIDERS.map((p) => p.label));
	});

	// Geometry guard. The count and label checks above pass for ANY placement, so
	// a 13th tile dropped at the next column (right edge 1336) or row (bottom
	// 806) would overflow the panel and the 1280x800 viewBox and ship a clipped
	// cover to the README hero — with a green test. The guidance's "needs no edit
	// under twenty providers" is about COUNT_WORDS, not about the grid, which is
	// full at twelve: pin every tile inside the panel so the next roster change
	// is forced to re-lay out the SVG rather than append to it.
	it("every tile sits inside the panel and the viewBox", () => {
		const viewBox = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
		expect(viewBox).not.toBeNull();
		const vbWidth = Number(viewBox?.[1]);
		const vbHeight = Number(viewBox?.[2]);
		const panel = svg.match(/<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" rx="3" fill="#1c1a17"/);
		expect(panel).not.toBeNull();
		const [panelX, panelY, panelW, panelH] = [Number(panel?.[1]), Number(panel?.[2]), Number(panel?.[3]), Number(panel?.[4])];
		const origin = svg.match(/<g class="logo" transform="translate\((\d+) (\d+)\)">/);
		expect(origin).not.toBeNull();
		const [originX, originY] = [Number(origin?.[1]), Number(origin?.[2])];
		// Direct children of the logo group only — the nested glyph <svg> groups
		// use a comma-separated transform and sit one indent deeper.
		const tiles = [...svg.matchAll(/^ {4}<g transform="translate\((\d+) (\d+)\)">/gm)];
		expect(tiles).toHaveLength(PROVIDERS.length);
		for (const [, dx, dy] of tiles) {
			const right = originX + Number(dx) + TILE_WIDTH;
			const bottom = originY + Number(dy) + TILE_HEIGHT;
			expect(right).toBeLessThanOrEqual(panelX + panelW);
			expect(right).toBeLessThanOrEqual(vbWidth);
			expect(bottom).toBeLessThanOrEqual(panelY + panelH);
			expect(bottom).toBeLessThanOrEqual(vbHeight);
		}
	});

	it("strip text matches the provider count spelled out", () => {
		const word = spelledOutCount();
		expect(svg).toContain(`${word} PROVIDERS`);
		expect(svg).toContain(`${word[0]}${word.slice(1).toLowerCase()} providers`);
	});

	it("aria-label carries the provider count spelled out", () => {
		const word = spelledOutCount();
		const ariaLabel = svg.match(/aria-label="([^"]*)"/)?.[1] ?? "";
		expect(ariaLabel).toContain(`${word[0]}${word.slice(1).toLowerCase()} `);
	});

	it("footer digit matches the provider count", () => {
		expect(svg).toContain(`${PROVIDERS.length} providers`);
	});

	// cover.png is rasterized from the SVG (rsvg-convert -w 1280 -h 800) and is
	// what the README hero and the pi.dev package card actually render. IHDR
	// dims pin the rasterizer contract (a wrong-size rasterization fails here);
	// they CANNOT detect same-size staleness — an SVG edit without a
	// re-rasterize still ships silently, so the re-rasterize is a manual step
	// in the Provider Roster Fanout rule.
	it("renders cover.png at the documented rasterizer dimensions", () => {
		const png = readFileSync(fileURLToPath(new URL("./cover.png", import.meta.url)));
		expect(png.readUInt32BE(16)).toBe(RASTERIZED_WIDTH); // IHDR width
		expect(png.readUInt32BE(20)).toBe(RASTERIZED_HEIGHT); // IHDR height
	});
});
