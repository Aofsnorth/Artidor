export interface DecodeImageBitmapOptions {
	url: string;
	/** Desired bitmap width for SVG sources that lack intrinsic dimensions. */
	resizeWidth?: number;
	/** Cap on the longest edge, used as a fallback resize target when `resizeWidth` is not given. */
	maxSourceSize?: number;
	/** Label for error messages, e.g. "sticker" or "image". */
	label?: string;
}

/**
 * Maximum decoded bitmaps retained by the module-level LRU cache.
 *
 * Kept small on purpose: a single 4K `ImageBitmap` holds tens of MB of
 * GPU-side pixels, so an unbounded cache would trade decode CPU for
 * unbounded GPU memory. 8 covers the hot set (recently used stickers /
 * repeated image decodes) without pinning whole projects. This entry-count
 * cap is a second bound alongside
 * {@link MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES}: 8 entries alone would still
 * pin ~256 MB of 4K bitmaps (and ~1 GB of 8K ones).
 */
export const MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE = 8;

/**
 * Maximum decoded pixels retained by the module-level LRU cache, in bytes
 * (`width * height * 4`, RGBA8). 64 MiB is roughly two 4K bitmaps — enough
 * for the hot set, without letting a handful of large bitmaps pin hundreds
 * of MB of GPU memory. A single bitmap larger than this budget is served
 * uncached rather than retained (and does not evict anything else).
 */
export const MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES = 64 * 1024 * 1024;

/** Bytes of blob content folded into the cache key (FNV-1a prefix hash). */
const DECODE_CACHE_KEY_PREFIX_BYTES = 4096;

/** Recently decoded bitmaps, insertion-ordered (oldest = least recently used). */
const decodedBitmapCache = new Map<string, ImageBitmap>();
/** Same-key concurrent decodes share one in-flight promise. */
const pendingBitmapDecodes = new Map<string, Promise<ImageBitmap>>();
/** Sum of `width * height * 4` over every entry in `decodedBitmapCache`. */
let decodedBitmapCacheBytes = 0;

/** Bytes held by a decoded bitmap at RGBA8 (`width * height * 4`). */
function bitmapByteSize({ bitmap }: { bitmap: ImageBitmap }): number {
	return bitmap.width * bitmap.height * 4;
}

/**
 * Clears the decoded-bitmap cache, closing retained bitmaps.
 *
 * Primarily for test isolation. Production code has no reason to call this:
 * entries are bounded by `MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE` and
 * `MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES` and evicted oldest-first
 * automatically.
 */
export function clearDecodedImageBitmapCache(): void {
	for (const bitmap of decodedBitmapCache.values()) {
		closeBitmapQuietly({ bitmap });
	}
	decodedBitmapCache.clear();
	decodedBitmapCacheBytes = 0;
	pendingBitmapDecodes.clear();
}

function closeBitmapQuietly({ bitmap }: { bitmap: ImageBitmap }): void {
	try {
		bitmap.close();
	} catch {
		// Already closed by whoever owned it last — nothing left to free.
	}
}

/**
 * Hands ownership of a decoded bitmap to the caller.
 *
 * Callers that retain a bitmap past the current call (the per-node source caches
 * in `nodes/image-node.ts` and `nodes/sticker-node.ts`) must call this, otherwise
 * two caches hold the same instance and each may close it:
 * `decodedBitmapCache` closes on its own LRU eviction, the node cache closes on
 * its own, and a *closed* `ImageBitmap` uploads as nothing — a black layer in the
 * preview rather than an error.
 *
 * The entry is dropped WITHOUT being closed (and its bytes subtracted from
 * the cache's byte total), so the caller becomes the sole owner and is
 * responsible for the `close()`. In-flight dedupe is unaffected:
 * `pendingBitmapDecodes` is keyed separately and is only consulted on a cache
 * miss, which a detached entry no longer produces.
 */
