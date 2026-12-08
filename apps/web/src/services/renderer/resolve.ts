import { mediaTimeToSeconds } from "artidor-wasm";
import {
	getElementLocalTime,
	resolveColorAtTime,
	resolveGraphicParamsAtTime,
	resolveMediaGraphicStyleAtTime,
	resolveOpacityAtTime,
	resolveTransformAtTime,
} from "@/lib/animation";
import { resolveEffectParamsAtTime } from "@/lib/animation/effect-param-channel";
import {
	buildGaussianBlurPasses,
	intensityToSigma,
} from "@/lib/effects/definitions/blur";
import { effectsRegistry, resolveEffectPasses } from "@/lib/effects";
import type { Effect, EffectPass } from "@/lib/effects/types";
import { getSourceTimeAtClipTime } from "@/lib/retime";
import { DEFAULT_GRAPHIC_SOURCE_SIZE } from "@/lib/graphics";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import {
	getTextMeasurementContext,
	measureTextElement,
} from "@/lib/text/measure-element";
import { videoCache } from "@/services/video-cache/service";
import type { CanvasRenderer } from "./canvas-renderer";
import { resolveParentedTransform } from "./parenting-resolve";
import type { AnyBaseNode } from "./nodes/base-node";
import {
	BlurBackgroundNode,
	type BackdropSource,
	type ResolvedBlurBackgroundNodeState,
} from "./nodes/blur-background-node";
import {
	EffectLayerNode,
	type ResolvedEffectLayerNodeState,
} from "./nodes/effect-layer-node";
import {
	GraphicNode,
	type ResolvedGraphicNodeState,
} from "./nodes/graphic-node";
import { ImageNode, loadImageSource } from "./nodes/image-node";
import { StickerNode, loadStickerSource } from "./nodes/sticker-node";
import { TextNode, type ResolvedTextNodeState } from "./nodes/text-node";
import { VideoNode } from "./nodes/video-node";
import type {
	ResolvedVisualNodeState,
	ResolvedVisualSourceNodeState,
	VisualNodeParams,
} from "./nodes/visual-node";

export type ResolveContext = {
	renderer: CanvasRenderer;
	time: number;
	/** Tree root, retained so the live-media set can be computed lazily. */
	rootNode?: AnyBaseNode;
	/** MediaIds with a currently-live clip at this frame — pre-warm skips them
	 * so background seeks never disturb the decoder serving the visible cut.
	 * Computed lazily on first pre-warm candidate (see resolveVideoNode):
	 * most frames have no upcoming clip in the pre-warm window and never
	 * pay the full-tree walk. */
	liveMediaIds?: ReadonlySet<string>;
};

/**
 * Last pre-warm issued per video node (edge-trigger dedupe). Without this,
 * every frame the playhead spends inside the 3 s lookahead window called
 * `videoCache.prewarm` again (~60 calls/s/clip), each re-entering sink
 * ensure/touch paths. Entries expire after 30 s so a looped-back clip
 * whose sink was evicted in the meantime still gets pre-warmed.
 */
const lastPrewarmByNode = new WeakMap<
	object,
	{ mediaId: string; trimStart: number; maxDim: number | undefined; at: number }
>();

export async function resolveRenderTree({
	node,
	renderer,
	time,
}: {
	node: AnyBaseNode;
	renderer: CanvasRenderer;
	time: number;
}): Promise<void> {
	await resolveNode({
		node,
		context: {
			renderer,
			time,
			rootNode: node,
		},
	});
}

