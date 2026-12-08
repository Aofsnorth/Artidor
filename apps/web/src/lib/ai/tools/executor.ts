/**
 * Tool executor — turns a validated LLM tool call into one or more
 * EditorCore method invocations and returns a serialisable result.
 *
 * Why a separate file:
 *  - The AI provider is a pure function: it sends messages and gets
 *    back tool calls. It MUST NOT touch the DOM or singleton managers.
 *  - The executor, in turn, is allowed to use EditorCore. It runs in
 *    the React tree (the AI panel), not the API route.
 *
 * Each handler is a small async function that pulls the right manager
 * off EditorCore and calls it. The result is wrapped in a uniform
 * shape so the chat UI can render the outcome without parsing strings.
 */

import type { EditorCore } from "@/core";
import {
	getOrderedTracks,
	type TextElement,
	type TimelineElement,
} from "@/lib/timeline";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { captureFrameFromVideo } from "@/lib/media/frame-capture";
import { hasMediaId, isVisualElement } from "@/lib/timeline/element-utils";
import { TOOLS_BY_EXECUTOR_KEY } from "./registry";

export interface ToolExecutionResult {
	ok: boolean;
	message?: string;
	data?: unknown;
}

/* -------------------------------------------------------------------------- */
/*                              Helper: safeArgs                              */
/* -------------------------------------------------------------------------- */

function asString(v: unknown, fallback = ""): string {
	return typeof v === "string" ? v : fallback;
}
function asNumber(v: unknown, fallback = 0): number {
	return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function clampNumber(v: number, min?: number, max?: number): number {
	let n = v;
	if (min !== undefined) n = Math.max(min, n);
	if (max !== undefined) n = Math.min(max, n);
	return n;
}
function asClampedNumber(
	v: unknown,
	fallback: number,
	min?: number,
	max?: number,
): number {
	return clampNumber(asNumber(v, fallback), min, max);
}
function asClampedInt(
	v: unknown,
	fallback: number,
	min?: number,
	max?: number,
): number {
	return clampNumber(asInt(v, fallback), min, max);
}
function asBool(v: unknown, fallback = false): boolean {
	return typeof v === "boolean" ? v : fallback;
}
function asInt(v: unknown, fallback = 0): number {
	return Math.round(asNumber(v, fallback));
}
function secondsToTicks(
	seconds: unknown,
	fallbackTicks = 0,
	min = 0,
	max?: number,
): number {
	if (typeof seconds === "number" && Number.isFinite(seconds)) {
		return clampNumber(Math.round(seconds * TICKS_PER_SECOND), min, max);
	}
	return fallbackTicks;
}
function asArray<T>(v: unknown): T[] {
	return Array.isArray(v) ? (v as T[]) : [];
}

/* -------------------------------------------------------------------------- */
/*                          Helper: file → data URL                          */
/* -------------------------------------------------------------------------- */

/**
 * Read a `File` (or `Blob`) into a base64 data URL. Used by `view_asset`
 * to attach media as vision inputs — the AI manager detects the `dataUrl`
 * field in the tool result and attaches it to the next LLM request.
 */
function blobToDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () =>
			reject(reader.error ?? new Error("FileReader failed"));
		reader.readAsDataURL(blob);
	});
}

/**
 * Extract `count` sample frames evenly spaced across a video file.
 * Returns PNG data URLs. Reuses the canvas-based frame capture utility
 * so we don't duplicate video decoding logic.
 */
async function extractVideoFrameDataUrls(
	file: File,
	count: number,
): Promise<{ dataUrl: string; timeSeconds: number }[]> {
	// Probe duration with a lightweight metadata load first so we can
	// space the samples evenly. Fall back to a single mid-point frame.
	const duration = await probeVideoDuration(file);
	if (!duration || !Number.isFinite(duration)) {
		const frame = await captureFrameFromVideo({
			file,
			timeSeconds: 0,
			fileName: "frame",
		});
		if (!frame) return [];
		return [{ dataUrl: await blobToDataUrl(frame.blob), timeSeconds: 0 }];
	}

	const samples: { dataUrl: string; timeSeconds: number }[] = [];
	for (let i = 0; i < count; i++) {
		// Evenly space across [0, duration), avoiding the very last tick
		// which some codecs can't seek to.
		const t = count === 1 ? duration / 2 : (duration * i) / count;
		const frame = await captureFrameFromVideo({
			file,
			timeSeconds: Math.min(t, Math.max(0, duration - 0.05)),
			fileName: `frame-${i}`,
		});
		if (frame) {
			samples.push({
				dataUrl: await blobToDataUrl(frame.blob),
				timeSeconds: t,
			});
		}
	}
	return samples;
}

/** Load just enough of a video to read its duration without decoding frames. */
function probeVideoDuration(file: File): Promise<number> {
	return new Promise((resolve) => {
		const url = URL.createObjectURL(file);
		const video = document.createElement("video");
		video.preload = "metadata";
		video.muted = true;
		video.src = url;
		const cleanup = () => {
			URL.revokeObjectURL(url);
			video.remove();
		};
		video.onloadedmetadata = () => {
			const d = video.duration;
			cleanup();
			resolve(Number.isFinite(d) ? d : 0);
		};
		video.onerror = () => {
			cleanup();
			resolve(0);
		};
	});
}

interface ElementRef {
	trackId: string;
	elementId: string;
}

function dispatchCommand(
	_editor: EditorCore,
	commandFactory: () => unknown,
	options: { okMessage?: string } = {},
): ToolExecutionResult {
	try {
		// All CommandManager.execute() implementations return the command.
		// The side effect is what we care about. The return value is
		// threaded back: throw-on-bad-geometry commands (transitions, moves)
		// previously had their errors swallowed by callers that ignored the
		// result and unconditionally returned ok:true.
		commandFactory();
		return { ok: true, message: options.okMessage };
	} catch (err) {
		return {
			ok: false,
			message: err instanceof Error ? err.message : "Command failed",
		};
	}
}

/* -------------------------------------------------------------------------- */
/*                                 Public API                                 */
/* -------------------------------------------------------------------------- */

export async function executeTool({
	editor,
	toolName,
	arguments: args,
	source = "ai",
}: {
	editor: EditorCore;
	toolName: string;
	arguments: Record<string, unknown>;
	source?: "user" | "ai";
}): Promise<ToolExecutionResult> {
	const registered = TOOLS_BY_EXECUTOR_KEY[toolName];
	if (!registered) {
		return { ok: false, message: `Unknown tool: ${toolName}` };
	}
	const handler = HANDLERS[toolName];
	if (!handler) {
		return {
			ok: false,
			message: `No executor registered for ${toolName}`,
		};
	}
	const result = await handler(editor, args);
	if (result.ok) {
		// Emit a window event the telemetry hook is listening to.
		if (typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("artidor:command", {
					detail: {
						command: toolName,
						args,
						source,
						summary: result.message,
						timestamp: Date.now(),
					},
				}),
			);
		}
	}
	return result;
}

/* -------------------------------------------------------------------------- */
/*                                 Handlers                                   */
/* -------------------------------------------------------------------------- */

type Handler = (
	editor: EditorCore,
	args: Record<string, unknown>,
) => Promise<ToolExecutionResult>;