export function detachDecodedBitmap(bitmap: ImageBitmap): void {
	for (const [key, cached] of decodedBitmapCache) {
		if (cached === bitmap) {
			decodedBitmapCache.delete(key);
			decodedBitmapCacheBytes -= bitmapByteSize({ bitmap: cached });
		}
	}
}

async function hashBlobPrefix({ blob }: { blob: Blob }): Promise<string> {
	const prefix = new Uint8Array(
		await blob.slice(0, DECODE_CACHE_KEY_PREFIX_BYTES).arrayBuffer(),
	);
	let hash = 0x811c9dc5;
	for (const byte of prefix) {
		hash ^= byte;
		hash = Math.imul(hash, 0x01000193);
	}
	return `${blob.size.toString(36)}-${(hash >>> 0).toString(36)}`;
}

async function buildDecodeCacheKey({
	blob,
	options,
}: {
	blob: Blob;
	options: DecodeImageBitmapOptions;
}): Promise<string> {
	const prefixHash = await hashBlobPrefix({ blob });
	const sizeHint = options.resizeWidth ?? options.maxSourceSize ?? "full";
	return `${options.url}::${blob.type}::${sizeHint}::${prefixHash}`;
}

function refreshCachedBitmap({
	key,
	bitmap,
}: {
	key: string;
	bitmap: ImageBitmap;
}): void {
	decodedBitmapCache.delete(key);
	decodedBitmapCache.set(key, bitmap);
}

function storeDecodedBitmap({
	key,
	bitmap,
}: {
	key: string;
	bitmap: ImageBitmap;
}): void {
	const bytes = bitmapByteSize({ bitmap });
	// Larger than the whole budget: serve it uncached (the caller still gets
	// the bitmap, and existing entries are left untouched) rather than
	// retaining it or evicting everything else to make room.
	if (bytes > MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES) return;

	const existing = decodedBitmapCache.get(key);
	if (existing) {
		decodedBitmapCache.delete(key);
		decodedBitmapCacheBytes -= bitmapByteSize({ bitmap: existing });
		if (existing !== bitmap) {
			closeBitmapQuietly({ bitmap: existing });
		}
	}
	decodedBitmapCache.set(key, bitmap);
	decodedBitmapCacheBytes += bytes;

	while (
		decodedBitmapCache.size > MAX_DECODED_IMAGE_BITMAP_CACHE_SIZE ||
		decodedBitmapCacheBytes > MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES
	) {
		const oldest = decodedBitmapCache.keys().next();
		if (oldest.done) break;
		const evicted = decodedBitmapCache.get(oldest.value);
		decodedBitmapCache.delete(oldest.value);
		if (evicted) {
			decodedBitmapCacheBytes -= bitmapByteSize({ bitmap: evicted });
			if (evicted !== bitmap) {
				closeBitmapQuietly({ bitmap: evicted });
			}
		}
	}
}

function isSvgFromMetadata(blob: Blob, url: string): boolean {
	if (blob.type?.includes("image/svg+xml")) return true;
	if (url.startsWith("data:image/svg+xml")) return true;

	try {
		const pathname = new URL(url).pathname;
		return pathname.toLowerCase().endsWith(".svg");
	} catch {
		return false;
	}
}

async function isSvgFromContent(blob: Blob): Promise<boolean> {
	const sample = await blob.slice(0, 1024).text();
	const trimmed = sample.trimStart();
	return (
		trimmed.startsWith("<?xml") ||
		trimmed.toLowerCase().startsWith("<svg") ||
		trimmed.toLowerCase().includes("<svg")
	);
}

interface SvgIntrinsicSize {
	width: number;
	height: number;
}

/**
 * Reads the intrinsic size from the first `<svg>` tag (viewBox preferred,
 * then width/height attributes). Only the first 4 KB are inspected — viewBox
 * and dimension attributes live in the opening tag in practice. Knowing the
 * aspect lets the SVG branch pass BOTH resize dimensions: passing only
 * `resizeWidth` with a longest-edge cap blows tall SVGs up to
 * cap × (height/width) pixels (a 200×2000 SVG at a 2048 cap decoded to
 * 2048×20480 ≈ 168 MB).
 */
