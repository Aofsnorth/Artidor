import { allChangelogs } from "content-collections";

export type Change = { type: string; text: string };
export type Release = (typeof allChangelogs)[number];

type ChangeSectionConfig = {
	title: string;
	order: number;
	collapsible?: boolean;
};

const knownSectionConfigs: Record<string, ChangeSectionConfig> = {
	new: { title: "Features", order: 0 },
	improved: { title: "Improvements", order: 1 },
	fixed: { title: "Fixes", order: 2 },
	breaking: { title: "Breaking Changes", order: 3 },
	technical: {
		title: "Technical details",
		order: 4,
		collapsible: true,
	},
};

function getSectionConfig({ type }: { type: string }): ChangeSectionConfig {
	return (
		knownSectionConfigs[type] ?? {
			title: type.charAt(0).toUpperCase() + type.slice(1),
			order: Number.MAX_SAFE_INTEGER,
		}
	);
}

export function getSectionTitle({ type }: { type: string }): string {
	return getSectionConfig({ type }).title;
}

export function isSectionCollapsible({ type }: { type: string }): boolean {
	return getSectionConfig({ type }).collapsible ?? false;
}

export function groupAndOrderChanges({ changes }: { changes: Change[] }) {
	const typeEncounterOrder = new Map<string, number>();
	const grouped = changes.reduce<Record<string, Change[]>>((acc, change) => {
		if (!typeEncounterOrder.has(change.type)) {
			typeEncounterOrder.set(change.type, typeEncounterOrder.size);
		}
		if (!acc[change.type]) acc[change.type] = [];
		acc[change.type].push(change);
		return acc;
	}, {});

	const orderedTypes = Object.keys(grouped).sort((left, right) => {
		const orderDifference =
			getSectionConfig({ type: left }).order -
			getSectionConfig({ type: right }).order;
		if (orderDifference !== 0) {
			return orderDifference;
		}
		return (
			(typeEncounterOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
			(typeEncounterOrder.get(right) ?? Number.MAX_SAFE_INTEGER)
		);
	});

	return { grouped, orderedTypes };
}

function isPublishedRelease({ published }: Release) {
	return published !== false;
}

function parseSemver(version: string): {
	parts: number[];
	prerelease: string | null;
} {
	const [core, prerelease = null] = version.split("-", 2);
	const parts = core.split(".").map((segment) => {
		const parsed = Number.parseInt(segment, 10);
		return Number.isNaN(parsed) ? 0 : parsed;
	});
	return { parts, prerelease };
}

/**
 * Sorts changelog releases newest-first by ISO date (`YYYY-MM-DD`), breaking
 * ties with semver ordering (numeric major/minor/patch, stable above prerelease).
 */
export function compareReleases(
	a: Pick<Release, "date" | "version">,
	b: Pick<Release, "date" | "version">,
): number {
	if (a.date !== b.date) {
		return b.date.localeCompare(a.date);
	}

	const semverA = parseSemver(a.version);
	const semverB = parseSemver(b.version);
	const maxLen = Math.max(semverA.parts.length, semverB.parts.length);
	for (let i = 0; i < maxLen; i += 1) {
		const diff = (semverB.parts[i] ?? 0) - (semverA.parts[i] ?? 0);
		if (diff !== 0) return diff;
	}

	if (semverA.prerelease === null && semverB.prerelease !== null) return -1;
	if (semverA.prerelease !== null && semverB.prerelease === null) return 1;
	if (semverA.prerelease !== null && semverB.prerelease !== null) {
		return semverB.prerelease.localeCompare(semverA.prerelease, undefined, {
			numeric: true,
		});
	}
	return 0;
}

export function getSortedReleases() {
	return allChangelogs.filter(isPublishedRelease).sort(compareReleases);
}

export function getReleaseByVersion({ version }: { version: string }) {
	return getSortedReleases().find(
		(release: Release) => release.version === version,
	);
}
