import { describe, expect, it, vi } from "vitest";
import { BuddyPartyFederationService } from "./buddyPartyFederationService.js";
import type { BuddyServer } from "../../entities/buddyServer.entity.js";
import type { BuddyActorClaims } from "./buddyTypes.js";

function makeBuddy(id = "buddy-1"): BuddyServer {
	return {
		id,
		remoteServerId: "remote-server-1",
		name: "Remote Flixer",
		advertisedEndpoint: "https://remote.example.com",
		status: "connected",
	} as unknown as BuddyServer;
}

function makeActor(sub = "remote-user-1"): BuddyActorClaims {
	return {
		iss: "remote-server-1",
		sub,
		username: "bob",
		displayName: "Bob",
		avatarUrl: null,
		iat: 1_700_000_000,
		exp: 1_700_000_060,
		jti: "jti-1",
	};
}

describe("BuddyPartyFederationService", () => {
	it("enforces friends-only visibility and returns playbackAllowed=false when library is unshared", async () => {
		const snapshot = {
			id: "party-1",
			visibility: "friends",
			host: { id: "host-1", username: "alice", displayName: "Alice", avatarUrl: null },
			item: { id: "movie-1", type: "movie", title: "Batman" },
			members: [],
		};
		const parties = {
			getSnapshot: vi.fn().mockResolvedValue(snapshot),
			federatedPresence: vi.fn().mockResolvedValue({ party: snapshot, serverTime: 1_700_000_000_000 }),
		};
		const userFederation = {
			isBlockedBetweenLocalAndRemote: vi.fn().mockResolvedValue(false),
		};
		let isFriend = false;
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return {
						findOneBy: vi.fn().mockResolvedValue({
							buddyServerId: "buddy-1",
							sharingEnabled: true,
							allowWatchParties: true,
							allowRemotePlayback: true,
							sharedLibraryIds: ["lib-1"],
						}),
					};
				}
				if (entity.name === "FederatedFriendship") {
					return { findOneBy: vi.fn(async () => (isFriend ? { status: "accepted" } : null)) };
				}
				if (entity.name === "MediaItem") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "movie-1", libraryId: "lib-unshared", isPlaceholder: false }) };
				}
				return {};
			}),
		} as never;

		const auditService = { record: vi.fn().mockResolvedValue(undefined) };
		const svc = new BuddyPartyFederationService(dataSource, {} as never, auditService as never, userFederation as never, parties as never, {} as never, {} as never);

		await expect(svc.handleJoinParty(makeBuddy(), makeActor(), "party-1")).rejects.toThrow(/friends/i);

		isFriend = true;
		const joined = await svc.handleJoinParty(makeBuddy(), makeActor(), "party-1");
		expect(joined.playbackAllowed).toBe(false);
		expect(joined.lockedReason).toMatch(/not shared/i);
	});
});