async function resolveNode({
	node,
	context,
}: {
	node: AnyBaseNode;
	context: ResolveContext;
}): Promise<void> {
	// The live-media set is computed lazily in resolveVideoNode only when a
	// pre-warm candidate actually appears (see there) — collecting it here
	// walked the whole tree every frame even when nothing was upcoming.
	if (!context.rootNode) {
		context = { ...context, rootNode: node };
	}
	if (node instanceof VideoNode) {
		node.resolved = await resolveVideoNode({ node, context });
	} else if (node instanceof ImageNode) {
		node.resolved = await resolveImageNode({ node, context });
	} else if (node instanceof StickerNode) {
		node.resolved = await resolveStickerNode({ node, context });
	} else if (node instanceof GraphicNode) {
		node.resolved = resolveGraphicNode({ node, context });
	} else if (node instanceof TextNode) {
		node.resolved = resolveTextNode({ node, context });
	} else if (node instanceof BlurBackgroundNode) {
		node.resolved = await resolveBlurBackgroundNode({ node, context });
	} else if (node instanceof EffectLayerNode) {
		node.resolved = resolveEffectLayerNode({ node, context });
	}

	if (node.children.length === 0) return;

	await Promise.all(
		node.children.map((child) => resolveNode({ node: child, context })),
	);
}

function resolveEffectPassGroups({
	effects,
	animations,
	localTime,
	width,
	height,
}: {
	effects: Effect[] | undefined;
	animations: VisualNodeParams["animations"];
	localTime: number;
	width: number;
	height: number;
}): EffectPass[][] {
	return (effects ?? []).flatMap((effect) => {
		// Skip effects whose type is not registered (stale project data, removed
		// plugin). The graphics path falls back to a default definition and the
		// param-update path leaves unknown types untouched, so throwing here and
		// failing the whole export would be inconsistent — a normal editor skips
		// the unknown effect and renders the rest. One map lookup per effect
		// (getOptional) instead of has()+get() on this per-frame path.
		if (!effect.enabled) return [];
		const definition = effectsRegistry.getOptional(effect.type);
		if (!definition) return [];
		const resolvedParams = resolveEffectParamsAtTime({
			effect,
			animations,
			localTime,
		});
		return [
			resolveEffectPasses({
				definition,
				effectParams: resolvedParams,
				width,
				height,
				localTime,
			}),
		];
	});
}

function resolveVisualState({
	params,
	context,
	sourceWidth,
	sourceHeight,
}: {
	params: VisualNodeParams;
	context: ResolveContext;
	sourceWidth: number;
	sourceHeight: number;
}): ResolvedVisualNodeState | null {
	const clipTime = context.time - params.timeOffset;
	if (clipTime < 0 || clipTime >= params.duration) {
		return null;
	}

	const localTime = getElementLocalTime({
		timelineTime: context.time,
		elementStartTime: params.timeOffset,
		elementDuration: params.duration,
	});
	const transform = resolveParentedTransform({
		localTransform: resolveTransformAtTime({
			baseTransform: params.transform,
			animations: params.animations,
			localTime,
		}),
		parentChain: params.parentChain,
		time: context.time,
	});
	const opacity = resolveOpacityAtTime({
		baseOpacity: params.opacity,
		animations: params.animations,
		localTime,
	});
	const containScale = Math.min(
		context.renderer.canvasSize.width / sourceWidth,
		context.renderer.canvasSize.height / sourceHeight,
	);
	const effectWidth = Math.round(
		Math.abs(sourceWidth * containScale * transform.scaleX),
	);
	const effectHeight = Math.round(
		Math.abs(sourceHeight * containScale * transform.scaleY),
	);

	return {
		localTime,
		transform,
		opacity,
		graphicStyle: resolveMediaGraphicStyleAtTime({
			baseStyle: params.graphicStyle,
			animations: params.animations,
			localTime,
		}),
		effectPasses: resolveEffectPassGroups({
			effects: params.effects,
			animations: params.animations,
			localTime,
			width: effectWidth,
			height: effectHeight,
		}),
	};
}

