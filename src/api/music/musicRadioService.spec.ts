import { describe, expect, it, vi } from "vitest";
import { MusicRadioService } from "./musicRadioService.js";

describe("MusicRadioService", () => {
	it("scores and returns radio tracks matching seed genre while excluding dismissed items", async () => {
		const seedTrack = {
			id: "seed-1",
			type: "track",
			parentId: "album-1",
			year: 2020,
			metadata: { genres: ["Synthwave"] },
		};
		const candidates = [
			{ id: "track-a", parentId: "album-2", year: 2021, metadata: { genres: ["Synthwave"] } },
			{ id: "track-b", parentId: "album-3", year: 1990, metadata: { genres: ["Classical"] } },
			{ id: "track-dismissed", parentId: "album-4", year: 2020, metadata: { genres: ["Synthwave"] } },
		];

		const qb = {
			select: vi.fn().mockReturnThis(),
			where: vi.fn().mockReturnThis(),
			andWhere: vi.fn().mockReturnThis(),
			orderBy: vi.fn().mockReturnThis(),
			take: vi.fn().mockReturnThis(),
			getMany: vi.fn().mockResolvedValue(candidates),
		};

		const dataSource = {
			getRepository: vi.fn((entity: { name?: string }) => {
				if (entity.name === "MediaItem") {
					return {
						findOneBy: vi.fn(async ({ id }: { id: string }) => (id === "seed-1" ? seedTrack : null)),
						createQueryBuilder: vi.fn(() => qb),
					};
				}
				if (entity.name === "MediaCredit") {
					return { findBy: vi.fn().mockResolvedValue([]), find: vi.fn().mockResolvedValue([]) };
				}
				if (entity.name === "RecommendationFeedback") {
					return { find: vi.fn().mockResolvedValue([{ itemId: "track-dismissed", feedback: "dismiss" }]) };
				}
				return { find: vi.fn().mockResolvedValue([]) };
			}),
		} as never;

		const access = { restrict: vi.fn() } as never;
		const hydrateTracks = vi.fn(async (entries: { itemId: string }[]) => entries.map((e) => ({ id: e.itemId })));
		const queueService = { hydrateTracks } as never;

		const service = new MusicRadioService(dataSource, access, queueService);
		const result = await service.generateRadio({ userId: "user-1" } as never, { seedTrackId: "seed-1", limit: 10 });

		const returnedIds = result.map((t) => t.id);
		expect(returnedIds).not.toContain("track-dismissed");
		expect(returnedIds).toContain("track-a");
		expect(returnedIds[0]).toBe("track-a");
	});
});
