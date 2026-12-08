import { describe, expect, test } from "bun:test";
import type { FrameDescriptor } from "./compositor/types";
import { isEffectPassError, stripEffectPasses } from "./canvas-renderer";

/**
 * A rejected effect pass used to abort every frame identically (the Rust
 * `EffectsError` strings matched none of the device-loss substrings in
 * `CanvasRenderer.render`), freezing the preview on the last good frame.
 * These tests pin the classifier and the strip used to re-render the frame
 * without effects instead.
 */
describe("isEffectPassError", () => {
	test("matches every Rust EffectsError message shape", () => {
		for (const message of [
			"Missing uniform 'u_key_color' for shader 'chroma-key'",
			"Unknown effect shader 'nope'",
			"Shader 'chroma-key' does not support uniform 'u_bogus'",
			"Uniform 'u_similarity' for shader 'chroma-key' must be a number",
			"Uniform 'u_key_color' for shader 'chroma-key' must be a vector of length 3",
			"At least one effect pass is required",
		]) {
			expect(isEffectPassError(message)).toBe(true);
		}
	});

	test("does not match device-loss or unrelated errors", () => {
		for (const message of [
			"GPUDevice is lost",
			"createBuffer size is too large for the implementation",
			"panicked at src/lib.rs:12:3",
			"unreachable",
			"Invalid frame descriptor: unknown field",
			"Something entirely different broke",
		]) {
			expect(isEffectPassError(message)).toBe(false);
		}
	});
});

describe("stripEffectPasses", () => {
	test("clears layer passes and drops scene-effect items", () => {
		const frame: FrameDescriptor = {
			width: 1920,
			height: 1080,
			clear: { color: [0, 0, 0, 1] },
			items: [
				{
					type: "layer",
					textureId: "a",
					transform: {
						centerX: 0,
						centerY: 0,
						width: 10,
						height: 10,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					effectPassGroups: [
						[{ shader: "chroma-key", uniforms: { u_similarity: 0.25 } }],
					],
					mask: null,
				},
				{
					type: "sceneEffect",
					effectPassGroups: [[{ shader: "glow", uniforms: {} }]],
				},
			],
		};

		stripEffectPasses(frame);

		expect(frame.items).toHaveLength(1);
		const [layer] = frame.items;
		expect(layer?.type).toBe("layer");
		if (layer?.type === "layer") {
			expect(layer.effectPassGroups).toEqual([]);
			expect(layer.textureId).toBe("a");
		}
	});

	test("is a no-op shape-wise on a frame without effects", () => {
		const frame: FrameDescriptor = {
			width: 640,
			height: 360,
			clear: { color: [0, 0, 0, 1] },
			items: [],
		};
		stripEffectPasses(frame);
		expect(frame.items).toEqual([]);
	});
});
