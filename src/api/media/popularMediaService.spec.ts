import { describe, expect, it } from "vitest";
import { computeCombinedPopularityScore, fallbackRatingScore, normalizeExternalRankScore, popularityOrderSql } from "./popularMediaService.js";

describe("PopularMediaService scoring", () => {
	it("normalizes external provider ranks equally from 100 down to 40", () => {
		expect(normalizeExternalRankScore(0, 20)).toBe(100);
		expect(normalizeExternalRankScore(19, 20)).toBe(40);
		expect(normalizeExternalRankScore(0, 1)).toBe(100);
	});

	it("scores unseen locally-popular items above globally-popular-only items and downranks seen items", () => {
		const userId = "user-1";
		const locallyPopular = computeCombinedPopularityScore({
			globalScore: 20,
			watcherUserIds: ["user-2", "user-3"],
			currentUserId: userId,
			seenByUser: false,
		});
		const globallyPopularOnly = computeCombinedPopularityScore({
			globalScore: 70,
			watcherUserIds: [userId], // Own watch must not count as local server popularity.
			currentUserId: userId,
			seenByUser: false,
		});
		const alreadySeen = computeCombinedPopularityScore({
			globalScore: 100,
			watcherUserIds: ["user-2", "user-3", "user-4"],
			currentUserId: userId,
			seenByUser: true,
		});

		expect(locallyPopular).toBeGreaterThan(globallyPopularOnly);
		expect(globallyPopularOnly).toBeGreaterThan(alreadySeen);
	});

	it("computes baseline fallback scores from metadata ratings", () => {
		expect(fallbackRatingScore({ ratings: { default: 8.0 } })).toBe(28);
		expect(fallbackRatingScore(null)).toBe(0);
	});

	it("generates SQL expression excluding current user from watcher_user_ids", () => {
		const sql = popularityOrderSql("item", "pop", "userId");
		expect(sql).toContain("array_remove(COALESCE(pop.watcher_user_ids, '{}'::uuid[]), :userId::uuid)");
		expect(sql).toContain("watch_progress");
	});
});
