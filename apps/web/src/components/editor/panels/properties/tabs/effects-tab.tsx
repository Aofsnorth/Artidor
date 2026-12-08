"use client";

import { useState } from "react";
import type { ParamValues } from "@/lib/params";
import type { Effect } from "@/lib/effects/types";
import type { EffectElement, VisualElement } from "@/lib/timeline";
import { effectsRegistry } from "@/lib/effects";
import { useEditor } from "@/hooks/use-editor";
import { useElementPreview } from "@/hooks/use-element-preview";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
	SectionFields,
} from "@/components/section";
import { PropertyParamField } from "../components/property-param-field";
import { Button } from "@/components/ui/button";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Delete02Icon,
	ViewIcon,
	ViewOffSlashIcon,
	MagicWand05Icon,
	Copy01Icon,
	ClipboardIcon,
	Add01Icon,
} from "@hugeicons/core-free-icons";
import { cn } from "@/utils/ui";
import { Separator } from "@/components/ui/separator";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAssetsPanelStore } from "@/stores/assets-panel-store";
import { CopyPasteButtons } from "../components/copy-paste-buttons";

/**
 * Keying effects offered one-click in this tab. Green-screen removal is the
 * most common reason to open Effects on a clip, and the only other attach
 * path was a precision drag from the Assets panel onto the timeline clip —
 * undiscoverable enough that testers reported "where is the green screen?"
 * with the clip selected and the Chroma Key card in plain sight.
 */
const KEYING_EFFECTS = [
	{ type: "chroma-key", label: "Chroma Key (Green Screen)" },
	{ type: "remove-background", label: "Remove Background" },
] as const;

export function StandaloneEffectTab({
	element,
	trackId,
}: {
	element: EffectElement;
	trackId: string;
}) {
	const { renderElement, previewUpdates, commit } = useElementPreview({
		trackId,
		elementId: element.id,
		fallback: element,
	});

	const effect: Effect = {
		id: element.id,
		type: element.effectType,
		params: element.params,
		enabled: true,
	};

	const previewParam = (key: string) => (value: number | string | boolean) => {
		previewUpdates({
			params: { ...(renderElement as EffectElement).params, [key]: value },
		});
	};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center">
				<SectionTitle>Effect</SectionTitle>
			</div>
			<div className="flex flex-col gap-3 px-3.5 py-3">
				<EffectSection
					effect={effect}
					renderParams={(renderElement as EffectElement).params}
					previewParam={previewParam}
					onCommit={commit}
				/>
			</div>
		</div>
	);
}

