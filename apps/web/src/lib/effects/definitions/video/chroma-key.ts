import type { EffectDefinition } from "@/lib/effects/types";

/**
 * Basic CSS colour names accepted as a key colour. AI-written params and
 * hand-edited projects reach this definition with values like `"blue"`;
 * parsing those as hex silently produced pure green (every channel NaN →
 * per-channel fallbacks), keying out the wrong colour.
 */
const NAMED_KEY_COLORS: Record<string, string> = {
	black: "#000000",
	white: "#ffffff",
	red: "#ff0000",
	lime: "#00ff00",
	green: "#008000",
	blue: "#0000ff",
	yellow: "#ffff00",
	cyan: "#00ffff",
	aqua: "#00ffff",
	magenta: "#ff00ff",
	fuchsia: "#ff00ff",
};

/**
 * Parses a key colour into RGB 0..1. Accepts `#rrggbb`, `#rgb`, bare
 * `rrggbb`, and the named colours above. Anything else falls back to the
 * default screen green instead of garbling per-channel — a wrong key must
 * be visibly wrong (green still on screen), never silently a different hue.
 */
function parseKeyColor(value: unknown): [number, number, number] {
	const fallback: [number, number, number] = [0, 1, 0];
	if (typeof value !== "string") return fallback;
	const named = NAMED_KEY_COLORS[value.trim().toLowerCase()];
	const hex = (named ?? value).trim().replace(/^#/, "");
	const full = /^[0-9a-f]{3}$/i.test(hex)
		? hex
				.split("")
				.map((channel) => channel + channel)
				.join("")
		: hex;
	if (!/^[0-9a-f]{6}$/i.test(full)) return fallback;
	return [
		Number.parseInt(full.slice(0, 2), 16) / 255,
		Number.parseInt(full.slice(2, 4), 16) / 255,
		Number.parseInt(full.slice(4, 6), 16) / 255,
	];
}

/**
 * Scales an authored 0..100 knob into the shader's 0..1 domain, clamped:
 * stale projects and AI-written params can carry out-of-range values, and
 * an unclamped similarity of 2.5 would silently disable keying entirely.
 */
function scaleParam(value: unknown, fallback: number): number {
	const n =
		typeof value === "number" ? value : Number.parseFloat(String(value));
	const authored = Number.isFinite(n) ? n : fallback;
	return Math.min(100, Math.max(0, authored)) / 100;
}

/**
 * Chroma key / green screen. Keys out a chosen colour on the chroma plane
 * (hue/saturation, ignoring brightness) so an evenly-lit green or blue screen
 * drops to transparent, then suppresses colour spill on the retained edges.
 * The heavy lifting is the `chroma-key` WGSL shader in the Rust effects crate.
 */
export const chromaKeyEffectDefinition: EffectDefinition = {
	type: "chroma-key",
	name: "Chroma Key",
	keywords: [
		"chroma",
		"key",
		"green",
		"screen",
		"greenscreen",
		"blue",
		"transparent",
		"keying",
		"composite",
	],
	params: [
		{
			key: "keyColor",
			label: "Key Color",
			type: "color",
			default: "#00ff00",
		},
		{
			key: "similarity",
			label: "Similarity",
			type: "number",
			// 25 (0.25 chroma distance) covers a lit/dim green screen against
			// the pure-green default key (those pixels sit ~0.18–0.24 away)
			// without engulfing subject greens the way 0.40 did.
			default: 25,
			min: 0,
			max: 100,
			step: 1,
		},
		{
			key: "smoothness",
			label: "Smoothness",
			type: "number",
			default: 10,
			min: 0,
			max: 100,
			step: 1,
		},
		{
			key: "spill",
			label: "Spill Suppression",
			type: "number",
			default: 30,
			min: 0,
			max: 100,
			step: 1,
		},
	],
	renderer: {
		passes: [
			{
				shader: "chroma-key",
				uniforms: ({ effectParams }) => ({
					u_key_color: parseKeyColor(effectParams.keyColor),
					u_similarity: scaleParam(effectParams.similarity, 25),
					u_smoothness: scaleParam(effectParams.smoothness, 10),
					u_spill: scaleParam(effectParams.spill, 30),
				}),
			},
		],
	},
};