async function resolveVideoNode({
	node,
	context,
}: {
	node: VideoNode;
	context: ResolveContext;
}): Promise<ResolvedVisualSourceNodeState | null> {
	const clipTime = context.time - node.params.timeOffset;
	if (clipTime < 0) {
		if (clipTime >= -3 * TICKS_PER_SECOND) {
			// Lazily collect live mediaIds only now that a pre-warm candidate
			// exists. Skip pre-warm for media that is live right now: the sink
			// is busy decoding the visible cut, and a background seek would
			// tear down its iterator + prefetch buffer mid-playback. Split
			// halves share one sink, so prewarming the upcoming half would
			// thrash the decoder serving the current half — stuttering every
			// transition, with or without effects. Different-media cuts can
			// still stall 150-500ms on first decode, so only those are
			// pre-decoded ahead of the cut.
			if (!context.liveMediaIds && context.rootNode) {
				context.liveMediaIds = collectLiveMediaIds(
					context.rootNode,
					context.time,
				);
			}
			if (!context.liveMediaIds?.has(node.params.mediaId)) {
				// Edge-triggered: pre-warm once per (node, trim, cap) instead of
				// every frame spent inside the lookahead window.
				const maxDim = context.renderer.maxSourceDim;
				const now = performance.now();
				const last = lastPrewarmByNode.get(node);
				if (
					!last ||
					last.mediaId !== node.params.mediaId ||
					last.trimStart !== node.params.trimStart ||
					last.maxDim !== maxDim ||
					now - last.at > 30_000
				) {
					lastPrewarmByNode.set(node, {
						mediaId: node.params.mediaId,
						trimStart: node.params.trimStart,
						maxDim,
						at: now,
					});
					void videoCache.prewarm({
						mediaId: node.params.mediaId,
						file: node.params.file,
						time: mediaTimeToSeconds({
							time: Math.round(node.params.trimStart),
						}),
						maxDim,
					});
				}
			}
		}
		return null;
	}
	if (clipTime >= node.params.duration) {
		return null;
	}

	const sourceTimeTicks =
		node.params.trimStart +
		getSourceTimeAtClipTime({
			clipTime,
			retime: node.params.retime,
			clipDuration: node.params.duration,
		});
	const frame = await videoCache.getFrameAt({
		mediaId: node.params.mediaId,
		file: node.params.file,
		// Round to integer ticks — WASM mediaTimeToSeconds expects an i64, not float.
		time: mediaTimeToSeconds({ time: Math.round(sourceTimeTicks) }),
		maxDim: context.renderer.maxSourceDim,
	});
	if (!frame) {
		// If videoCache returns null temporarily (e.g. during an in-flight seek or decode spike
		// across a cut boundary), fall back to the last resolved frame so playback doesn't flash black.
		if (node.resolved?.source) {
			const visualState = resolveVisualState({
				params: node.params,
				context,
				sourceWidth: node.resolved.sourceWidth,
				sourceHeight: node.resolved.sourceHeight,
			});
			if (visualState) {
				return {
					...visualState,
					source: node.resolved.source,
					sourceWidth: node.resolved.sourceWidth,
					sourceHeight: node.resolved.sourceHeight,
				};
			}
		}
		return null;
	}

	const visualState = resolveVisualState({
		params: node.params,
		context,
		sourceWidth: frame.canvas.width,
		sourceHeight: frame.canvas.height,
	});
	if (!visualState) {
		return null;
	}

	return {
		...visualState,
		source: frame.canvas,
		sourceWidth: frame.canvas.width,
		sourceHeight: frame.canvas.height,
	};
}