export function ClipEffectsTab({
	element,
	trackId,
}: {
	element: VisualElement;
	trackId: string;
}) {
	const [dragIndex, setDragIndex] = useState<number | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);
	const editor = useEditor();
	const { renderElement, previewUpdates, commit } = useElementPreview({
		trackId,
		elementId: element.id,
		fallback: element,
	});

	// Read the list from the live preview element, not the `element` prop:
	// the tab content is memo-wrapped and the prop object can stay stale
	// after addClipEffect replaces the clip in the store, which left a
	// just-added effect invisible until reselection.
	const effects: Effect[] =
		(renderElement as VisualElement).effects ?? element.effects ?? [];

	const getRenderParams = ({ effectId }: { effectId: string }): ParamValues => {
		return (
			(renderElement as VisualElement).effects?.find((ef) => ef.id === effectId)
				?.params ??
			effects.find((ef) => ef.id === effectId)?.params ??
			{}
		);
	};

	const buildPreviewParam =
		(effectId: string) =>
		(key: string) =>
		(value: number | string | boolean) => {
			const updatedEffects = (
				(renderElement as VisualElement).effects ?? []
			).map((existing) =>
				existing.id !== effectId
					? existing
					: { ...existing, params: { ...existing.params, [key]: value } },
			);
			previewUpdates({ effects: updatedEffects });
		};

	const handleDragStart = ({ index }: { index: number }) => setDragIndex(index);

	const handleDragOver = ({
		event,
		index,
	}: {
		event: React.DragEvent;
		index: number;
	}) => {
		event.preventDefault();
		if (index !== dropIndex) setDropIndex(index);
	};

	const handleDrop = ({ toIndex }: { toIndex: number }) => {
		if (dragIndex !== null && dragIndex !== toIndex) {
			editor.timeline.reorderClipEffects({
				trackId,
				elementId: element.id,
				fromIndex: dragIndex,
				toIndex,
			});
		}
		setDragIndex(null);
		setDropIndex(null);
	};

	const handleDragEnd = () => {
		setDragIndex(null);
		setDropIndex(null);
	};

	const handleCopyEffect = (effect: Effect) => {
		editor.clipboard.copyEffect({
			type: effect.type,
			params: effect.params,
			enabled: effect.enabled,
		});
	};

	const handlePasteEffect = () => {
		editor.clipboard.pasteEffect();
	};

	const hasCopiedEffect = editor.clipboard.hasEffectEntry();

	// One keying pass per clip is enough; hide types already applied.
	const availableKeyingEffects = KEYING_EFFECTS.filter(
		(def) =>
			effectsRegistry.has(def.type) &&
			!effects.some((effect) => effect.type === def.type),
	);

	const handleAddKeyingEffect = (effectType: string) => {
		editor.timeline.addClipEffect({
			trackId,
			elementId: element.id,
			effectType,
		});
	};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center justify-between">
				<SectionTitle>Effects</SectionTitle>
				<div className="flex items-center gap-1">
					{availableKeyingEffects.length > 0 && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button variant="ghost" size="sm" className="h-7 px-2 text-xs">
									<HugeiconsIcon icon={Add01Icon} className="mr-1 size-3" />
									Add
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="w-56">
								{availableKeyingEffects.map((def) => (
									<DropdownMenuItem
										key={def.type}
										onClick={() => handleAddKeyingEffect(def.type)}
									>
										{def.label}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
					<CopyPasteButtons
						category="Effects"
						extract={(el) =>
							"effects" in el && el.effects
								? { effects: el.effects.map((e) => ({ ...e })) }
								: {}
						}
					/>
					{hasCopiedEffect && (
						<Button
							variant="ghost"
							size="icon"
							className="size-7"
							onClick={handlePasteEffect}
							title="Paste effect"
							aria-label="Paste effect"
						>
							<HugeiconsIcon icon={ClipboardIcon} className="size-3.5" />
						</Button>
					)}
				</div>
			</div>
			{effects.length === 0 ? (
				<EmptyView
					onAddGreenScreen={
						availableKeyingEffects.some((def) => def.type === "chroma-key")
							? () => handleAddKeyingEffect("chroma-key")
							: undefined
					}
				/>
			) : (
				<ul className="flex flex-col gap-3 px-3.5 py-3">
					{effects.map((effect, index) => {
						const resolvedDragIndex = dragIndex ?? -1;
						const isDragging = dragIndex === index;
						const isDropTarget =
							dropIndex === index && dragIndex !== null && dragIndex !== index;
						const showTopDropIndicator =
							isDropTarget && index < resolvedDragIndex;
						const showBottomDropIndicator =
							isDropTarget && index > resolvedDragIndex;

						return (
							<li
								key={effect.id}
								draggable
								onDragStart={() => handleDragStart({ index })}
								onDragOver={(event) => handleDragOver({ event, index })}
								onDrop={() => handleDrop({ toIndex: index })}
								onDragEnd={handleDragEnd}
								className={cn(
									"group list-none",
									isDragging && "opacity-40",
									showTopDropIndicator && "border-t-2 border-primary",
									showBottomDropIndicator && "border-b-2 border-primary",
								)}
							>
								<EffectSection
									effect={effect}
									renderParams={getRenderParams({ effectId: effect.id })}
									previewParam={buildPreviewParam(effect.id)}
									onCommit={commit}
									onCopy={() => handleCopyEffect(effect)}
									onToggle={() =>
										editor.timeline.toggleClipEffect({
											trackId,
											elementId: element.id,
											effectId: effect.id,
										})
									}
									onRemove={() =>
										editor.timeline.removeClipEffect({
											trackId,
											elementId: element.id,
											effectId: effect.id,
										})
									}
								/>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

function EmptyView({ onAddGreenScreen }: { onAddGreenScreen?: () => void }) {
	const setActiveTab = useAssetsPanelStore((s) => s.setActiveTab);

	return (
		<div className="flex flex-col h-full items-center justify-center gap-4 text-center">
			<HugeiconsIcon
				icon={MagicWand05Icon}
				className="size-10 text-muted-foreground"
				strokeWidth={1}
			/>
			<div className="flex flex-col gap-2">
				<h3 className="font-medium text-foreground">No effects</h3>
				<p className="text-muted-foreground text-sm text-balance max-w-44">
					Add effects to this layer from the Assets panel.
				</p>
			</div>
			{onAddGreenScreen && (
				<Button variant="default" size="sm" onClick={onAddGreenScreen}>
					Add green screen (Chroma Key)
				</Button>
			)}
			<Button
				variant="secondary"
				size="sm"
				onClick={() => setActiveTab("effects")}
			>
				Open effects
			</Button>
		</div>
	);
}

function EffectSection({
	effect,
	renderParams,
	previewParam,
	onCommit,
	onToggle,
	onRemove,
	onCopy,
}: {
	effect: Effect;
	renderParams: ParamValues;
	previewParam: (key: string) => (value: number | string | boolean) => void;
	onCommit: () => void;
	onToggle?: () => void;
	onRemove?: () => void;
	onCopy?: () => void;
}) {
	const definition = effectsRegistry.get(effect.type);

	return (
		<Section
			card
			collapsible
			sectionKey={onToggle ? `clip-effect:${effect.id}` : undefined}
			showTopBorder={false}
		>
			<SectionHeader
				className={cn(onToggle && "cursor-move")}
				trailing={
					onToggle && (
						<div className="flex items-center gap-1">
							{onCopy && (
								<Button
									variant="ghost"
									size="icon"
									aria-label={`Copy ${definition.name}`}
									onClick={onCopy}
									title="Copy effect"
								>
									<HugeiconsIcon icon={Copy01Icon} />
								</Button>
							)}
							<Button
								variant={effect.enabled ? "secondary" : "ghost"}
								size="icon"
								aria-label={`Toggle ${definition.name}`}
								onClick={onToggle}
							>
								<HugeiconsIcon
									icon={effect.enabled ? ViewIcon : ViewOffSlashIcon}
								/>
							</Button>
							<Button
								variant="ghost"
								size="icon"
								aria-label={`Remove ${definition.name}`}
								onClick={onRemove}
							>
								<HugeiconsIcon icon={Delete02Icon} />
							</Button>
						</div>
					)
				}
			>
				<SectionTitle
					className={cn(onToggle && !effect.enabled && "text-muted-foreground")}
				>
					{definition.name}
				</SectionTitle>
			</SectionHeader>
			<SectionContent
				className={cn("p-0", onToggle && !effect.enabled && "opacity-50")}
			>
				<SectionFields>
					{definition.params.map((param) => (
						<div key={param.key} className="flex flex-col gap-3.5">
							<div className="px-4">
								<PropertyParamField
									param={param}
									value={renderParams[param.key] ?? param.default}
									onPreview={previewParam(param.key)}
									onCommit={onCommit}
								/>
							</div>
							<Separator />
						</div>
					))}
				</SectionFields>
			</SectionContent>
		</Section>
	);
}
