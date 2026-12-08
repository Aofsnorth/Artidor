/**
 * Chroma Key / Remove Background uniform contracts.
 *
 * These two keying effects produce alpha, so a garbled uniform (wrong hex
 * parse, unclamped similarity, a renamed key the Rust packer rejects)
 * silently leaves the green screen on screen. Pin the TS -> Rust contract:
 * shader id, exact uniform key set, colour parsing, and 0..100 -> 0..1
 * clamped scaling.
 */
import { describe, expect, test } from "bun:test";
import type { ParamValues } from "@/lib/params";
import { chromaKeyEffectDefinition } from "../definitions/video/chroma-key";
import { removeBackgroundEffectDefinition } from "../definitions/video/remove-background";

function uniformsOf(
	definition: typeof chromaKeyEffectDefinition,
	params: ParamValues,
) {
	return definition.renderer.passes[0].uniforms({
		effectParams: params,
		width: 1920,
		height: 1080,
	});
}

describe("chroma-key definition", () => {
	test("declares one pass on the registered Rust shader", () => {
		expect(chromaKeyEffectDefinition.renderer.passes).toHaveLength(1);
		expect(chromaKeyEffectDefinition.renderer.passes[0].shader).toBe(
			"chroma-key",
		);
	});

	test("defaults produce the documented uniform set", () => {
		const uniforms = uniformsOf(chromaKeyEffectDefinition, {});
		expect(Object.keys(uniforms).sort()).toEqual([
			"u_key_color",
			"u_similarity",
			"u_smoothness",
			"u_spill",
		]);
		expect(uniforms.u_key_color).toEqual([0, 1, 0]);
		expect(uniforms.u_similarity).toBe(0.25);
		expect(uniforms.u_smoothness).toBe(0.1);
		expect(uniforms.u_spill).toBe(0.3);
	});

	test("authored default similarity is 25, not the old 40", () => {
		const similarity = chromaKeyEffectDefinition.params.find(
			(param) => param.key === "similarity",
		);
		expect(similarity?.default).toBe(25);
	});

	test("parses six-digit hex in any case", () => {
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "#FF8000" })
				.u_key_color,
		).toEqual([1, 128 / 255, 0]);
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "#00ff00" })
				.u_key_color,
		).toEqual([0, 1, 0]);
	});

	test("expands three-digit hex instead of slicing it wrong", () => {
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "#0f0" }).u_key_color,
		).toEqual([0, 1, 0]);
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "f80" }).u_key_color,
		).toEqual([1, 136 / 255, 0]);
	});

	test("parses named colours instead of garbling them into green", () => {
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "blue" }).u_key_color,
		).toEqual([0, 0, 1]);
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "Blue" }).u_key_color,
		).toEqual([0, 0, 1]);
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "green" }).u_key_color,
		).toEqual([0, 128 / 255, 0]);
		expect(
			uniformsOf(chromaKeyEffectDefinition, { keyColor: "lime" }).u_key_color,
		).toEqual([0, 1, 0]);
	});

	test("invalid colours fall back to the default screen green", () => {
		for (const keyColor of [
			"#gggggg",
			"",
			"#12",
			"#12345",
			"not-a-colour",
			42,
			undefined,
			null,
		]) {
			const uniforms = uniformsOf(chromaKeyEffectDefinition, {
				keyColor: keyColor as ParamValues[string],
			});
			expect(uniforms.u_key_color).toEqual([0, 1, 0]);
		}
	});

	test("knobs scale 0..100 into 0..1 and clamp out-of-range values", () => {
		const uniforms = uniformsOf(chromaKeyEffectDefinition, {
			similarity: 250,
			smoothness: -50,
			spill: "40",
		});
		expect(uniforms.u_similarity).toBe(1);
		expect(uniforms.u_smoothness).toBe(0);
		expect(uniforms.u_spill).toBe(0.4);
	});

	test("non-finite knobs fall back to their defaults", () => {
		const uniforms = uniformsOf(chromaKeyEffectDefinition, {
			similarity: Number.NaN,
			smoothness: undefined,
			spill: "junk",
		});
		expect(uniforms.u_similarity).toBe(0.25);
		expect(uniforms.u_smoothness).toBe(0.1);
		expect(uniforms.u_spill).toBe(0.3);
	});
});

describe("remove-background definition", () => {
	test("declares one pass on the registered Rust shader", () => {
		expect(removeBackgroundEffectDefinition.renderer.passes).toHaveLength(1);
		expect(removeBackgroundEffectDefinition.renderer.passes[0].shader).toBe(
			"remove-background",
		);
	});

	test("defaults produce the documented uniform set", () => {
		const uniforms = uniformsOf(removeBackgroundEffectDefinition, {});
		expect(Object.keys(uniforms).sort()).toEqual([
			"u_smoothness",
			"u_spill",
			"u_tolerance",
		]);
		expect(uniforms.u_tolerance).toBe(0.25);
		expect(uniforms.u_smoothness).toBe(0.15);
		expect(uniforms.u_spill).toBe(0.2);
	});

	test("knobs are clamped to the shader domain", () => {
		const uniforms = uniformsOf(removeBackgroundEffectDefinition, {
			tolerance: 250,
			smoothness: -10,
			spill: Number.NaN,
		});
		expect(uniforms.u_tolerance).toBe(1);
		expect(uniforms.u_smoothness).toBe(0);
		expect(uniforms.u_spill).toBe(0.2);
	});
});