async function probeSvgIntrinsicSize(
	blob: Blob,
): Promise<SvgIntrinsicSize | null> {
	try {
		const sample = await blob.slice(0, 4096).text();
		const tag = sample.match(/<svg\b[^>]*>/i)?.[0];
		if (!tag) return null;
		const viewBox = tag
			.match(/viewBox\s*=\s*["']([^"']+)["']/i)?.[1]
			?.split(/[\s,]+/)
			.map((part) => Number.parseFloat(part));
		if (viewBox && viewBox.length === 4) {
			const [, , width, height] = viewBox;
			if (
				width !== undefined &&
				height !== undefined &&
				width > 0 &&
				height > 0
			) {
				return { width, height };
			}
		}
		const width = Number.parseFloat(
			tag.match(/\bwidth\s*=\s*["']([^"']+)["']/i)?.[1] ?? "",
		);
		const height = Number.parseFloat(
			tag.match(/\bheight\s*=\s*["']([^"']+)["']/i)?.[1] ?? "",
		);
		if (width > 0 && height > 0) return { width, height };
		return null;
	} catch {
		return null;
	}
}

/**
 * Explicit-resizeWidth callers (stickers) get that exact width with height
 * derived from the aspect. Cap callers (photos, where the hint is
 * `maxSourceSize`) get the longest edge scaled to the cap — never a width
 * of `cap` with height derived unbounded.
 */
function svgResizeDims({
	intrinsic,
	target,
	explicitWidth,
}: {
	intrinsic: SvgIntrinsicSize;
	target: number;
	explicitWidth: boolean;
}): { resizeWidth: number; resizeHeight: number } {
	if (explicitWidth) {
		return {
			resizeWidth: Math.max(1, Math.round(target)),
			resizeHeight: Math.max(
				1,
				Math.round((target * intrinsic.height) / intrinsic.width),
			),
		};
	}
	const scale = target / Math.max(intrinsic.width, intrinsic.height);
	return {
		resizeWidth: Math.max(1, Math.round(intrinsic.width * scale)),
		resizeHeight: Math.max(1, Math.round(intrinsic.height * scale)),
	};
}

async function isSvgImage(
	blob: Blob,
	url: string,
	force = false,
): Promise<boolean> {
	if (isSvgFromMetadata(blob, url)) return true;
	if (!force) return false;
	return isSvgFromContent(blob);
}

function buildDecodeError(
	label: string,
	url: string,
	blob: Blob,
	error: unknown,
): Error {
	const reason = error instanceof Error ? error.message : String(error);
	return new Error(
		`Failed to decode ${label} from "${url}" (type: "${blob.type}"): ${reason}`,
	);
}

/**
 * Decode a `Blob` into an `ImageBitmap`, with a fallback for SVG sources that
 * do not have intrinsic dimensions.
 *
 * Results are memoized in a small module-level LRU cache keyed by asset URL
 * plus blob identity (type, size, content-prefix hash) plus decode size hint,
 * so repeated decodes of the same source skip `createImageBitmap` entirely.
 * Concurrent same-key decodes share one in-flight promise. Failures are never
 * cached — a rejected decode is retried on the next call.
 *
 * Shared-ownership contract: cache hits return the SAME `ImageBitmap`
 * instance. The LRU is the owner, so a caller that only uses the bitmap for the
 * duration of the call must NOT close it. A caller that *retains* the bitmap past
 * the call must first call [`detachDecodedBitmap`] to take ownership; otherwise
 * this LRU can close a bitmap the caller is still serving, and a closed
 * `ImageBitmap` uploads as nothing (a black layer). Eviction closes the evicted
 * bitmap (best-effort, failures ignored). A bitmap larger than
 * `MAX_DECODED_IMAGE_BITMAP_CACHE_BYTES` is not retained at all: it is served
 * uncached, the LRU never closes it, and `detachDecodedBitmap` is a no-op
 * for it, so a retaining caller owns it outright.
 *
 * `createImageBitmap(blob)` fails on SVGs without `width`/`height` or a
 * `viewBox` in some browsers. Passing `resizeWidth` (or falling back to
 * `maxSourceSize` / 1024) gives the browser an explicit output size and lets
 * it derive the other dimension from the SVG aspect ratio.
 */