async function resolveImageNode({
	node,
	context,
}: {
	node: ImageNode;
	context: ResolveContext;
}): Promise<ResolvedVisualSourceNodeState | null> {
	// Window-check BEFORE loading the source (mirrors VideoNode): the scene
	// tree contains every element regardless of the playhead, so loading
	// here would fetch/decode/LRU-touch images that are not on screen at
	// this frame — with >12 distinct images the small source cache thrashes
	// every frame. resolveVisualState re-checks cheaply for active clips.
	const clipTime = context.time - node.params.timeOffset;
	if (clipTime < 0 || clipTime >= node.params.duration) {
		return null;
	}
	// Full exports should decode images up to the project canvas size so
	// vector / SVG sources have enough resolution; preview already sets
	// a tighter maxSourceSize in the scene builder.
	const maxSourceSize =
		node.params.maxSourceSize ??
		Math.max(
			context.renderer.canvasSize.width,
			context.renderer.canvasSize.height,
		);
	const source = await loadImageSource(node.params.url, maxSourceSize);
	const visualState = resolveVisualState({
		params: node.params,
		context,
		sourceWidth: source.width,
		sourceHeight: source.height,
	});
	if (!visualState) {
		return null;
	}

	return {
		...visualState,
		source: source.source,
		sourceWidth: source.width,
		sourceHeight: source.height,
	};
}

async function resolveStickerNode({
	node,
	context,
}: {
	node: StickerNode;
	context: ResolveContext;
}): Promise<ResolvedVisualSourceNodeState | null> {
	// Window-check before loading (see resolveImageNode): off-screen
	// stickers must not touch the decode cache every frame.
	const clipTime = context.time - node.params.timeOffset;
	if (clipTime < 0 || clipTime >= node.params.duration) {
		return null;
	}
	const source = await loadStickerSource({
		stickerId: node.params.stickerId,
		intrinsicWidth: node.params.intrinsicWidth,
		intrinsicHeight: node.params.intrinsicHeight,
	});
	// `source.width/height` come from the decoded bitmap and already reflect
	// any SVG resize hint, so use them directly instead of the stored intrinsic
	// size to avoid an aspect/size mismatch.
	const sourceWidth = source.width;
	const sourceHeight = source.height;
	const visualState = resolveVisualState({
		params: node.params,
		context,
		sourceWidth,
		sourceHeight,
	});
	if (!visualState) {
		return null;
	}

	return {
		...visualState,
		source: source.source,
		sourceWidth,
		sourceHeight,
	};
}

function resolveGraphicNode({
	node,
	context,
}: {
	node: GraphicNode;
	context: ResolveContext;
}): ResolvedGraphicNodeState | null {
	const visualState = resolveVisualState({
		params: node.params,
		context,
		sourceWidth: DEFAULT_GRAPHIC_SOURCE_SIZE,
		sourceHeight: DEFAULT_GRAPHIC_SOURCE_SIZE,
	});
	if (!visualState) {
		return null;
	}

	return {
		...visualState,
		resolvedParams: resolveGraphicParamsAtTime({
			element: node.params,
			localTime: visualState.localTime,
		}),
	};
}

function resolveTextNode({
	node,
	context,
}: {
	node: TextNode;
	context: ResolveContext;
}): ResolvedTextNodeState | null {
	if (
		context.time < node.params.startTime ||
		context.time >= node.params.startTime + node.params.duration
	) {
		return null;
	}

	const localTime = getElementLocalTime({
		timelineTime: context.time,
		elementStartTime: node.params.startTime,
		elementDuration: node.params.duration,
	});

	return {
		localTime,
		transform: resolveParentedTransform({
			localTransform: resolveTransformAtTime({
				baseTransform: node.params.transform,
				animations: node.params.animations,
				localTime,
			}),
			parentChain: node.params.parentChain,
			time: context.time,
		}),
		opacity: resolveOpacityAtTime({
			baseOpacity: node.params.opacity,
			animations: node.params.animations,
			localTime,
		}),
		textColor: resolveColorAtTime({
			baseColor: node.params.color,
			animations: node.params.animations,
			propertyPath: "color",
			localTime,
		}),
		backgroundColor: resolveColorAtTime({
			baseColor: node.params.background.color,
			animations: node.params.animations,
			propertyPath: "background.color",
			localTime,
		}),
		effectPasses: resolveEffectPassGroups({
			effects: node.params.effects,
			animations: node.params.animations,
			localTime,
			width: context.renderer.canvasSize.width,
			height: context.renderer.canvasSize.height,
		}),
		measuredText: measureTextElement({
			element: node.params,
			canvasHeight: node.params.canvasHeight,
			localTime,
			ctx: getTextMeasurementContext(),
		}),
	};
}

