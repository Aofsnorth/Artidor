import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	clearDecodedImageBitmapCache,
	decodeImageBitmap,
	detachDecodedBitmap,
	MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES,
	MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE,
} from "./image-decode";

type FakeBitmap = {
	width: number;
	height: number;
	closeCalls: number;
	close: () => void;
};

const makeBlob = ({ bytes, type }: { bytes: number[]; type: string }) =>
	new Blob([new Uint8Array(bytes)], { type });

const makeFakeBitmap = (width = 64, height = 64): FakeBitmap => {
	const fake: FakeBitmap = {
		width,
		height,
		closeCalls: 0,
		close: () => {
			fake.closeCalls += 1;
		},
	};
	return fake;
};

describe("decodeImageBitmap LRU cache", () => {
	let decodeCalls = 0;
	let impl: (blob: Blob) => Promise<ImageBitmap>;
	let previousCreateImageBitmap: unknown;
	let minted: FakeBitmap[];

	/** Makes the next decodes mint bitmaps of the given sizes, in order. */
	const useSizedBitmaps = (sizes: Array<{ width: number; height: number }>) => {
		impl = async () => {
			decodeCalls += 1;
			const size = sizes.shift() ?? { width: 64, height: 64 };
			const fake = makeFakeBitmap(size.width, size.height);
			minted.push(fake);
			return fake as unknown as ImageBitmap;
		};
	};

	beforeEach(() => {
		clearDecodedImageBitmapCache();
		decodeCalls = 0;
		minted = [];
		impl = async () => {
			decodeCalls += 1;
			const fake = makeFakeBitmap();
			minted.push(fake);
			return fake as unknown as ImageBitmap;
		};
		previousCreateImageBitmap = (globalThis as Record<string, unknown>)
			.createImageBitmap;
		(globalThis as Record<string, unknown>).createImageBitmap = (
			...args: unknown[]
		) => impl(args[0] as Blob);
	});

	afterEach(() => {
		if (previousCreateImageBitmap === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<string, unknown>,
				"createImageBitmap",
			);
		} else {
			(globalThis as Record<string, unknown>).createImageBitmap =
				previousCreateImageBitmap;
		}
		clearDecodedImageBitmapCache();
	});

	test("decodes once for repeated same-asset calls", async () => {
		const blob = makeBlob({ bytes: [1, 2, 3], type: "image/png" });
		const options = { url: "blob:asset-a", label: "image" };

		const first = await decodeImageBitmap(blob, options);
		const second = await decodeImageBitmap(blob, options);
		const third = await decodeImageBitmap(blob, options);

		expect(decodeCalls).toBe(1);
		expect(second).toBe(first);
		expect(third).toBe(first);
	});

	test("shares one decode across concurrent same-key callers", async () => {
		const blob = makeBlob({ bytes: [4, 5, 6], type: "image/png" });
		const options = { url: "blob:asset-b", label: "image" };

		const [first, second] = await Promise.all([
			decodeImageBitmap(blob, options),
			decodeImageBitmap(blob, options),
		]);

		expect(decodeCalls).toBe(1);
		expect(second).toBe(first);
	});

	test("treats different content under the same URL as different assets", async () => {
		const options = { url: "blob:asset-c", label: "image" };
		const first = await decodeImageBitmap(
			makeBlob({ bytes: [7, 8, 9], type: "image/png" }),
			options,
		);
		const second = await decodeImageBitmap(
			makeBlob({ bytes: [10, 11, 12], type: "image/png" }),
			options,
		);

		expect(decodeCalls).toBe(2);
		expect(second).not.toBe(first);
	});

	test("keys the cache by decode size hint", async () => {
		const bytes = [13, 14, 15];
		const full = await decodeImageBitmap(
			makeBlob({ bytes, type: "image/png" }),
			{ url: "blob:asset-d", label: "image" },
		);
		const capped = await decodeImageBitmap(
			makeBlob({ bytes, type: "image/png" }),
			{ url: "blob:asset-d", maxSourceSize: 512, label: "image" },
		);

		expect(decodeCalls).toBe(2);
		expect(capped).not.toBe(full);
	});

	test("evicts the oldest entry past the cap and closes it", async () => {
		expect(MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE).toBe(8);
		const firsts: ImageBitmap[] = [];

		for (let i = 0; i <= MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE; i++) {
			firsts.push(
				await decodeImageBitmap(
					makeBlob({ bytes: [i, i + 1, i + 2], type: "image/png" }),
					{ url: `blob:asset-evict-${i}`, label: "image" },
				),
			);
		}

		expect(decodeCalls).toBe(MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE + 1);
		const evicted = minted[0];
		expect(evicted?.closeCalls).toBe(1);

		// The evicted key misses and decodes again.
		await decodeImageBitmap(makeBlob({ bytes: [0, 1, 2], type: "image/png" }), {
			url: "blob:asset-evict-0",
			label: "image",
		});
		expect(decodeCalls).toBe(MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE + 2);
	});

	test("evicts oldest entries until retained bytes fit the byte budget", async () => {
		expect(MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES).toBe(64 * 1024 * 1024);
		const mib = 1024 * 1024;
		// Exact RGBA8 sizes: 4096x2048 = 32 MiB, 2048x2048 = 16 MiB.
		useSizedBitmaps([
			{ width: 4096, height: 2048 },
			{ width: 2048, height: 2048 },
			{ width: 2048, height: 2048 },
			{ width: 2048, height: 2048 },
			{ width: 4096, height: 2048 },
			{ width: 4096, height: 2048 },
		]);
		const decodeSized = (index: number) =>
			decodeImageBitmap(
				makeBlob({
					bytes: [100 + index, 101 + index, 102 + index],
					type: "image/png",
				}),
				{ url: `blob:asset-bytes-${index}`, label: "image" },
			);

		// Only 6 entries, so the 8-entry cap never fires; the byte budget
		// alone must evict: 32+16+16 fills it exactly, the next 16 MiB evicts
		// the 32 MiB oldest, the next 32 MiB evicts one 16 MiB entry, and the
		// last 32 MiB evicts two entries to get back under the budget.
		for (let i = 0; i < 6; i++) {
			await decodeSized(i);
		}

		const retainedBytes = minted
			.filter((bitmap) => bitmap.closeCalls === 0)
			.reduce((sum, bitmap) => sum + bitmap.width * bitmap.height * 4, 0);
		expect(retainedBytes).toBeLessThanOrEqual(
			MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES,
		);
		expect(retainedBytes).toBe(64 * mib);
		expect(minted[0]?.closeCalls).toBe(1);
		expect(minted[1]?.closeCalls).toBe(1);
		expect(minted[2]?.closeCalls).toBe(1);
		expect(minted[3]?.closeCalls).toBe(1);
		expect(minted[4]?.closeCalls).toBe(0);
		expect(minted[5]?.closeCalls).toBe(0);
	});

	test("does not retain a bitmap larger than the byte budget", async () => {
		const oversizedWidth = MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES / 4 + 1;
		useSizedBitmaps([
			{ width: 64, height: 64 },
			{ width: oversizedWidth, height: 1 },
			{ width: oversizedWidth, height: 1 },
		]);
		const smallBlob = makeBlob({ bytes: [201, 202], type: "image/png" });
		const smallOptions = { url: "blob:asset-small", label: "image" };
		const oversizedBlob = makeBlob({
			bytes: [203, 204],
			type: "image/png",
		});
		const oversizedOptions = {
			url: "blob:asset-oversized",
			label: "image",
		};

		const small = await decodeImageBitmap(smallBlob, smallOptions);
		const oversized = await decodeImageBitmap(oversizedBlob, oversizedOptions);
		// Served usable (not closed by the cache), but not retained.
		expect(minted[1]?.closeCalls).toBe(0);
		const oversizedAgain = await decodeImageBitmap(
			oversizedBlob,
			oversizedOptions,
		);
		expect(decodeCalls).toBe(3);
		expect(oversizedAgain).not.toBe(oversized);

		// Storing the oversized bitmap did not evict what was already cached.
		const smallAgain = await decodeImageBitmap(smallBlob, smallOptions);
		expect(decodeCalls).toBe(3);
		expect(smallAgain).toBe(small);
		expect(minted[0]?.closeCalls).toBe(0);
	});

	test("detach subtracts bytes so later entries do not evict spuriously", async () => {
		// Two 32 MiB bitmaps exactly fill the budget.
		useSizedBitmaps([
			{ width: 4096, height: 2048 },
			{ width: 4096, height: 2048 },
			{ width: 4096, height: 2048 },
		]);
		const first = await decodeImageBitmap(
			makeBlob({ bytes: [210, 211], type: "image/png" }),
			{ url: "blob:asset-detach-0", label: "image" },
		);
		await decodeImageBitmap(
			makeBlob({ bytes: [212, 213], type: "image/png" }),
			{ url: "blob:asset-detach-1", label: "image" },
		);

		detachDecodedBitmap(first);
		// Detach hands ownership over without closing.
		expect(minted[0]?.closeCalls).toBe(0);

		// Fits alongside the second bitmap only if detach freed its bytes.
		await decodeImageBitmap(
			makeBlob({ bytes: [214, 215], type: "image/png" }),
			{ url: "blob:asset-detach-2", label: "image" },
		);
		expect(minted[1]?.closeCalls).toBe(0);
		expect(minted[2]?.closeCalls).toBe(0);
	});

	test("never caches a failed decode", async () => {
		impl = async () => {
			decodeCalls += 1;
			throw new Error("boom");
		};
		const blob = makeBlob({ bytes: [16, 17], type: "image/png" });
		const options = { url: "blob:asset-f", label: "image" };

		await expect(decodeImageBitmap(blob, options)).rejects.toThrow(
			/Failed to decode image/,
		);
		await expect(decodeImageBitmap(blob, options)).rejects.toThrow(
			/Failed to decode image/,
		);
		expect(decodeCalls).toBe(2);
	});
});

