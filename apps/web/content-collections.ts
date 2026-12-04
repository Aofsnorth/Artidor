import { defineCollection, defineConfig } from "@content-collections/core";
import { z } from "zod";

function compareChangelogDocs(
	a: { date: string; version: string },
	b: { date: string; version: string },
): number {
	if (a.date !== b.date) {
		return b.date.localeCompare(a.date);
	}
	const [coreA, preA = null] = a.version.split("-", 2);
	const [coreB, preB = null] = b.version.split("-", 2);
	const partsA = coreA.split(".").map((s) => Number.parseInt(s, 10) || 0);
	const partsB = coreB.split(".").map((s) => Number.parseInt(s, 10) || 0);
	const maxLen = Math.max(partsA.length, partsB.length);
	for (let i = 0; i < maxLen; i += 1) {
		const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
		if (diff !== 0) return diff;
	}
	if (preA === null && preB !== null) return -1;
	if (preA !== null && preB === null) return 1;
	if (preA !== null && preB !== null) {
		return preB.localeCompare(preA, undefined, { numeric: true });
	}
	return 0;
}

const changelog = defineCollection({
	name: "changelog",
	directory: "src/lib/changelog/entries",
	include: "*.md",
	schema: z.object({
		content: z.string(),
		version: z.string(),
		date: z.string(),
		published: z.boolean().default(true),
		title: z.string(),
		description: z.string().optional(),
		summary: z.string().optional(),
		changes: z.array(
			z.object({
				type: z.string(),
				text: z.string(),
			}),
		),
	}),
	transform: async (doc, { collection }) => {
		const allDocs = await collection.documents();
		const publishedDocs = allDocs.filter((entry) => entry.published !== false);
		const sorted = [...publishedDocs].sort(compareChangelogDocs);
		const isLatest =
			doc.published !== false && sorted[0]?.version === doc.version;
		return { ...doc, isLatest };
	},
});

export default defineConfig({
	content: [changelog],
});
