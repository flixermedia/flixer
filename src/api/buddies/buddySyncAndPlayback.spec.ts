import { describe, expect, it, vi } from "vitest";
import type { BuddyServer } from "../../entities/buddyServer.entity.js";
import type { MediaItem } from "../../entities/mediaItem.entity.js";
import { BuddyPlaybackService } from "./buddyPlaybackService.js";
import { BuddySyncService, sanitizeMediaItemForBuddy } from "./buddySyncService.js";

describe("BuddySyncService & BuddyPlaybackService", () => {
	it("strips filesystem paths and internal fields when sanitizing media items", () => {
		const rawItem = {
			id: "item-1",
			libraryId: "lib-1",
			parentId: null,
			type: "movie",
			title: "Inception",
			sortTitle: "Inception",
			year: 2010,
			seasonNumber: null,
			episodeNumber: null,
			providerIds: { tmdb: "27205" },
			metadata: { overview: "Dreams" },
			images: [],
			technical: { duration: 8880 },
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
			path: "/mnt/secret/movies/Inception.mkv",
			rootId: "root-secret",
			relativePath: "Inception.mkv",
		} as unknown as MediaItem;

		const dto = sanitizeMediaItemForBuddy(rawItem);
		expect(dto.title).toBe("Inception");
		expect((dto as unknown as Record<string, unknown>).path).toBeUndefined();
		expect((dto as unknown as Record<string, unknown>).rootId).toBeUndefined();
		expect((dto as unknown as Record<string, unknown>).relativePath).toBeUndefined();
	});

	it("denies library item listing when buddy lacks catalogue visibility", async () => {
		const fakeDs = {
			getRepository: vi.fn().mockReturnValue({
				findOneBy: vi.fn().mockResolvedValue({
					buddyServerId: "b-1",
					sharingEnabled: true,
					allowCatalogueVisibility: false,
					sharedLibraryIds: ["lib-1"],
				}),
			}),
		};
		const sync = new BuddySyncService(fakeDs as never, {} as never, { record: vi.fn() } as never);
		await expect(sync.listSharedLibraryItemsForBuddy("b-1", "lib-1")).rejects.toThrow(/does not have catalogue visibility/i);
	});

	it("enforces maxConcurrentStreams and permission checks on remote playback", async () => {
		const buddy = { id: "b-1", remoteServerId: "r-1", status: "connected" } as BuddyServer;
		const fakeDs = {
			getRepository: vi.fn((entity: { name?: string }) => {
				if (entity.name === "BuddyPermission") {
					return {
						findOneBy: vi.fn().mockResolvedValue({
							buddyServerId: "b-1",
							sharingEnabled: true,
							allowRemotePlayback: true,
							allowTranscoding: false,
							maxConcurrentStreams: 1,
							sharedLibraryIds: ["lib-1"],
						}),
					};
				}
				if (entity.name === "MediaItem") {
					return {
						findOneBy: vi.fn().mockResolvedValue({
							id: "item-1",
							libraryId: "lib-1",
							isPlaceholder: false,
							title: "Movie",
							type: "movie",
						}),
					};
				}
				return {
					count: vi.fn().mockResolvedValue(1),
				};
			}),
		};

		const playback = new BuddyPlaybackService(fakeDs as never, {} as never, {} as never, {} as never, { record: vi.fn() } as never);
		await expect(playback.createSessionForBuddy(buddy, { itemId: "item-1", remoteUserRef: "user-1" })).rejects.toThrow(/Concurrent remote playback limit/i);
	});
});
