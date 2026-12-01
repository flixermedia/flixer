import { describe, expect, it, vi } from "vitest";
import { BuddyUserFederationService } from "./buddyUserFederationService.js";
import type { BuddyServer } from "../../entities/buddyServer.entity.js";
import type { BuddyActorClaims } from "./buddyTypes.js";

function makeBuddy(id = "buddy-1"): BuddyServer {
	return {
		id,
		remoteServerId: "remote-server-1",
		name: "Remote Flixer",
		advertisedEndpoint: "https://remote.example.com",
		publicKey: "pk",
		keyFingerprint: "sha256:abc",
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

describe("BuddyUserFederationService", () => {
	it("denies federation when allowUserFederation or sharingEnabled is false", async () => {
		const dataSource = {
			getRepository: vi.fn(() => ({
				findOneBy: vi.fn().mockResolvedValue({ buddyServerId: "buddy-1", sharingEnabled: true, allowUserFederation: false }),
			})),
		} as never;

		const service = new BuddyUserFederationService(dataSource, {} as never, {} as never, {} as never);
		await expect(service.requireUserFederationPermission(makeBuddy())).rejects.toThrow(/not enabled/i);
	});

	it("enforces user blocks and friends-only profile visibility", async () => {
		const userRow = {
			id: "local-user-1",
			username: "alice",
			display_name: "Alice",
			avatar_file: null,
			visibility: "friends",
			share_presence: true,
		};

		const qb = {
			leftJoin: vi.fn().mockReturnThis(),
			select: vi.fn().mockReturnThis(),
			addSelect: vi.fn().mockReturnThis(),
			where: vi.fn().mockReturnThis(),
			andWhere: vi.fn().mockReturnThis(),
			getRawOne: vi.fn().mockResolvedValue(userRow),
		};

		let blocked = true;
		let isFriend = false;
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return { findOneBy: vi.fn().mockResolvedValue({ buddyServerId: "buddy-1", sharingEnabled: true, allowUserFederation: true }) };
				}
				if (entity.name === "User") {
					return { createQueryBuilder: vi.fn(() => qb) };
				}
				if (entity.name === "UserBlock") {
					return { find: vi.fn(async () => (blocked ? [{ id: "block-1" }] : [])) };
				}
				if (entity.name === "FederatedFriendship") {
					return { findOneBy: vi.fn(async () => (isFriend ? { status: "accepted" } : null)) };
				}
				return {};
			}),
		} as never;

		const service = new BuddyUserFederationService(dataSource, {} as never, {} as never, {} as never);
		// Blocked -> 404
		await expect(service.getLocalProfileForBuddy(makeBuddy(), makeActor(), "local-user-1")).rejects.toThrow(/not found/i);

		// Unblocked, but not friends for friends-only profile -> 404
		blocked = false;
		await expect(service.getLocalProfileForBuddy(makeBuddy(), makeActor(), "local-user-1")).rejects.toThrow(/not found/i);

		// Friends -> returns profile
		isFriend = true;
		const profile = await service.getLocalProfileForBuddy(makeBuddy(), makeActor(), "local-user-1");
		expect(profile).toMatchObject({ remoteUserId: "local-user-1", username: "alice", profileVisibility: "friends" });
	});
});
