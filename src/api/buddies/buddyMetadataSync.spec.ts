import { describe, expect, it, vi } from "vitest";
import { BuddyMetadataSyncService } from "./buddyMetadataSyncService.js";
import type { BuddyServer } from "../../entities/buddyServer.entity.js";

function makeBuddy(): BuddyServer {
	return {
		id: "buddy-1",
		remoteServerId: "remote-server-1",
		name: "Remote Flixer",
		advertisedEndpoint: "https://remote.example.com",
		status: "connected",
	} as unknown as BuddyServer;
}

describe("BuddyMetadataSyncService", () => {
	it("rejects directory traversal in trickplay asset paths", async () => {
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return { findOneBy: vi.fn().mockResolvedValue({ buddyServerId: "buddy-1", sharingEnabled: true, allowMetadataSync: true, sharedLibraryIds: ["lib-1"] }) };
				}
				if (entity.name === "MediaItem") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "item-1", libraryId: "lib-1", isPlaceholder: false, providerIds: { tmdb: "123" } }) };
				}
				return {};
			}),
		} as never;

		const svc = new BuddyMetadataSyncService(dataSource, {} as never, {} as never, {} as never);
		await expect(svc.getSupplementalAssetForBuddy(makeBuddy(), "item-1", "trickplay", "../../etc/passwd")).rejects.toThrow(/Invalid trickplay/i);
	});

	it("preserves locally editedFields and records provenance for newly filled fields", async () => {
		const localItem = {
			id: "local-1",
			type: "movie",
			title: "Batman",
			year: 1989,
			providerIds: { tmdb: "268" },
			metadata: { overview: "Custom local overview", genres: [] },
			editedFields: ["overview"],
			images: [{ type: "poster", path: "existing.jpg" }],
			metadataProvenance: {},
		};
		const saveFn = vi.fn().mockResolvedValue(localItem);
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "MediaItem") return { findOneBy: vi.fn().mockResolvedValue(localItem), save: saveFn };
				if (entity.name === "BuddyServer") return { findOneBy: vi.fn().mockResolvedValue(makeBuddy()), findBy: vi.fn().mockResolvedValue([makeBuddy()]) };
				return {};
			}),
		} as never;
		const httpClient = {
			postJson: vi.fn().mockResolvedValue({ status: 200, data: { matches: [{ matchedItemId: "remote-1" }] } }),
			getJson: vi.fn().mockResolvedValue({
				status: 200,
				data: {
					itemId: "remote-1",
					metadata: { overview: "Remote overview", genres: ["Action", "Crime"], tagline: "Have you ever danced..." },
					images: [],
					segments: [],
					hasTheme: false,
					hasTrickplay: false,
				},
			}),
		};
		const auditService = { record: vi.fn().mockResolvedValue(undefined) };

		const svc = new BuddyMetadataSyncService(dataSource, httpClient as never, auditService as never, {} as never);
		const res = await svc.syncMissingMetadataForItem("admin-1", "local-1", { fields: ["descriptions"] });

		expect(res.updatedFields).toEqual(["tagline", "genres"]);
		expect(localItem.metadata.overview).toBe("Custom local overview");
		expect((localItem.metadata as { tagline?: string }).tagline).toBe("Have you ever danced...");
		expect(localItem.metadataProvenance).toHaveProperty("tagline");
		expect(localItem.metadataProvenance).not.toHaveProperty("overview");
	});
});
