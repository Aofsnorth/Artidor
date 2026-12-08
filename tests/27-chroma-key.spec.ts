/**
 * Green screen (Chroma Key) apply-flow end-to-end tests.
 *
 * Regression for the tester report "mana green screennya?" (where's the
 * green screen?): a clip was selected with the Effects panel open, but the
 * only attach paths were dragging the Chroma Key card precisely onto the
 * timeline clip — the card's + button created a detached effect-track
 * block, and the clip's Effects tab was read-only. The tab now offers
 * one-click keying; these tests drive that button and the AI
 * `add_clip_effect` params path (which silently discarded `keyColor`).
 */
import { expect, test } from "@playwright/test";
import {
	bootEditor,
	clickInspectorTab,
	getEditorState,
	insertMockVideo,
	runCommand,
	selectElement,
} from "./helpers";

test.describe("Editor — green screen (Chroma Key)", () => {
	test("Add green screen button attaches Chroma Key to the selected clip", async ({
		page,
	}) => {
		await bootEditor(page);
		const videoId = await insertMockVideo(page, { durationSeconds: 5 });
		const before = await getEditorState(page);
		const beforeEl = before.elements.find((e) => e.id === videoId);
		expect(beforeEl, "mock video element").toBeTruthy();
		if (!beforeEl) throw new Error("mock video element missing");
		await selectElement(page, beforeEl.trackId, videoId);
		await page.waitForTimeout(300);

		await clickInspectorTab(page, /^Effects$/i);
		const addButton = page.getByRole("button", {
			name: /Add green screen \(Chroma Key\)/i,
		});
		await expect(addButton).toBeVisible({ timeout: 10_000 });
		await addButton.click();

		// The effect lands on the clip itself (not an effect-track block)
		// with the chroma-key definition defaults.
		await expect
			.poll(
				async () => {
					const state = await getEditorState(page);
					return state.elements.find((e) => e.id === videoId)?.effects;
				},
				{ timeout: 10_000 },
			)
			.toEqual([
				expect.objectContaining({
					type: "chroma-key",
					params: expect.objectContaining({
						keyColor: "#00ff00",
						similarity: 25,
					}),
				}),
			]);

		// And the inspector now renders the attached effect's controls.
		const inspector = page.getByTestId("properties-panel");
		await expect(inspector.getByText(/^Chroma Key$/i).first()).toBeVisible({
			timeout: 10_000,
		});
	});

	test("add_clip_effect honours params (blue screen keys blue)", async ({
		page,
	}) => {
		await bootEditor(page);
		const videoId = await insertMockVideo(page, { durationSeconds: 5 });
		const state = await getEditorState(page);
		const el = state.elements.find((e) => e.id === videoId);
		expect(el, "mock video element").toBeTruthy();
		if (!el) throw new Error("mock video element missing");

		const result = await runCommand(page, "add_clip_effect", {
			trackId: el.trackId,
			elementId: videoId,
			effectType: "chroma-key",
			params: { keyColor: "#0000ff", similarity: 30 },
		});
		expect(result.ok, `add_clip_effect: ${result.message}`).toBe(true);

		await expect
			.poll(
				async () => {
					const after = await getEditorState(page);
					return after.elements.find((e) => e.id === videoId)?.effects;
				},
				{ timeout: 10_000 },
			)
			.toEqual([
				expect.objectContaining({
					type: "chroma-key",
					params: expect.objectContaining({
						keyColor: "#0000ff",
						similarity: 30,
					}),
				}),
			]);
	});
});
