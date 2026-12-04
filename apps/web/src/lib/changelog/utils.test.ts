/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { compareReleases } from "./utils";

describe("compareReleases", () => {
	test("orders newer release date first even when version string is lower", () => {
		const beta = { version: "0.0.1-beta", date: "2026-06-18" };
		const older = { version: "0.3.0", date: "2026-04-15" };
		expect([older, beta].sort(compareReleases)).toEqual([beta, older]);
	});

	test("orders stable release above prerelease when dates match", () => {
		const prerelease = { version: "0.1.0-beta", date: "2026-06-18" };
		const stable = { version: "0.1.0", date: "2026-06-18" };
		expect([prerelease, stable].sort(compareReleases)).toEqual([
			stable,
			prerelease,
		]);
	});

	test("uses numeric semver comparison when dates match", () => {
		const v2 = { version: "0.2.0", date: "2026-06-18" };
		const v10 = { version: "0.10.0", date: "2026-06-18" };
		expect([v2, v10].sort(compareReleases)).toEqual([v10, v2]);
	});
});