const HANDLERS: Record<string, Handler> = {
	/* ------------------------------ project ----------------------------- */
	set_project_fps: async (editor, args) => {
		// Clamp AFTER the required check: fps=0/missing/NaN must stay
		// ok:false ("required"), not clamp up to 1 and write fps=1.
		const rawFps = asNumber(args.fps, 0);
		if (!rawFps) return { ok: false, message: "fps is required" };
		const fps = clampNumber(rawFps, 1, 240);
		const project = editor.project.getActive();
		if (!project) return { ok: false, message: "No active project" };
		editor.project.setActiveProject({
			project: {
				...project,
				settings: {
					...project.settings,
					fps: { numerator: fps, denominator: 1 },
				},
			},
		});
		return { ok: true, message: `Set fps to ${fps}` };
	},

	set_project_canvas: async (editor, args) => {
		// Same required-then-clamp order as fps: 0/missing must stay
		// ok:false, never clamp up to the 16px minimum.
		const rawW = asInt(args.width, 0);
		const rawH = asInt(args.height, 0);
		if (!rawW || !rawH) return { ok: false, message: "width/height required" };
		const w = clampNumber(rawW, 16, 7680);
		const h = clampNumber(rawH, 16, 4320);
		const project = editor.project.getActive();
		if (!project) return { ok: false, message: "No active project" };
		editor.project.setActiveProject({
			project: {
				...project,
				settings: {
					...project.settings,
					canvasSize: { width: w, height: h },
					canvasSizeMode: asString(args.mode, "custom") as "preset" | "custom",
				},
			},
		});
		return { ok: true, message: `Canvas set to ${w}×${h}` };
	},

	set_project_background: async (editor, args) => {
		const type = asString(args.type, "color");
		const project = editor.project.getActive();
		if (!project) return { ok: false, message: "No active project" };
		editor.project.setActiveProject({
			project: {
				...project,
				settings: {
					...project.settings,
					background:
						type === "blur"
							? {
									type: "blur",
									blurIntensity: asClampedNumber(args.blurIntensity, 12, 0, 64),
								}
							: { type: "color", color: asString(args.color, "#000000") },
				},
			},
		});
		return { ok: true, message: `Background → ${type}` };
	},

	save_project: async (editor) => {
		try {
			await editor.project.saveCurrentProject();
			return { ok: true, message: "Project saved" };
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Save failed",
			};
		}
	},

	/* -------------------------------- scene ----------------------------- */
	create_scene: async (editor, args) => {
		const name = asString(args.name, "New scene");
		try {
			const id = await editor.scenes.createScene({
				name,
				isMain: asBool(args.isMain, false),
			});
			return { ok: true, message: `Created scene "${name}"`, data: { id } };
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "createScene failed",
			};
		}
	},

	rename_scene: async (editor, args) => {
		const scene = editor.scenes.getActiveSceneOrNull();
		if (!scene) return { ok: false, message: "No active scene" };
		await editor.scenes.renameScene({
			sceneId: scene.id,
			name: asString(args.name, scene.name),
		});
		return { ok: true, message: `Renamed scene` };
	},

	add_bookmark: async (editor, args) => {
		const time = asClampedNumber(args.time, 0, 0);
		await editor.scenes.toggleBookmark({ time });
		return { ok: true, message: `Bookmark at ${time}` };
	},

	remove_bookmark: async (editor, args) => {
		const time = asClampedNumber(args.time, 0, 0);
		await editor.scenes.removeBookmark({ time });
		return { ok: true, message: `Removed bookmark` };
	},

	list_bookmarks: async (editor) => {
		const scene = editor.scenes.getActiveSceneOrNull();
		if (!scene) {
			return { ok: false, message: "No active scene" };
		}
		const bookmarks = scene.bookmarks ?? [];
		if (bookmarks.length === 0) {
			return {
				ok: true,
				message: "No bookmarks on the active scene.",
				data: { bookmarks: [] },
			};
		}
		const sorted = [...bookmarks].sort((a, b) => a.time - b.time);
		const summary = sorted
			.map(
				(b) =>
					`${b.time}t (${(b.time / 120_000).toFixed(2)}s)${b.note ? ` note="${b.note}"` : ""}${b.color ? ` color=${b.color}` : ""}${b.duration ? ` dur=${b.duration}` : ""}`,
			)
			.join(", ");
		return {
			ok: true,
			message: `${bookmarks.length} bookmark(s): ${summary}. Use these time values with split_element to cut at each marker.`,
			data: { bookmarks: sorted },
		};
	},

	update_bookmark: async (editor, args) => {
		const time = asClampedNumber(args.time, 0, 0);
		const updates: Partial<{ note: string; color: string; duration: number }> =
			{};
		if (typeof args.note === "string") updates.note = args.note;
		if (typeof args.color === "string") updates.color = args.color;
		if (typeof args.duration === "number")
			updates.duration = Math.max(0, args.duration as number);
		await editor.scenes.updateBookmark({ time, updates });
		return { ok: true, message: `Updated bookmark at ${time}` };
	},

	move_bookmark: async (editor, args) => {
		const fromTime = asClampedNumber(args.fromTime, 0, 0);
		const toTime = asClampedNumber(args.toTime, 0, 0);
		await editor.scenes.moveBookmark({ fromTime, toTime });
		return {
			ok: true,
			message: `Moved bookmark from ${fromTime} to ${toTime}`,
		};
	},

	/* -------------------------------- track ----------------------------- */
	add_track: async (editor, args) => {
		const type = asString(args.type, "video") as
			| "video"
			| "text"
			| "audio"
			| "graphic"
			| "effect";
		const id = editor.timeline.addTrack({
			type,
			index: asClampedInt(args.index, -1, 0, 32),
		});
		return { ok: true, message: `Added ${type} track`, data: { id } };
	},

	remove_track: async (editor, args) => {
		editor.timeline.removeTrack({ trackId: asString(args.trackId) });
		return { ok: true, message: "Track removed" };
	},

	set_track_muted: async (editor, args) => {
		// The TrackMute command flips whatever the current state is. We
		// want an absolute setter, so we read first.
		const track = editor.timeline.getTrackById({
			trackId: asString(args.trackId),
		});
		if (!track) return { ok: false, message: "Track not found" };
		const isMuted = "muted" in track ? track.muted : false;
		const wantMuted = asBool(args.muted);
		if (isMuted !== wantMuted) {
			editor.timeline.toggleTrackMute({ trackId: asString(args.trackId) });
		}
		return { ok: true, message: wantMuted ? "Muted" : "Unmuted" };
	},

	set_track_visible: async (editor, args) => {
		const track = editor.timeline.getTrackById({
			trackId: asString(args.trackId),
		});
		if (!track) return { ok: false, message: "Track not found" };
		const isHidden = "hidden" in track ? track.hidden : false;
		const wantVisible = asBool(args.visible);
		if (isHidden === wantVisible) {
			editor.timeline.toggleTrackVisibility({
				trackId: asString(args.trackId),
			});
		}
		return { ok: true, message: wantVisible ? "Visible" : "Hidden" };
	},

	/* ------------------------------- element ----------------------------- */
	insert_text_element: async (editor, args) => {
		const { generateUUID } = await import("@/utils/id");
		const tracks = editor.scenes.getActiveScene().tracks;
		const playhead = editor.playback.getCurrentTime();
		const duration = secondsToTicks(
			args.durationSeconds,
			5 * TICKS_PER_SECOND,
			Math.round(0.1 * TICKS_PER_SECOND),
			60 * TICKS_PER_SECOND,
		);
		const element = {
			id: generateUUID(),
			type: "text" as const,
			name: asString(args.name, "Text"),
			startTime: playhead,
			duration,
			trimStart: 0,
			trimEnd: 0,
			hidden: false,
			content: asString(args.content, "Text"),
			fontFamily: "Inter",
			fontSize: asClampedNumber(args.fontSize, 48, 4, 320),
			fontWeight: "normal" as const,
			fontStyle: "normal" as const,
			textDecoration: "none" as const,
			textAlign: "center" as const,
			letterSpacing: 0,
			lineHeight: 1.2,
			color: asString(args.color, "#ffffff"),
			background: {
				enabled: false,
				color: "#000000",
				cornerRadius: 0,
				paddingX: 0,
				paddingY: 0,
				offsetX: 0,
				offsetY: 0,
			},
			transform: {
				scaleX: 1,
				scaleY: 1,
				position: { x: 0, y: 0 },
				rotate: 0,
			},
			opacity: 1,
		};
		// Use the caller's trackId if it is compatible with a text
		// element; otherwise fall back to "auto" placement, which
		// resolves to the first compatible text track (creating one
		// if none exists) — mirroring how the UI's text preset drag
		// works (apps/web/src/components/editor/panels/assets/views/text.tsx).
		const requestedTrackId = asString(args.trackId, "");
		const targetTrack = requestedTrackId
			? getOrderedTracks(tracks).find((track) => track.id === requestedTrackId)
			: undefined;
		const isCompatible = targetTrack?.type === "text";
		const placed = editor.timeline.insertElement({
			element,
			placement: isCompatible
				? { mode: "explicit", trackId: requestedTrackId }
				: { mode: "auto" },
		});
		// insertElement returns the real on-timeline id + trackId the
		// command assigned (it regenerates the id and "auto" mode may
		// place on a different track than requested). Prefer those; fall
		// back to a post-insertion scan only if the command didn't report
		// them (defensive — should not normally happen).
		let elementId = placed?.elementId;
		let placedTrackId = placed?.trackId;
		if (!elementId) {
			const afterTracks = editor.scenes.getActiveScene().tracks;
			const found = [
				afterTracks.main,
				...afterTracks.overlay,
				...afterTracks.audio,
			]
				.flatMap((track) => track.elements as readonly TimelineElement[])
				.find(
					(candidate): candidate is TextElement =>
						candidate.type === "text" && candidate.id !== element.id,
				);
			elementId = found?.id ?? element.id;
		}
		if (!placedTrackId) {
			const afterTracks = editor.scenes.getActiveScene().tracks;
			const foundTrack = [
				afterTracks.main,
				...afterTracks.overlay,
				...afterTracks.audio,
			].find((track) => track.elements.some((el) => el.id === elementId));
			placedTrackId = foundTrack?.id;
		}
		return {
			ok: true,
			message: `Inserted text "${element.name}". elementId=${elementId}, trackId=${placedTrackId ?? "(unknown)"}. Use these IDs for follow-up edits.`,
			data: { id: elementId, elementId, trackId: placedTrackId },
		};
	},

	insert_camera_layer: async (editor) => {
		const placed = editor.timeline.insertCameraLayer();
		if (!placed) return { ok: false, message: "Failed to insert camera layer" };
		return {
			ok: true,
			message: `Inserted 3D camera layer. elementId=${placed.elementId}, trackId=${placed.trackId}.`,
			data: { elementId: placed.elementId, trackId: placed.trackId },
		};
	},

	insert_null_layer: async (editor) => {
		const placed = editor.timeline.insertNullLayer();
		if (!placed) return { ok: false, message: "No overlay track available" };
		return {
			ok: true,
			message: `Inserted null layer. elementId=${placed.elementId}, trackId=${placed.trackId}.`,
			data: { elementId: placed.elementId, trackId: placed.trackId },
		};
	},

	move_element: async (editor, args) => {
		try {
			editor.timeline.moveElement({
				sourceTrackId: asString(args.sourceTrackId),
				targetTrackId: asString(
					args.targetTrackId,
					asString(args.sourceTrackId),
				),
				elementId: asString(args.elementId),
				newStartTime: asClampedNumber(args.newStartTime, 0, 0),
			});
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Move failed",
			};
		}
		return { ok: true, message: "Moved element" };
	},

	split_element: async (editor, args) => {
		// Split reports right-half ids so the LLM can chain; a split outside
		// the element (or on a sub-frame sliver) is a no-op that writes
		// nothing. Report it honestly instead of ok:true so the agent can
		// re-read ids with list_elements rather than assume a cut happened.
		const splitTime = asClampedNumber(args.time, 0, 0);
		const rightSide = editor.timeline.splitElements({
			elements: [
				{
					trackId: asString(args.trackId),
					elementId: asString(args.elementId),
				},
			],
			splitTime,
			retainSide: asString(args.retainSide, "both") as
				| "both"
				| "left"
				| "right",
		});
		const right = rightSide[0];
		if (!right) {
			return {
				ok: false,
				message: `Split at ${splitTime} ticks did not cut anything — the time is outside the element or would leave a sub-frame half. Call list_elements to re-read the clip bounds, then split strictly inside [startTime, startTime+duration).`,
				data: { rightSide: rightSide },
			};
		}
		return {
			ok: true,
			message: `Split at ${splitTime} ticks. Right half → elementId=${right.elementId}, trackId=${right.trackId}. Left half keeps the original elementId. Use these IDs for further trim/delete/move.`,
			data: { rightSide: rightSide },
		};
	},

	delete_elements: async (editor, args) => {
		const elements = asArray<ElementRef>(args.elements);
		if (elements.length === 0) return { ok: false, message: "No elements" };
		editor.timeline.deleteElements({ elements });
		return { ok: true, message: `Deleted ${elements.length} element(s)` };
	},

	update_element: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const patch: Record<string, unknown> = {};
		if (typeof args.startTime === "number")
			patch.startTime = Math.max(0, args.startTime as number);
		if (typeof args.duration === "number")
			patch.duration = Math.max(1, args.duration as number);
		if (typeof args.trimStart === "number")
			patch.trimStart = Math.max(0, args.trimStart as number);
		if (typeof args.trimEnd === "number")
			patch.trimEnd = Math.max(0, args.trimEnd as number);
		if (typeof args.opacity === "number")
			patch.opacity = clampNumber(args.opacity as number, 0, 1);
		if (typeof args.hidden === "boolean") patch.hidden = args.hidden;
		if (typeof args.customName === "string") patch.customName = args.customName;
		if (typeof args.content === "string") patch.content = args.content;
		if (typeof args.color === "string") patch.color = args.color;
		if (typeof args.fontSize === "number")
			patch.fontSize = clampNumber(args.fontSize as number, 4, 320);
		if (typeof args.blendMode === "string") patch.blendMode = args.blendMode;
		if (typeof args.volume === "number") patch.volume = args.volume;
		if (typeof args.pan === "number")
			patch.pan = clampNumber(args.pan as number, -100, 100);
		if (typeof args.fadeInDuration === "number")
			patch.fadeInDuration = Math.max(0, args.fadeInDuration as number);
		if (typeof args.fadeOutDuration === "number")
			patch.fadeOutDuration = Math.max(0, args.fadeOutDuration as number);

		// ── Transform merge ──
		// The update pipeline does a SHALLOW merge ({ ...element, ...patch }),
		// so passing patch.transform would wipe scaleX/scaleY/rotate/etc.
		// Instead, read the current element and merge only the provided
		// transform fields into its existing transform object.
		const hasTransformFields =
			typeof args.positionX === "number" ||
			typeof args.positionY === "number" ||
			typeof args.positionZ === "number" ||
			typeof args.scaleX === "number" ||
			typeof args.scaleY === "number" ||
			typeof args.rotate === "number" ||
			typeof args.pivotX === "number" ||
			typeof args.pivotY === "number" ||
			typeof args.skewX === "number" ||
			typeof args.skewY === "number";
		const has3dFields =
			typeof args.rotateX === "number" || typeof args.rotateY === "number";

		if (hasTransformFields || has3dFields) {
			const track = editor.timeline.getTrackById({ trackId });
			const current = track?.elements.find((e) => e.id === elementId) as
				| {
						transform?: Record<string, unknown>;
						transform3d?: Record<string, unknown>;
				  }
				| undefined;
			if (current?.transform) {
				const mergedTransform: Record<string, unknown> = {
					...current.transform,
				};
				if (typeof args.positionX === "number") {
					mergedTransform.position = {
						...(mergedTransform.position as
							| { x?: number; y?: number }
							| undefined),
						x: args.positionX,
					};
				}
				if (typeof args.positionY === "number") {
					mergedTransform.position = {
						...(mergedTransform.position as
							| { x?: number; y?: number }
							| undefined),
						y: args.positionY,
					};
				}
				if (typeof args.positionZ === "number")
					mergedTransform.positionZ = args.positionZ;
				if (typeof args.scaleX === "number")
					mergedTransform.scaleX = args.scaleX;
				if (typeof args.scaleY === "number")
					mergedTransform.scaleY = args.scaleY;
				if (typeof args.rotate === "number")
					mergedTransform.rotate = clampNumber(
						args.rotate as number,
						-360,
						360,
					);
				if (
					typeof args.pivotX === "number" ||
					typeof args.pivotY === "number"
				) {
					const existingPivot = (mergedTransform.pivot as
						| { x?: number; y?: number }
						| undefined) ?? { x: 0.5, y: 0.5 };
					mergedTransform.pivot = {
						x:
							typeof args.pivotX === "number"
								? clampNumber(args.pivotX as number, 0, 1)
								: (existingPivot.x ?? 0.5),
						y:
							typeof args.pivotY === "number"
								? clampNumber(args.pivotY as number, 0, 1)
								: (existingPivot.y ?? 0.5),
					};
				}
				if (typeof args.skewX === "number")
					mergedTransform.skewX = clampNumber(args.skewX as number, -89, 89);
				if (typeof args.skewY === "number")
					mergedTransform.skewY = clampNumber(args.skewY as number, -89, 89);
				patch.transform = mergedTransform;
			}

			// 3D rotation lives on transform3d. If the element doesn't have
			// one yet, create it from the 2D transform + defaults so we
			// don't lose existing 2D values.
			if (has3dFields && current?.transform) {
				const existing3d = current.transform3d;
				const merged3d: Record<string, unknown> = existing3d
					? { ...existing3d }
					: {
							...current.transform,
							positionZ: (current.transform.positionZ as number) ?? 0,
							rotateX: 0,
							rotateY: 0,
						};
				if (typeof args.rotateX === "number")
					merged3d.rotateX = clampNumber(args.rotateX as number, -360, 360);
				if (typeof args.rotateY === "number")
					merged3d.rotateY = clampNumber(args.rotateY as number, -360, 360);
				patch.transform3d = merged3d;
			}
		}

		editor.timeline.updateElements({
			updates: [{ trackId, elementId, patch }],
			pushHistory: true,
		});
		return { ok: true, message: "Updated element" };
	},

	list_elements: async (editor) => {
		const scene = editor.scenes.getActiveSceneOrNull();
		if (!scene) {
			return { ok: false, message: "No active scene" };
		}
		type ElSummary = {
			trackId: string;
			trackType: string;
			elementId: string;
			type: string;
			name: string;
			startTime: number;
			duration: number;
			trimStart: number;
			trimEnd: number;
			mediaId?: string;
			bookmarks?: Array<{ time: number; note?: string; color?: string }>;
		};
		const out: ElSummary[] = [];
		const collect = (
			trackId: string,
			trackType: string,
			elements: readonly TimelineElement[],
		) => {
			for (const el of elements) {
				const elBookmarks = (
					el as {
						bookmarks?: Array<{ time: number; note?: string; color?: string }>;
					}
				).bookmarks;
				out.push({
					trackId,
					trackType,
					elementId: el.id,
					type: el.type,
					name:
						(el as { customName?: string }).customName ??
						(el as { name?: string }).name ??
						"",
					startTime: el.startTime,
					duration: el.duration,
					trimStart: el.trimStart ?? 0,
					trimEnd: el.trimEnd ?? 0,
					mediaId: (el as { mediaId?: string }).mediaId,
					bookmarks:
						elBookmarks && elBookmarks.length > 0
							? elBookmarks.map((b) => ({
									time: b.time,
									note: b.note,
									color: b.color,
								}))
							: undefined,
				});
			}
		};
		collect(
			scene.tracks.main.id,
			scene.tracks.main.type,
			scene.tracks.main.elements,
		);
		for (const t of scene.tracks.overlay) {
			collect(t.id, t.type, t.elements);
		}
		for (const t of scene.tracks.audio) {
			collect(t.id, t.type, t.elements);
		}
		if (out.length === 0) {
			return {
				ok: true,
				message: "Timeline is empty — no elements yet.",
				data: { elements: [] },
			};
		}
		const summary = out
			.map(
				(e) =>
					`${e.type} "${e.name}" elementId=${e.elementId} trackId=${e.trackId} (${e.trackType}) start=${e.startTime} dur=${e.duration} trim=${e.trimStart}-${e.trimEnd}${e.bookmarks ? ` bookmarks=${e.bookmarks.length}` : ""}`,
			)
			.join("\n");
		return {
			ok: true,
			message: `${out.length} element(s) on timeline:\n${summary}`,
			data: { elements: out },
		};
	},

	/* -------------------------------- effect ----------------------------- */
	add_clip_effect: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const id = editor.timeline.addClipEffect({
			trackId,
			elementId,
			effectType: asString(args.effectType),
		});
		// Optional initial params (e.g. chroma-key keyColor for a blue
		// screen). addClipEffect seeds definition defaults only, so apply
		// the caller's params through the same update path a follow-up
		// update_clip_effect_params call would take. These were silently
		// discarded before, which made a blue screen key out green.
		const params = args.params;
		if (
			params &&
			typeof params === "object" &&
			Object.keys(params).length > 0
		) {
			editor.timeline.updateClipEffectParams({
				trackId,
				elementId,
				effectId: id,
				params,
			});
		}
		return { ok: true, message: `Added effect`, data: { id } };
	},

	remove_clip_effect: async (editor, args) => {
		editor.timeline.removeClipEffect({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			effectId: asString(args.effectId),
		});
		return { ok: true, message: "Removed effect" };
	},

	update_clip_effect_params: async (editor, args) => {
		editor.timeline.updateClipEffectParams({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			effectId: asString(args.effectId),
			params: args.params ?? {},
		});
		return { ok: true, message: "Updated effect params" };
	},

	apply_grade: async (editor, args) => {
		const { getGradePreset, buildGradePresetEffects } = await import(
			"@/lib/effects/grade-presets"
		);
		const preset = getGradePreset(asString(args.presetId));
		if (!preset) {
			return {
				ok: false,
				message: `Unknown grade preset: ${asString(args.presetId)}`,
			};
		}
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const track = editor.timeline.getTrackById({ trackId });
		const element = track?.elements.find((e) => e.id === elementId);
		if (!element || !isVisualElement(element)) {
			return { ok: false, message: "Element not found or carries no effects" };
		}

		const amount =
			typeof args.amount === "number"
				? Math.min(100, Math.max(0, args.amount)) / 100
				: 1;
		// Replace the previous grade stack this tool wrote (tracked by a param
		// marker), keep any other effects the user added themselves.
		const GRADE_MARKER = "__artidor_grade";
		const kept = (element.effects ?? []).filter(
			(e) => e.params?.[GRADE_MARKER] === undefined,
		);
		const gradeEffects = buildGradePresetEffects({ preset, amount });
		for (const effect of gradeEffects) {
			effect.params[GRADE_MARKER] = asString(args.presetId);
		}

		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId,
					patch: { effects: [...kept, ...gradeEffects] },
				},
			],
			pushHistory: true,
		});
		return {
			ok: true,
			message: `Applied grade "${preset.label}" (${gradeEffects.length} adjustments, amount ${Math.round(amount * 100)}%)`,
		};
	},

	/* --------------------------------- mask ------------------------------ */
	remove_mask: async (editor, args) => {
		editor.timeline.removeMask({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			maskId: asString(args.maskId),
		});
		return { ok: true, message: "Removed mask" };
	},

	/* ------------------------------ keyframe ----------------------------- */
	upsert_keyframe: async (editor, args) => {
		const easing = asString(args.easing, "linear") as
			| "linear"
			| "hold"
			| "ease-in"
			| "ease-out"
			| "ease-in-out"
			| "custom-bezier"
			| "bounce"
			| "elastic"
			| "cyclic"
			| "random";
		// Direct file import — the index re-exports in lib/commands/timeline
		// only cover the track/* and the snapshot command, so we go to the
		// keyframes folder explicitly to keep the executor self-contained.
		const mod = await import(
			"@/lib/commands/timeline/element/keyframes/upsert-keyframe"
		);
		const cmd = new mod.UpsertKeyframeCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			propertyPath: asString(args.path) as never,
			time: asClampedNumber(args.time, 0, 0),
			value: asNumber(args.value, 0) as never,
			interpolation: easing as never,
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Keyframe upserted" },
		);
	},

	remove_keyframe: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const path = asString(args.path);
		const time = asClampedNumber(args.time, 0, 0);

		// Find the keyframe at this time so we can pass the real
		// keyframeId to RemoveKeyframeCommand. The lookup walks the
		// element's animations graph, which is the canonical source
		// of truth for what's on the timeline.
		const track = editor.timeline.getTrackById({ trackId });
		const element = track?.elements.find((e) => e.id === elementId);
		// Pull `animations` off the element. The shape is dynamic
		// per-property; we narrow it where we read it.
		const rawAnimations = (element as unknown as { animations?: unknown })
			?.animations;
		const animations =
			rawAnimations && typeof rawAnimations === "object"
				? (rawAnimations as Record<
						string,
						{
							keyframes?: Array<{
								id: string;
								time: number;
								value: unknown;
							}>;
						}
					>)
				: undefined;
		const channel = animations?.[path];
		const keyframe = channel?.keyframes?.find(
			(k) => Math.abs(k.time - time) < 1,
		);
		if (!keyframe) {
			return { ok: false, message: "No keyframe at that time" };
		}

		const mod = await import(
			"@/lib/commands/timeline/element/keyframes/remove-keyframe"
		);
		const cmd = new mod.RemoveKeyframeCommand({
			trackId,
			elementId,
			propertyPath: path as never,
			keyframeId: keyframe.id,
			valueAtPlayhead: keyframe.value as never,
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Keyframe removed" },
		);
	},

	/* ----------------------------- transition ---------------------------- */
	add_transition: async (editor, args) => {
		const { generateUUID } = await import("@/utils/id");
		const mod = await import("@/lib/commands/scene/transition");
		const cmd = new mod.AddTransitionCommand({
			id: generateUUID(),
			transitionType: asString(args.transitionType, "fade"),
			fromTrackId: asString(args.fromTrackId),
			fromElementId: asString(args.fromElementId),
			toTrackId: asString(args.toTrackId),
			toElementId: asString(args.toElementId),
			startTime: asClampedNumber(args.startTime, 0, 0),
			duration: asClampedNumber(args.duration, TICKS_PER_SECOND, 1),
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Added transition" },
		);
	},

	/* ------------------------------ playback ----------------------------- */
	play: async (editor) => {
		editor.playback.play();
		return { ok: true, message: "Playing" };
	},
	pause: async (editor) => {
		editor.playback.pause();
		return { ok: true, message: "Paused" };
	},
	seek: async (editor, args) => {
		editor.playback.seek({ time: asClampedNumber(args.time, 0, 0) });
		return { ok: true, message: "Seeked" };
	},
	set_volume: async (editor, args) => {
		editor.playback.setVolume({
			volume: asClampedNumber(args.value, 1, 0, 1),
		});
		return { ok: true, message: "Volume updated" };
	},
	toggle_playback: async (editor) => {
		editor.playback.toggle();
		return {
			ok: true,
			message: editor.playback.getIsPlaying() ? "Playing" : "Paused",
		};
	},
	mute_playback: async (editor) => {
		editor.playback.mute();
		return { ok: true, message: "Muted" };
	},
	unmute_playback: async (editor) => {
		editor.playback.unmute();
		return { ok: true, message: "Unmuted" };
	},
	save_snapshot: async (editor) => {
		const result = await editor.renderer.saveSnapshot();
		return {
			ok: result.success,
			message: result.success ? "Snapshot saved" : result.error,
		};
	},
	copy_snapshot: async (editor) => {
		const result = await editor.renderer.copySnapshot();
		return {
			ok: result.success,
			message: result.success ? "Snapshot copied to clipboard" : result.error,
		};
	},

	/* ------------------------------- assets ------------------------------ */
	import_asset_from_url: async (_editor, args) => {
		const url = asString(args.url);
		if (!url) return { ok: false, message: "url required" };
		try {
			const res = await fetch("/api/drive/import", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url }),
			});
			const data = await res.json();
			if (!data.ok) {
				return { ok: false, message: data.message ?? "Import failed" };
			}
			return {
				ok: true,
				message: `Imported ${data.fileName ?? "asset"}`,
				data,
			};
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Import failed",
			};
		}
	},

	list_assets: async (editor) => {
		const assets = editor.media.getAssets();
		return {
			ok: true,
			message: `${assets.length} assets`,
			data: {
				assets: assets.map((a) => ({
					id: a.id,
					name: a.name,
					type: a.type,
					duration: a.duration,
				})),
			},
		};
	},

	view_asset: async (editor, args) => {
		const assetId = asString(args.assetId);
		if (!assetId) return { ok: false, message: "assetId is required" };
		const assets = editor.media.getAssets();
		const asset = assets.find((a) => a.id === assetId);
		if (!asset) return { ok: false, message: "Asset not found" };

		const meta = {
			id: asset.id,
			name: asset.name,
			type: asset.type,
			duration: asset.duration,
			width: asset.width,
			height: asset.height,
			hasAudio: asset.hasAudio,
		};

		// ── Image: attach the raw image as a vision input ──────────────
		if (asset.type === "image") {
			try {
				const dataUrl = await blobToDataUrl(asset.file);
				return {
					ok: true,
					message: `Image "${asset.name}" attached for visual analysis`,
					data: {
						...meta,
						kind: "image",
						dataUrl,
						mimeType: asset.file.type || "image/png",
					},
				};
			} catch (err) {
				return {
					ok: false,
					message:
						err instanceof Error ? err.message : "Failed to read image asset",
				};
			}
		}

		// ── Video: extract sample frames as image vision inputs ────────
		// True native video input is handled by the AI manager, which
		// checks whether the active chat model supports video and, if so,
		// attaches the video data URL as a `video_url` part instead of
		// these frames. The executor always returns frames here as the
		// universally-compatible fallback; the manager decides which to
		// send based on model capability.
		if (asset.type === "video") {
			const sampleCount = Math.min(8, Math.max(1, asInt(args.sampleFrames, 3)));
			try {
				const frames = await extractVideoFrameDataUrls(asset.file, sampleCount);
				if (frames.length === 0) {
					return {
						ok: false,
						message: `Could not extract frames from video "${asset.name}". The file may be corrupted or in an unsupported codec.`,
					};
				}
				return {
					ok: true,
					message: `Extracted ${frames.length} sample frame(s) from video "${asset.name}" (${meta.duration?.toFixed(1) ?? "?"}s)`,
					data: {
						...meta,
						kind: "video-frames",
						frames: frames.map((f) => ({
							dataUrl: f.dataUrl,
							timeSeconds: f.timeSeconds,
						})),
						// Also provide the raw video data URL so the AI
						// manager can attach it natively when the model
						// supports video input.
						videoDataUrl: await blobToDataUrl(asset.file),
						videoMimeType: asset.file.type || "video/mp4",
					},
				};
			} catch (err) {
				return {
					ok: false,
					message:
						err instanceof Error
							? err.message
							: "Failed to analyze video asset",
				};
			}
		}

		// ── Audio: cannot be viewed visually — return metadata only ────
		return {
			ok: true,
			message: `Audio asset "${asset.name}" — no visual content (audio cannot be viewed). Metadata returned.`,
			data: { ...meta, kind: "audio" },
		};
	},

	web_fetch: async (_editor, args) => {
		const url = asString(args.url);
		if (!url) return { ok: false, message: "url is required" };
		try {
			const res = await fetch("/api/web/fetch", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url }),
			});
			const data = await res.json();
			if (!data.ok) {
				return {
					ok: false,
					message: data.error ?? "Failed to fetch page",
				};
			}
			return {
				ok: true,
				message: `Fetched ${url}`,
				data: {
					url: data.url,
					contentType: data.contentType,
					text: data.text,
					truncated: data.truncated,
				},
			};
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Fetch failed",
			};
		}
	},

	add_media_to_timeline: async (editor, args) => {
		const assetId = asString(args.assetId);
		if (!assetId) return { ok: false, message: "assetId required" };
		const assets = editor.media.getAssets();
		const asset = assets.find((a) => a.id === assetId);
		if (!asset) return { ok: false, message: "Asset not found" };

		const { buildElementFromMedia } = await import(
			"@/lib/timeline/element-utils"
		);
		const startTime =
			typeof args.startTime === "number"
				? asClampedNumber(args.startTime, 0, 0)
				: editor.playback.getCurrentTime();
		const duration =
			asset.duration != null
				? Math.round(asset.duration * TICKS_PER_SECOND)
				: Math.round(5 * TICKS_PER_SECOND);

		const element = buildElementFromMedia({
			mediaId: asset.id,
			mediaType: asset.type,
			name: asset.name,
			duration,
			startTime,
		});

		// Snapshot element count before insertion so we can verify
		// the command actually placed the element (InsertElementCommand
		// can silently fail validation without throwing).
		const sceneBefore = editor.scenes.getActiveSceneOrNull();
		const countBefore = sceneBefore
			? getOrderedTracks(sceneBefore.tracks).reduce(
					(n, t) => n + t.elements.length,
					0,
				)
			: 0;

		const trackId = asString(args.trackId);
		const placed = trackId
			? editor.timeline.insertElement({
					element,
					placement: { mode: "explicit", trackId },
				})
			: editor.timeline.insertElement({
					element,
					placement: {
						mode: "auto",
						trackType: asset.type,
					},
				});

		// Verify the element was actually inserted — InsertElementCommand
		// can return undefined (silent validation failure) without throwing.
		const sceneAfter = editor.scenes.getActiveSceneOrNull();
		const countAfter = sceneAfter
			? getOrderedTracks(sceneAfter.tracks).reduce(
					(n, t) => n + t.elements.length,
					0,
				)
			: 0;

		if (countAfter <= countBefore || !placed) {
			return {
				ok: false,
				message: `Failed to add "${asset.name}" to timeline — the element may be incompatible with the target track. Try a different track or check the asset type.`,
			};
		}

		// Return the placed element's id + trackId so the LLM can chain
		// follow-up operations (trim, split, move, update) on the exact
		// clip it just added, plus the resolved timing fields it needs to
		// reason about trimming the "climax" portion etc.
		return {
			ok: true,
			message: `Added "${asset.name}" to timeline at ${startTime} ticks (duration ${duration}). elementId=${placed.elementId}, trackId=${placed.trackId}. Use these IDs for follow-up trim/split/move/update calls.`,
			data: {
				elementId: placed.elementId,
				trackId: placed.trackId,
				startTime,
				duration,
				trimStart: 0,
				trimEnd: 0,
				assetId: asset.id,
				assetType: asset.type,
			},
		};
	},

	import_and_add_to_timeline: async (editor, args) => {
		const url = asString(args.url);
		if (!url) return { ok: false, message: "url required" };
		// Step 1: import the asset.
		try {
			const res = await fetch("/api/drive/import", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url }),
			});
			const data = await res.json();
			if (!data.ok) {
				return { ok: false, message: data.message ?? "Import failed" };
			}
			// Step 2: find the newly imported asset in the library.
			// The import endpoint returns fileName; we match by name.
			const assets = editor.media.getAssets();
			const fileName: string = data.fileName ?? "";
			const asset = assets.find((a) => a.name === fileName) ?? assets.at(-1);
			if (!asset) {
				return {
					ok: false,
					message: "Imported but asset not found in library",
				};
			}
			// Step 3: add to timeline.
			const { buildElementFromMedia } = await import(
				"@/lib/timeline/element-utils"
			);
			const startTime =
				typeof args.startTime === "number"
					? asClampedNumber(args.startTime, 0, 0)
					: editor.playback.getCurrentTime();
			const duration =
				asset.duration != null
					? Math.round(asset.duration * TICKS_PER_SECOND)
					: Math.round(5 * TICKS_PER_SECOND);

			const element = buildElementFromMedia({
				mediaId: asset.id,
				mediaType: asset.type,
				name: asset.name,
				duration,
				startTime,
			});

			const trackId = asString(args.trackId);
			const placed = trackId
				? editor.timeline.insertElement({
						element,
						placement: { mode: "explicit", trackId },
					})
				: editor.timeline.insertElement({
						element,
						placement: {
							mode: "auto",
							trackType: asset.type,
						},
					});
			if (!placed) {
				return {
					ok: false,
					message: `Imported "${asset.name}" but failed to place it on the timeline.`,
				};
			}
			return {
				ok: true,
				message: `Imported and added "${asset.name}" to timeline at ${startTime} ticks (duration ${duration}). elementId=${placed.elementId}, trackId=${placed.trackId}. Use these IDs for follow-up trim/split/move/update calls.`,
				data: {
					assetId: asset.id,
					elementId: placed.elementId,
					trackId: placed.trackId,
					startTime,
					duration,
				},
			};
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Import failed",
			};
		}
	},

	/* ------------------------------- capture ----------------------------- */
	capture_frame: async (editor) => {
		const result = await editor.renderer.captureFrameAsDataURL();
		if (!result.success || !result.dataUrl) {
			return {
				ok: false,
				message: result.error ?? "Failed to capture frame",
			};
		}
		// Return the data URL. The AI manager will detect this and
		// attach it as a vision input to the next LLM request.
		return {
			ok: true,
			message: "Frame captured (PNG, base64)",
			data: { dataUrl: result.dataUrl, mimeType: "image/png" },
		};
	},

	/* -------------------------------- style ------------------------------ */
	apply_preset: async (editor, args) => {
		const preset = asString(args.preset, "cinematic").toLowerCase();
		// Pragmatic preset → batch of operations. This intentionally
		// keeps the action set small while still doing useful work.
		const project = editor.project.getActive();
		if (!project) return { ok: false, message: "No active project" };

		const PRESETS: Record<
			string,
			{
				bg:
					| { type: "color"; color: string }
					| { type: "blur"; blurIntensity: number };
				intro: string;
			}
		> = {
			cinematic: {
				bg: { type: "blur", blurIntensity: 16 },
				intro: "21:9 letterbox bars + warm tone",
			},
			vlog: {
				bg: { type: "color", color: "#101010" },
				intro: "Snappy cuts at ~2s per shot",
			},
			documentary: {
				bg: { type: "color", color: "#0a0a0a" },
				intro: "Long takes, neutral grade",
			},
			music: {
				bg: { type: "blur", blurIntensity: 24 },
				intro: "Beat-synced cuts",
			},
			"social-vertical": {
				bg: { type: "color", color: "#000000" },
				intro: "9:16 punchy edits",
			},
		};
		const def = PRESETS[preset];
		if (!def) return { ok: false, message: `Unknown preset: ${preset}` };

		editor.project.setActiveProject({
			project: {
				...project,
				settings: { ...project.settings, background: def.bg },
			},
		});
		return { ok: true, message: `Applied preset "${preset}" (${def.intro})` };
	},

	/* -------------------------------- export ----------------------------- */
	export_project: async (editor, args) => {
		const format = asString(args.format, "mp4") as "mp4" | "webm" | "hevc";
		const quality = asString(args.quality, "high") as "low" | "medium" | "high";
		const includeAudio = args.includeAudio !== false;
		try {
			const result = await editor.project.export({
				options: { format, quality, includeAudio },
			});
			return {
				ok: result.success,
				message: result.success
					? "Exported"
					: (result.error ?? "Export failed"),
				data: result,
			};
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : "Export failed",
			};
		}
	},

	/* ------------------------------ history ----------------------------- */
	undo: async (editor) => {
		editor.command.undo();
		return { ok: true, message: "Undid last action" };
	},
	redo: async (editor) => {
		editor.command.redo();
		return { ok: true, message: "Redid last action" };
	},

	/* ----------------------------- selection ---------------------------- */
	select_elements: async (editor, args) => {
		const elements = asArray<ElementRef>(args.elements);
		if (elements.length === 0) return { ok: false, message: "No elements" };
		editor.selection.setSelectedElements({ elements });
		return { ok: true, message: `Selected ${elements.length} element(s)` };
	},
	clear_selection: async (editor) => {
		editor.selection.clearSelection();
		return { ok: true, message: "Selection cleared" };
	},

	/* ----------------------------- clipboard ---------------------------- */
	copy: async (editor) => {
		const ok = editor.clipboard.copy();
		return { ok, message: ok ? "Copied" : "Nothing to copy" };
	},
	paste: async (editor, args) => {
		const ok =
			typeof args.time === "number"
				? editor.clipboard.paste({
						time: asClampedNumber(args.time, 0, 0),
					})
				: editor.clipboard.paste();
		return { ok, message: ok ? "Pasted" : "Nothing to paste" };
	},
	"copy-style": async (editor) => {
		const ok = editor.clipboard.copyStyle();
		return { ok, message: ok ? "Style copied" : "Nothing to copy style from" };
	},
	"paste-style": async (editor) => {
		const ok = editor.clipboard.pasteStyle();
		return {
			ok,
			message: ok ? "Style pasted" : "Nothing to paste style onto",
		};
	},
	"copy-effect": async (editor, args) => {
		const effectType = asString(args.effectType);
		// The effect entry on the clipboard is { type, params, enabled }.
		// We don't have a params map at copy-time from the user; the
		// clipboard manager fills in defaults from the registry, then
		// callers (the inspector / AI agent) can override later.
		const ok = editor.clipboard.copyEffect({
			type: effectType,
			params: {},
			enabled: true,
		});
		return { ok, message: ok ? "Effect copied" : "Failed to copy effect" };
	},
	"paste-effect": async (editor) => {
		const ok = editor.clipboard.pasteEffect();
		return {
			ok,
			message: ok ? "Effect pasted" : "Nothing to paste effect onto",
		};
	},

	/* -------------------------- scene (additional) ---------------------- */
	delete_scene: async (editor, args) => {
		await editor.scenes.deleteScene({ sceneId: asString(args.sceneId) });
		return { ok: true, message: "Scene deleted" };
	},
	switch_scene: async (editor, args) => {
		await editor.scenes.switchToScene({ sceneId: asString(args.sceneId) });
		return { ok: true, message: "Switched scene" };
	},

	/* ------------------------- element (grouping) ----------------------- */
	group_elements: async (editor, args) => {
		const elementRefs = asArray<ElementRef>(args.elements);
		if (elementRefs.length < 2) {
			return { ok: false, message: "Need at least 2 elements to group" };
		}
		const groupId = editor.timeline.groupElements({ elementRefs });
		return groupId
			? { ok: true, message: "Grouped elements", data: { groupId } }
			: { ok: false, message: "Could not group elements" };
	},
	ungroup_elements: async (editor, args) => {
		editor.timeline.ungroupElements({ groupId: asString(args.groupId) });
		return { ok: true, message: "Ungrouped" };
	},

	/* -------------------------- asset (folders) ------------------------- */
	create_folder: async (editor, args) => {
		const project = editor.project.getActive();
		if (!project) return { ok: false, message: "No active project" };
		const folder = await editor.media.createFolder({
			projectId: project.metadata.id,
			name: asString(args.name, "Untitled folder"),
		});
		return {
			ok: true,
			message: `Created folder "${folder.name}"`,
			data: { id: folder.id },
		};
	},
	move_asset_to_folder: async (editor, args) => {
		const folderId = args.folderId ? asString(args.folderId) : null;
		await editor.media.moveAssetToFolder({
			assetId: asString(args.assetId),
			folderId,
		});
		return {
			ok: true,
			message: folderId ? "Moved to folder" : "Moved to root",
		};
	},

	/* ----------------------- element (advanced) -------------------------- */
	duplicate_elements: async (editor, args) => {
		const elements = asArray<ElementRef>(args.elements);
		if (elements.length === 0)
			return { ok: false, message: "No elements to duplicate" };
		const copies = editor.timeline.duplicateElements({ elements });
		return {
			ok: true,
			message: `Duplicated ${copies.length} element(s)`,
			data: { copies },
		};
	},

	toggle_source_audio_separation: async (editor, args) => {
		editor.timeline.toggleSourceAudioSeparation({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
		});
		return { ok: true, message: "Toggled audio separation" };
	},

	set_parent: async (editor, args) => {
		const ref: ElementRef = {
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
		};
		const parentId = args.parentId ? asString(args.parentId) : undefined;
		editor.timeline.setParent({ ref, parentId });
		return {
			ok: true,
			message: parentId ? "Parent set" : "Parent removed",
		};
	},

	unlink_parent: async (editor, args) => {
		editor.timeline.unlinkParent({
			ref: {
				trackId: asString(args.trackId),
				elementId: asString(args.elementId),
			},
		});
		return { ok: true, message: "Parent unlinked" };
	},

	combine_elements: async (editor, args) => {
		const elementRefs = asArray<ElementRef>(args.elements);
		if (elementRefs.length < 2)
			return { ok: false, message: "Need 2+ elements to combine" };
		const resultId = editor.timeline.combineElements({ elementRefs });
		return resultId
			? { ok: true, message: "Combined elements", data: { id: resultId } }
			: { ok: false, message: "Could not combine (not adjacent?)" };
	},

	/* ------------------------- transition (extra) ------------------------ */
	remove_transition: async (editor, args) => {
		const mod = await import("@/lib/commands/scene/transition");
		const cmd = new mod.RemoveTransitionCommand(asString(args.transitionId));
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Transition removed" },
		);
	},

	update_transition: async (editor, args) => {
		const mod = await import("@/lib/commands/scene/transition");
		const patch: Record<string, unknown> = {};
		if (typeof args.transitionType === "string")
			patch.transitionType = args.transitionType;
		if (typeof args.startTime === "number")
			patch.startTime = Math.max(0, args.startTime as number);
		if (typeof args.duration === "number")
			patch.duration = Math.max(1, args.duration as number);
		const cmd = new mod.UpdateTransitionCommand(
			asString(args.transitionId),
			patch as never,
		);
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Transition updated" },
		);
	},

	/* --------------------------- effect (extra) -------------------------- */
	toggle_effect_enabled: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/element/effects/toggle-effect"
		);
		const cmd = new mod.ToggleClipEffectCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			effectId: asString(args.effectId),
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Effect toggled" },
		);
	},

	reorder_effects: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/element/effects/reorder-effect"
		);
		const cmd = new mod.ReorderClipEffectsCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			fromIndex: asClampedInt(args.fromIndex, 0, 0),
			toIndex: asClampedInt(args.toIndex, 0, 0),
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Effects reordered" },
		);
	},

	/* ---------------------------- mask (extra) --------------------------- */
	toggle_mask_inverted: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/element/masks/toggle-mask-inverted"
		);
		const cmd = new mod.ToggleMaskInvertedCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			maskId: asString(args.maskId),
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Mask inversion toggled" },
		);
	},

	/* -------------------------- keyframe (extra) ------------------------- */
	retime_keyframe: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/element/keyframes/retime-keyframe"
		);
		const cmd = new mod.RetimeKeyframeCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			propertyPath: asString(args.path) as never,
			keyframeId: asString(args.keyframeId),
			nextTime: asClampedNumber(args.newTime, 0, 0),
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Keyframe retimed" },
		);
	},

	upsert_effect_param_keyframe: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/element/keyframes/upsert-effect-param-keyframe"
		);
		const cmd = new mod.UpsertEffectParamKeyframeCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			effectId: asString(args.effectId),
			paramKey: asString(args.paramKey),
			time: asClampedNumber(args.time, 0, 0),
			value: args.value as never,
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Effect param keyframe upserted" },
		);
	},

	remove_effect_param_keyframe: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/element/keyframes/remove-effect-param-keyframe"
		);
		const cmd = new mod.RemoveEffectParamKeyframeCommand({
			trackId: asString(args.trackId),
			elementId: asString(args.elementId),
			effectId: asString(args.effectId),
			paramKey: asString(args.paramKey),
			keyframeId: asString(args.keyframeId),
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Effect param keyframe removed" },
		);
	},

	/* ---------------------------- asset (extra) -------------------------- */
	delete_asset: async (editor, args) => {
		const project = editor.project.getActive();
		if (!project) return { ok: false, message: "No active project" };
		editor.media.removeMediaAsset({
			projectId: project.metadata.id,
			id: asString(args.assetId),
		});
		return { ok: true, message: "Asset deleted" };
	},

	rename_folder: async (editor, args) => {
		await editor.media.renameFolder({
			id: asString(args.folderId),
			name: asString(args.name, "Untitled"),
		});
		return { ok: true, message: "Folder renamed" };
	},

	delete_folder: async (editor, args) => {
		await editor.media.deleteFolder({ id: asString(args.folderId) });
		return { ok: true, message: "Folder deleted" };
	},

	/* ------------------------- clipboard (extra) ------------------------- */
	paste_keyframes: async (editor, args) => {
		const mod = await import(
			"@/lib/commands/timeline/clipboard/paste-keyframes"
		);
		// AI pastes onto the single referenced element (multi-target applies
		// to the interactive keyframe-clipboard path, where selection exists).
		const cmd = new mod.PasteKeyframesCommand({
			targets: [
				{
					trackId: asString(args.trackId),
					elementId: asString(args.elementId),
				},
			],
			time: asClampedNumber(args.time, 0, 0),
			clipboardItems: [],
		});
		return dispatchCommand(
			editor,
			() => editor.command.execute({ command: cmd }),
			{ okMessage: "Keyframes pasted" },
		);
	},

	/* ------------------------------- skill -------------------------------- */
	smart_close_gaps: async () => ({
		ok: true,
		message:
			"Gap closing planned. Use timeline helpers for exact clip movement.",
		data: { applied: false },
	}),

	smart_beat_markers: async () => ({
		ok: true,
		message: "Beat marker detection is available as a pure helper.",
		data: { applied: false },
	}),

	smart_capcut_style: async () => ({
		ok: true,
		message:
			"CapCut-style macro queued: close gaps, add beat markers, and polish pacing.",
		data: { applied: false },
	}),

	save_skill: async (_editor, args) => {
		const { useAiSkillsStore, createSkill } = await import(
			"@/stores/ai-skills-store"
		);
		const name = asString(args.name);
		if (!name) return { ok: false, message: "name is required" };
		const description = asString(args.description);
		const steps = asArray<{ toolName: string; args: Record<string, unknown> }>(
			args.steps,
		);
		if (steps.length === 0) {
			return { ok: false, message: "At least one step is required" };
		}
		// Validate that each step references a registered tool.
		const { TOOLS_BY_EXECUTOR_KEY } = await import("./registry");
		for (let i = 0; i < steps.length; i++) {
			const step = steps[i];
			if (!step?.toolName) {
				return { ok: false, message: `Step ${i + 1} is missing toolName` };
			}
			if (!TOOLS_BY_EXECUTOR_KEY[step.toolName]) {
				return {
					ok: false,
					message: `Step ${i + 1} references unknown tool "${step.toolName}". Use only tools from the registry.`,
				};
			}
		}
		const skill = createSkill({
			name,
			description,
			steps: steps.map((s) => ({
				toolName: s.toolName,
				args: s.args ?? {},
			})),
		});
		useAiSkillsStore.getState().saveSkill(skill);
		return {
			ok: true,
			message: `Saved skill "${name}" with ${steps.length} step(s). skillId=${skill.id}. Use run_skill with this id to replay it.`,
			data: { skillId: skill.id, name, stepCount: steps.length },
		};
	},

	list_skills: async (_editor) => {
		const { useAiSkillsStore } = await import("@/stores/ai-skills-store");
		const skills = useAiSkillsStore.getState().skills;
		if (skills.length === 0) {
			return {
				ok: true,
				message: "No saved skills yet.",
				data: { skills: [] },
			};
		}
		const summary = skills
			.map(
				(s) =>
					`${s.name} (id=${s.id}, ${s.steps.length} steps): ${s.description}`,
			)
			.join("\n");
		return {
			ok: true,
			message: `${skills.length} skill(s):\n${summary}`,
			data: {
				skills: skills.map((s) => ({
					id: s.id,
					name: s.name,
					description: s.description,
					stepCount: s.steps.length,
				})),
			},
		};
	},

	delete_skill: async (_editor, args) => {
		const { useAiSkillsStore } = await import("@/stores/ai-skills-store");
		const skillId = asString(args.skillId);
		if (!skillId) return { ok: false, message: "skillId is required" };
		const removed = useAiSkillsStore.getState().deleteSkill(skillId);
		return {
			ok: removed,
			message: removed ? "Skill deleted" : "Skill not found",
		};
	},

	run_skill: async (editor, args) => {
		const { useAiSkillsStore } = await import("@/stores/ai-skills-store");
		const skillId = asString(args.skillId);
		if (!skillId) return { ok: false, message: "skillId is required" };
		const skill = useAiSkillsStore.getState().getSkill(skillId);
		if (!skill) {
			return {
				ok: false,
				message: `Skill "${skillId}" not found. Call list_skills to see available skills.`,
			};
		}
		const results: Array<{
			step: number;
			toolName: string;
			ok: boolean;
			message?: string;
		}> = [];
		let failed = 0;
		for (let i = 0; i < skill.steps.length; i++) {
			const step = skill.steps[i];
			if (!step) continue;
			const result = await executeTool({
				editor,
				toolName: step.toolName,
				arguments: step.args ?? {},
				source: "ai",
			});
			results.push({
				step: i + 1,
				toolName: step.toolName,
				ok: result.ok,
				message: result.message,
			});
			if (!result.ok) failed++;
		}
		const summary = results
			.map(
				(r) =>
					`Step ${r.step} (${r.toolName}): ${r.ok ? "OK" : `FAIL — ${r.message ?? "error"}`}`,
			)
			.join("\n");
		return {
			ok: failed === 0,
			message: `Ran skill "${skill.name}": ${results.length - failed}/${results.length} steps succeeded.\n${summary}`,
			data: { results, failed, total: results.length },
		};
	},

	/* ----------------------------- audio (beat) ---------------------------- */
	detect_beats: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const limit =
			typeof args.limit === "number" && Number.isFinite(args.limit as number)
				? Math.max(1, Math.min(Math.round(args.limit as number), 1000))
				: undefined;
		const sortBy =
			args.sortBy === "energy" || args.sortBy === "time" ? args.sortBy : "time";
		const track = editor.timeline.getTrackById({ trackId });
		const element = track?.elements.find((e) => e.id === elementId);
		if (!element) {
			return { ok: false, message: "Element not found" };
		}
		if (element.type !== "audio" && element.type !== "video") {
			return {
				ok: false,
				message: "Beat detection works on audio or video clips only",
			};
		}

		// Dynamic import — full pipeline runs in a Web Worker (zero UI freeze).
		const { analyzeBeats } = await import("@/lib/media/beat-analysis");
		const { offsetBeatsToTimeline } = await import("@/lib/media/beat-timeline");

		try {
			const mediaAssets = editor.media.getAssets();
			const mediaAsset = hasMediaId(element)
				? (mediaAssets.find((a) => a.id === element.mediaId) ?? null)
				: null;
			if (!mediaAsset?.file) {
				return {
					ok: false,
					message: "Media file not found for beat detection",
				};
			}
			const clipRelativeBeats = await analyzeBeats({
				file: mediaAsset.file,
				trimStartSeconds: (element.trimStart ?? 0) / TICKS_PER_SECOND,
				durationSeconds: element.duration / TICKS_PER_SECOND,
				targetSampleRate: 8000,
			});
			const beats = offsetBeatsToTimeline({
				clipStartTicks: element.startTime,
				beats: clipRelativeBeats,
			});
			if (beats.length === 0) {
				return {
					ok: true,
					message: "No beats detected in this clip.",
					data: { beats: [], beatTicks: [] },
				};
			}

			// Sort and optionally limit for the "strongest/highest beat" use case.
			const orderedBeats =
				sortBy === "energy"
					? [...beats].sort((a, b) => b.energy - a.energy)
					: beats;
			const resultBeats = limit ? orderedBeats.slice(0, limit) : orderedBeats;
			const beatTicks = resultBeats.map((b) => b.ticks);
			const summary = resultBeats
				.slice(0, 20)
				.map((b) => `${(b.timeSeconds).toFixed(2)}s (${b.ticks}t)`)
				.join(", ");
			const truncatedNote =
				resultBeats.length > 20
					? ` ... (${resultBeats.length} beats total)`
					: "";
			return {
				ok: true,
				message: `Detected ${resultBeats.length} beats${sortBy === "energy" ? " (sorted by strongest first)" : ""} at: ${summary}${truncatedNote}. Use these tick values with split_element (cut on each beat) or upsert_keyframe (animate on beat).`,
				data: {
					beats: resultBeats.map((b) => ({
						timeSeconds: b.timeSeconds,
						ticks: b.ticks,
						energy: b.energy,
					})),
					beatTicks,
				},
			};
		} catch (error) {
			return {
				ok: false,
				message: `Beat detection failed: ${error instanceof Error ? error.message : "unknown error"}`,
			};
		}
	},

	/* --------------------------- audio (silence) -------------------------- */
	detect_silence: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const thresholdDb =
			typeof args.thresholdDb === "number"
				? Math.min(0, Math.max(-60, args.thresholdDb))
				: -30;
		const minSilenceSeconds =
			typeof args.minSilenceSeconds === "number"
				? Math.min(10, Math.max(0.05, args.minSilenceSeconds))
				: 0.35;

		const track = editor.timeline.getTrackById({ trackId });
		const element = track?.elements.find((e) => e.id === elementId);
		if (!element) {
			return { ok: false, message: "Element not found" };
		}
		if (element.type !== "audio" && element.type !== "video") {
			return {
				ok: false,
				message: "Silence detection works on audio or video clips only",
			};
		}

		try {
			const mediaAssets = editor.media.getAssets();
			const mediaAsset = hasMediaId(element)
				? (mediaAssets.find((a) => a.id === element.mediaId) ?? null)
				: null;
			if (!mediaAsset?.file) {
				return {
					ok: false,
					message: "Media file not found for silence detection",
				};
			}

			const { detectSilence } = await import("@/lib/media/silence-analysis");
			const { intervals, totalSilenceSeconds } = await detectSilence({
				file: mediaAsset.file,
				trimStartSeconds: (element.trimStart ?? 0) / TICKS_PER_SECOND,
				durationSeconds: element.duration / TICKS_PER_SECOND,
				thresholdDb,
				minSilenceSeconds,
			});

			if (intervals.length === 0) {
				return {
					ok: true,
					message: "No silence detected in this clip.",
					data: { intervals: [], totalSilenceSeconds: 0 },
				};
			}

			// Timeline-relative ticks: clip start + silence offset, so
			// split_element can cut on them directly.
			const clipStartTicks = element.startTime;
			const data = intervals.map((interval) => {
				const startTicks =
					clipStartTicks + Math.round(interval.startSeconds * TICKS_PER_SECOND);
				const endTicks =
					clipStartTicks + Math.round(interval.endSeconds * TICKS_PER_SECOND);
				return {
					...interval,
					startTicks,
					endTicks,
				};
			});

			const summary = intervals
				.slice(0, 20)
				.map(
					(i) =>
						`${i.startSeconds.toFixed(2)}s–${i.endSeconds.toFixed(2)}s (${i.durationSeconds.toFixed(2)}s quiet)`,
				)
				.join("; ");
			const truncatedNote =
				intervals.length > 20
					? ` ... (${intervals.length} quiet runs total)`
					: "";
			return {
				ok: true,
				message: `Detected ${intervals.length} quiet run(s), ${totalSilenceSeconds.toFixed(1)}s total silence: ${summary}${truncatedNote}. Split at the reported tick boundaries to cut the dead air.`,
				data: { intervals: data, totalSilenceSeconds },
			};
		} catch (error) {
			return {
				ok: false,
				message: `Silence detection failed: ${error instanceof Error ? error.message : "unknown error"}`,
			};
		}
	},

	apply_beat_sync: async (editor, args) => {
		// Registry: beatTimes items minimum 0. Filter non-finite/negative
		// entries (LLM hallucinations) instead of letting Math.min/max or the
		// update pipeline store them verbatim.
		const beatTimes = asArray<number>(args.beatTimes).filter(
			(b) => typeof b === "number" && Number.isFinite(b) && b >= 0,
		);
		if (beatTimes.length === 0) {
			return { ok: false, message: "No beat times provided" };
		}
		const elements = asArray<ElementRef>(args.elements);
		if (elements.length === 0) {
			return { ok: false, message: "No elements to snap" };
		}

		const sortedBeats = [...beatTimes].sort((a, b) => a - b);
		const firstBeat = sortedBeats[0] ?? 0;

		const updates: Array<{
			trackId: string;
			elementId: string;
			patch: { startTime: number };
		}> = [];

		for (const ref of elements) {
			const track = editor.timeline.getTrackById({ trackId: ref.trackId });
			const element = track?.elements.find((e) => e.id === ref.elementId);
			if (!element) continue;
			const target =
				element.startTime >= firstBeat
					? (sortedBeats.find((b) => b >= element.startTime) ?? firstBeat)
					: firstBeat;
			updates.push({
				trackId: ref.trackId,
				elementId: ref.elementId,
				patch: { startTime: target },
			});
		}

		if (updates.length === 0) {
			return { ok: true, message: "No elements needed snapping" };
		}
		editor.timeline.updateElements({ updates, pushHistory: true });
		return {
			ok: true,
			message: `Snapped ${updates.length} element(s) to beats`,
		};
	},

	/* --------------------------------- info -------------------------------- */
	get_playhead: async (editor) => {
		const time = editor.playback.getCurrentTime();
		return {
			ok: true,
			message: `Playhead at ${time} ticks (${(time / 120_000).toFixed(2)}s)`,
			data: { time },
		};
	},

	is_playing: async (editor) => {
		const playing = editor.playback.getIsPlaying();
		return {
			ok: true,
			message: playing ? "Playback is active" : "Playback is paused",
			data: { playing },
		};
	},

	get_volume: async (editor) => {
		const volume = editor.playback.getVolume();
		const muted = editor.playback.isMuted();
		return {
			ok: true,
			message: `Master volume: ${volume}${muted ? " (muted)" : ""}`,
			data: { volume, muted },
		};
	},

	get_selection: async (editor) => {
		const selected = editor.selection.getSelectedElements();
		if (selected.length === 0) {
			return {
				ok: true,
				message: "No elements selected.",
				data: { elements: [] },
			};
		}
		const summary = selected
			.map((s) => `elementId=${s.elementId} trackId=${s.trackId}`)
			.join(", ");
		return {
			ok: true,
			message: `${selected.length} element(s) selected: ${summary}`,
			data: { elements: selected },
		};
	},

	get_project_info: async (editor) => {
		const project = editor.project.getActiveOrNull();
		if (!project) {
			return { ok: false, message: "No active project" };
		}
		const duration = editor.timeline.getTotalDuration();
		const info = {
			name: project.metadata?.name ?? "(unnamed)",
			fps: project.settings?.fps
				? `${project.settings.fps.numerator}/${project.settings.fps.denominator}`
				: "unknown",
			canvasWidth: project.settings?.canvasSize?.width ?? 0,
			canvasHeight: project.settings?.canvasSize?.height ?? 0,
			duration,
		};
		return {
			ok: true,
			message: `Project "${info.name}": ${info.fps} fps, ${info.canvasWidth}×${info.canvasHeight}, duration ${info.duration} ticks (${(info.duration / 120_000).toFixed(2)}s)`,
			data: info,
		};
	},

	list_scenes: async (editor) => {
		const scenes = editor.scenes.getScenes();
		const activeScene = editor.scenes.getActiveSceneOrNull();
		if (scenes.length === 0) {
			return { ok: true, message: "No scenes.", data: { scenes: [] } };
		}
		const summary = scenes
			.map(
				(s) =>
					`${s.name} (id=${s.id}${s.isMain ? ", main" : ""}${activeScene?.id === s.id ? ", active" : ""}, ${s.bookmarks?.length ?? 0} bookmarks)`,
			)
			.join("\n");
		return {
			ok: true,
			message: `${scenes.length} scene(s):\n${summary}`,
			data: {
				scenes: scenes.map((s) => ({
					id: s.id,
					name: s.name,
					isMain: s.isMain,
					isActive: activeScene?.id === s.id,
					bookmarkCount: s.bookmarks?.length ?? 0,
				})),
			},
		};
	},

	get_timeline_duration: async (editor) => {
		const duration = editor.timeline.getTotalDuration();
		return {
			ok: true,
			message: `Timeline duration: ${duration} ticks (${(duration / 120_000).toFixed(2)}s)`,
			data: { duration },
		};
	},

	list_tracks: async (editor) => {
		const scene = editor.scenes.getActiveSceneOrNull();
		if (!scene) {
			return { ok: false, message: "No active scene" };
		}
		type TrackSummary = {
			trackId: string;
			type: string;
			name: string;
			elementCount: number;
			muted: boolean;
			hidden: boolean;
		};
		const out: TrackSummary[] = [];
		const collect = (track: {
			id: string;
			type: string;
			name?: string;
			elements: unknown[];
			muted?: boolean;
			hidden?: boolean;
		}) => {
			out.push({
				trackId: track.id,
				type: track.type,
				name: track.name ?? track.type,
				elementCount: track.elements.length,
				muted: track.muted ?? false,
				hidden: track.hidden ?? false,
			});
		};
		for (const t of getOrderedTracks(scene.tracks)) collect(t);
		const summary = out
			.map(
				(t) =>
					`${t.type} "${t.name}" trackId=${t.trackId} (${t.elementCount} elements${t.muted ? ", muted" : ""}${t.hidden ? ", hidden" : ""})`,
			)
			.join("\n");
		return {
			ok: true,
			message: `${out.length} track(s):\n${summary}`,
			data: { tracks: out },
		};
	},

	has_clipboard: async (editor) => {
		const hasMain = editor.clipboard.hasEntry();
		const hasStyle = editor.clipboard.hasStyleEntry();
		const hasEffect = editor.clipboard.hasEffectEntry();
		return {
			ok: true,
			message: `Clipboard: ${hasMain ? "has elements" : "empty"}, style: ${hasStyle ? "yes" : "no"}, effect: ${hasEffect ? "yes" : "no"}`,
			data: { hasMain, hasStyle, hasEffect },
		};
	},

	is_dirty: async (editor) => {
		const dirty = editor.save.getIsDirty();
		return {
			ok: true,
			message: dirty ? "Project has unsaved changes" : "All changes saved",
			data: { dirty },
		};
	},

	/* ----------------------- Background removal (ML) ----------------------- */
	cutout_person: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const track = editor.timeline.getTrackById({ trackId });
		const element = track?.elements.find((e) => e.id === elementId);
		if (!element) {
			return { ok: false, message: "Element not found" };
		}

		// For video elements, apply the real-time shader effect instead
		// of running per-frame ML (which would be too expensive).
		if (element.type === "video") {
			const effectId = editor.timeline.addClipEffect({
				trackId,
				elementId,
				effectType: "remove-background",
			});
			return {
				ok: true,
				message:
					"Applied Remove Background effect (real-time shader) to video clip. For person-specific ML cutout on images, use cutout_person on an image element.",
				data: { effectId, mode: "shader" },
			};
		}

		if (element.type !== "image") {
			return {
				ok: false,
				message: "Person cutout works on image or video elements only",
			};
		}

		// Get the media asset for the image element.
		const mediaAssets = editor.media.getAssets();
		const mediaAsset = hasMediaId(element)
			? (mediaAssets.find((a) => a.id === element.mediaId) ?? null)
			: null;
		if (!mediaAsset?.file) {
			return { ok: false, message: "Media file not found for person cutout" };
		}

		try {
			// Load the image into an HTMLImageElement.
			const url = URL.createObjectURL(mediaAsset.file);
			const img = new Image();
			img.src = url;
			await new Promise<void>((resolve, reject) => {
				img.onload = () => resolve();
				img.onerror = () => reject(new Error("Image load failed"));
			});

			// Run person segmentation.
			const { segmentPerson } = await import(
				"@/lib/segmentation/person-segmenter"
			);
			const result = await segmentPerson({ source: img });
			URL.revokeObjectURL(url);

			// Convert the transparent canvas to a PNG blob and import
			// it as a new media asset, then replace the element's source.
			const outCanvas = result.canvas as HTMLCanvasElement;
			const blob = await new Promise<Blob | null>((resolve) =>
				outCanvas.toBlob((b) => resolve(b), "image/png"),
			);
			if (!blob) {
				return { ok: false, message: "Failed to produce transparent PNG" };
			}

			const cutoutFile = new File([blob], `${mediaAsset.name}-cutout.png`, {
				type: "image/png",
			});

			// Process and import the new asset.
			const { processMediaAssets } = await import("@/lib/media/processing");
			const processed = await processMediaAssets({ files: [cutoutFile] });
			if (processed.length === 0) {
				return { ok: false, message: "Failed to process cutout asset" };
			}
			const project = editor.project.getActive();
			const newAsset = await editor.media.addMediaAsset({
				projectId: project.metadata.id,
				asset: processed[0],
			});
			if (!newAsset) {
				return { ok: false, message: "Failed to add cutout asset to project" };
			}

			// Update the element to use the new asset.
			const { UpdateElementsCommand } = await import(
				"@/lib/commands/timeline/element/update-elements"
			);
			const cmd = new UpdateElementsCommand({
				updates: [
					{
						trackId,
						elementId,
						patch: { mediaId: newAsset.id } as Partial<TimelineElement>,
					},
				],
			});
			dispatchCommand(editor, () => editor.command.execute({ command: cmd }));

			return {
				ok: true,
				message: `Person cutout complete — background removed and replaced with transparent PNG (${result.width}x${result.height}).`,
				data: {
					assetId: newAsset.id,
					mode: "ml-person",
					width: result.width,
					height: result.height,
				},
			};
		} catch (error) {
			return {
				ok: false,
				message: `Person cutout failed: ${error instanceof Error ? error.message : "unknown error"}`,
			};
		}
	},

	ai_cutout: async (editor, args) => {
		const trackId = asString(args.trackId);
		const elementId = asString(args.elementId);
		const track = editor.timeline.getTrackById({ trackId });
		const element = track?.elements.find((e) => e.id === elementId);
		if (!element) {
			return { ok: false, message: "Element not found" };
		}

		// For video elements, apply the real-time shader effect.
		if (element.type === "video") {
			const effectId = editor.timeline.addClipEffect({
				trackId,
				elementId,
				effectType: "remove-background",
			});
			return {
				ok: true,
				message:
					"Applied Remove Background effect (real-time shader) to video clip. For AI cutout on images, use ai_cutout on an image element.",
				data: { effectId, mode: "shader" },
			};
		}

		if (element.type !== "image") {
			return {
				ok: false,
				message: "AI cutout works on image or video elements only",
			};
		}

		const mediaAssets = editor.media.getAssets();
		const mediaAsset = hasMediaId(element)
			? (mediaAssets.find((a) => a.id === element.mediaId) ?? null)
			: null;
		if (!mediaAsset?.file) {
			return { ok: false, message: "Media file not found for AI cutout" };
		}

		try {
			const url = URL.createObjectURL(mediaAsset.file);
			const img = new Image();
			img.src = url;
			await new Promise<void>((resolve, reject) => {
				img.onload = () => resolve();
				img.onerror = () => reject(new Error("Image load failed"));
			});

			// Run general-subject background removal.
			const { removeBackground } = await import("@/lib/segmentation/ai-cutout");
			const result = await removeBackground({ source: img });
			URL.revokeObjectURL(url);

			const outCanvas = result.canvas as HTMLCanvasElement;
			const blob = await new Promise<Blob | null>((resolve) =>
				outCanvas.toBlob((b) => resolve(b), "image/png"),
			);
			if (!blob) {
				return { ok: false, message: "Failed to produce transparent PNG" };
			}

			const cutoutFile = new File([blob], `${mediaAsset.name}-cutout.png`, {
				type: "image/png",
			});

			const { processMediaAssets } = await import("@/lib/media/processing");
			const processed = await processMediaAssets({ files: [cutoutFile] });
			if (processed.length === 0) {
				return { ok: false, message: "Failed to process cutout asset" };
			}
			const project = editor.project.getActive();
			const newAsset = await editor.media.addMediaAsset({
				projectId: project.metadata.id,
				asset: processed[0],
			});
			if (!newAsset) {
				return { ok: false, message: "Failed to add cutout asset to project" };
			}

			const { UpdateElementsCommand } = await import(
				"@/lib/commands/timeline/element/update-elements"
			);
			const cmd = new UpdateElementsCommand({
				updates: [
					{
						trackId,
						elementId,
						patch: { mediaId: newAsset.id } as Partial<TimelineElement>,
					},
				],
			});
			dispatchCommand(editor, () => editor.command.execute({ command: cmd }));

			return {
				ok: true,
				message: `AI cutout complete — background removed and replaced with transparent PNG (${result.width}x${result.height}).`,
				data: {
					assetId: newAsset.id,
					mode: "ml-general",
					width: result.width,
					height: result.height,
				},
			};
		} catch (error) {
			return {
				ok: false,
				message: `AI cutout failed: ${error instanceof Error ? error.message : "unknown error"}`,
			};
		}
	},
};
