/// <reference types="bun" />
import { beforeEach, describe, expect, test } from "bun:test";
import { getLatestWhatsNewId } from "@/lib/whats-new/feed";
import { useWhatsNewStore } from "./whats-new-store";

describe("useWhatsNewStore", () => {
	beforeEach(() => {
		useWhatsNewStore.setState({ lastSeenId: null, isOpen: false });
	});

	test("reports unseen when lastSeenId is null", () => {
		expect(useWhatsNewStore.getState().hasUnseen()).toBe(true);
	});

	test("open keeps unseen state until dismissed or marked seen", () => {
		useWhatsNewStore.getState().open();
		expect(useWhatsNewStore.getState().isOpen).toBe(true);
		expect(useWhatsNewStore.getState().hasUnseen()).toBe(true);
	});

	test("close marks the latest entry as seen", () => {
		useWhatsNewStore.getState().open();
		useWhatsNewStore.getState().close();
		expect(useWhatsNewStore.getState().isOpen).toBe(false);
		expect(useWhatsNewStore.getState().lastSeenId).toBe(getLatestWhatsNewId());
		expect(useWhatsNewStore.getState().hasUnseen()).toBe(false);
	});

	test("toggle marks seen only when transitioning from open to closed", () => {
		useWhatsNewStore.getState().toggle();
		expect(useWhatsNewStore.getState().isOpen).toBe(true);
		expect(useWhatsNewStore.getState().hasUnseen()).toBe(true);

		useWhatsNewStore.getState().toggle();
		expect(useWhatsNewStore.getState().isOpen).toBe(false);
		expect(useWhatsNewStore.getState().hasUnseen()).toBe(false);
	});

	test("markSeen acknowledges the latest entry without requiring close", () => {
		useWhatsNewStore.getState().open();
		useWhatsNewStore.getState().markSeen();
		expect(useWhatsNewStore.getState().isOpen).toBe(true);
		expect(useWhatsNewStore.getState().lastSeenId).toBe(getLatestWhatsNewId());
		expect(useWhatsNewStore.getState().hasUnseen()).toBe(false);
	});
});