export async function decodeImageBitmap(
	blob: Blob,
	options: DecodeImageBitmapOptions,
): Promise<ImageBitmap> {
	const key = await buildDecodeCacheKey({ blob, options });

	const cached = decodedBitmapCache.get(key);
	if (cached) {
		refreshCachedBitmap({ key, bitmap: cached });
		return cached;
	}

	const pending = pendingBitmapDecodes.get(key);
	if (pending) return pending;

	const promise = (async (): Promise<ImageBitmap> => {
		try {
			const bitmap = await decodeImageBitmapUncached({ blob, options });
			pendingBitmapDecodes.delete(key);
			storeDecodedBitmap({ key, bitmap });
			return bitmap;
		} catch (error) {
			pendingBitmapDecodes.delete(key);
			throw error;
		}
	})();
	pendingBitmapDecodes.set(key, promise);
	return promise;
}

async function decodeImageBitmapUncached({
	blob,
	options,
}: {
	blob: Blob;
	options: DecodeImageBitmapOptions;
}): Promise<ImageBitmap> {
	const isSvg = await isSvgImage(blob, options.url);
	const targetWidth = options.resizeWidth ?? options.maxSourceSize;
	const label = options.label ?? "image source";

	if (isSvg && targetWidth !== undefined) {
		try {
			const intrinsic = await probeSvgIntrinsicSize(blob);
			return await createImageBitmap(blob, {
				...(intrinsic
					? svgResizeDims({
							intrinsic,
							target: targetWidth,
							explicitWidth: options.resizeWidth !== undefined,
						})
					: { resizeWidth: Math.max(1, Math.round(targetWidth)) }),
				resizeQuality: "high",
			});
		} catch {
			// A resize hint was provided but the SVG still could not be decoded.
			// Continue to the unparameterized path so we can produce a useful
			// error message and, if the source was misidentified, try again.
		}
	}

	try {
		const bitmap = await createImageBitmap(blob);
		// Raster sources ignore resize hints at decode time in most engines,
		// so a caller that asked for a smaller width (sticker intrinsic size)
		// would retain the full-res bitmap. Downscale in place via a second
		// createImageBitmap resize (async, no intermediate canvas) when the
		// decoded bitmap is wider than requested.
		if (
			options.resizeWidth !== undefined &&
			bitmap.width > options.resizeWidth
		) {
			const scaledHeight = Math.max(
				1,
				Math.round((options.resizeWidth * bitmap.height) / bitmap.width),
			);
			try {
				const resized = await createImageBitmap(bitmap, {
					resizeWidth: Math.max(1, Math.round(options.resizeWidth)),
					resizeHeight: scaledHeight,
					resizeQuality: "medium",
				});
				closeBitmapQuietly({ bitmap });
				return resized;
			} catch {
				// Resize unsupported for this source — keep the full bitmap.
			}
		}
		return bitmap;
	} catch (error) {
		const maybeSvg = await isSvgImage(blob, options.url, true);
		if (maybeSvg) {
			const fallbackWidth = Math.max(1, Math.round(targetWidth ?? 1024));
			const intrinsic = await probeSvgIntrinsicSize(blob);
			try {
				return await createImageBitmap(blob, {
					...(intrinsic
						? svgResizeDims({
								intrinsic,
								target: fallbackWidth,
								explicitWidth: options.resizeWidth !== undefined,
							})
						: { resizeWidth: fallbackWidth }),
					resizeQuality: "high",
				});
			} catch (fallbackError) {
				throw buildDecodeError(label, options.url, blob, fallbackError);
			}
		}

		throw buildDecodeError(label, options.url, blob, error);
	}
}