async function resolveBlurBackgroundNode({
	node,
	context,
}: {
	node: BlurBackgroundNode;
	context: ResolveContext;
}): Promise<ResolvedBlurBackgroundNodeState | null> {
	const clipTime = context.time - node.params.timeOffset;
	if (clipTime < 0 || clipTime >= node.params.duration) {
		return null;
	}

	const backdropSource = await resolveBackdropSource({
		node,
		clipTime,
		maxDim: context.renderer.maxSourceDim,
	});
	if (!backdropSource) {
		return null;
	}

	return {
		backdropSource,
		passes: buildGaussianBlurPasses({
			sigmaX: intensityToSigma({
				intensity: node.params.blurIntensity,
				resolution: context.renderer.canvasSize.width,
				reference: 1920,
			}),
			sigmaY: intensityToSigma({
				intensity: node.params.blurIntensity,
				resolution: context.renderer.canvasSize.height,
				reference: 1080,
			}),
		}),
	};
}

async function resolveBackdropSource({
	node,
	clipTime,
	maxDim,
}: {
	node: BlurBackgroundNode;
	clipTime: number;
	maxDim: number | undefined;
}): Promise<BackdropSource | null> {
	if (node.params.mediaType === "video") {
		const sourceTimeTicks =
			node.params.trimStart +
			getSourceTimeAtClipTime({
				clipTime,
				retime: node.params.retime,
				clipDuration: node.params.duration,
			});
		const frame = await videoCache.getFrameAt({
			mediaId: node.params.mediaId,
			file: node.params.file,
			time: mediaTimeToSeconds({ time: Math.round(sourceTimeTicks) }),
			maxDim,
		});
		if (!frame) {
			return null;
		}

		return {
			source: frame.canvas,
			width: frame.canvas.width,
			height: frame.canvas.height,
		};
	}

	const source = await loadImageSource(node.params.url);
	return {
		source: source.source,
		width: source.width,
		height: source.height,
	};
}

/**
 * MediaIds with a currently-live video clip at `time` — i.e. clips whose
 * [timeOffset, timeOffset + duration) window contains this frame. Used to
 * keep lookahead pre-warm away from busy decoders (the only consumer is
 * the VideoNode pre-warm gate, so image nodes are not collected).
 */
function collectLiveMediaIds(node: AnyBaseNode, time: number): Set<string> {
	const live = new Set<string>();
	const visit = (current: AnyBaseNode) => {
		if (current instanceof VideoNode) {
			const clipTime = time - current.params.timeOffset;
			if (clipTime >= 0 && clipTime < current.params.duration) {
				live.add(current.params.mediaId);
			}
		}
		for (const child of current.children) visit(child);
	};
	visit(node);
	return live;
}

export function resolveEffectLayerNode({
	node,
	context,
}: {
	node: EffectLayerNode;
	context: ResolveContext;
}): ResolvedEffectLayerNodeState | null {
	const time = context.time;
	if (
		time < node.params.timeOffset - 1e-3 ||
		time >= node.params.timeOffset + node.params.duration + 1e-3
	) {
		return null;
	}

	const localTime = getElementLocalTime({
		timelineTime: time,
		elementStartTime: node.params.timeOffset,
		elementDuration: node.params.duration,
	});
	// An unregistered effect type (stale project, removed plugin) contributes
	// no passes instead of throwing and failing the entire export.
	const definition = effectsRegistry.getOptional(node.params.effectType);
	if (!definition) {
		return null;
	}
	const passes = resolveEffectPasses({
		definition,
		effectParams: node.params.effectParams,
		width: context.renderer.canvasSize.width,
		height: context.renderer.canvasSize.height,
		localTime,
	});
	if (passes.length === 0) {
		return null;
	}

	return {
		passes,
	};
}