describe("decodeImageBitmap sizing", () => {
	let calls: Array<{
		source: unknown;
		options: Record<string, unknown> | undefined;
	}>;
	let previousCreateImageBitmap: unknown;

	const makeSizedBitmap = (width: number, height: number): FakeBitmap => {
		const fake: FakeBitmap = {
			width,
			height,
			closeCalls: 0,
			close: () => {
				fake.closeCalls += 1;
			},
		};
		return fake;
	};

	beforeEach(() => {
		clearDecodedImageBitmapCache();
		calls = [];
		previousCreateImageBitmap = (globalThis as Record<string, unknown>)
			.createImageBitmap;
		(globalThis as Record<string, unknown>).createImageBitmap = (
			source: unknown,
			options?: Record<string, unknown>,
		) => {
			calls.push({ source, options });
			if (source instanceof Blob) {
				return Promise.resolve(makeSizedBitmap(4000, 2000));
			}
			return Promise.resolve(
				makeSizedBitmap(
					(options?.resizeWidth as number | undefined) ?? 64,
					(options?.resizeHeight as number | undefined) ?? 64,
				),
			);
		};
	});

	afterEach(() => {
		if (previousCreateImageBitmap === undefined) {
			Reflect.deleteProperty(globalThis, "createImageBitmap");
		} else {
			(globalThis as Record<string, unknown>).createImageBitmap =
				previousCreateImageBitmap;
		}
		clearDecodedImageBitmapCache();
	});

	test("caps a tall SVG by longest edge with BOTH dimensions", async () => {
		const blob = new Blob(
			['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 2000"></svg>'],
			{ type: "image/svg+xml" },
		);
		await decodeImageBitmap(blob, {
			url: "blob:tall.svg",
			maxSourceSize: 2048,
			label: "image",
		});
		expect(calls).toHaveLength(1);
		// 200x2000 at a 2048 longest-edge cap, NOT resizeWidth:2048 alone
		// (which would derive height 20480, ~168 MB of pixels).
		expect(calls[0]?.options?.resizeWidth).toBe(205);
		expect(calls[0]?.options?.resizeHeight).toBe(2048);
	});

	test("honours explicit resizeWidth for SVGs with derived height", async () => {
		const blob = new Blob(
			['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 2000"></svg>'],
			{ type: "image/svg+xml" },
		);
		await decodeImageBitmap(blob, {
			url: "blob:sticker.svg",
			resizeWidth: 200,
			label: "sticker",
		});
		expect(calls[0]?.options?.resizeWidth).toBe(200);
		expect(calls[0]?.options?.resizeHeight).toBe(2000);
	});

	test("downscales raster bitmaps wider than resizeWidth via a second resize", async () => {
		const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
		await decodeImageBitmap(blob, {
			url: "blob:wide.png",
			resizeWidth: 200,
			label: "image",
		});
		expect(calls).toHaveLength(2);
		expect(calls[1]?.options).toMatchObject({
			resizeWidth: 200,
			resizeHeight: 100,
			resizeQuality: "medium",
		});
	});
});
