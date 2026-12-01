import { describe, expect, it, vi } from "vitest";
import { BuddyMediaShareService } from "./buddyMediaShareService.js";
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

describe("BuddyMediaShareService", () => {
	it("denies media transfer requests when allowMediaTransfer is false", async () => {
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return {
						findOneBy: vi.fn().mockResolvedValue({
							buddyServerId: "buddy-1",
							sharingEnabled: true,
							allowMediaDiscovery: true,
							allowMediaTransfer: false,
						}),
					};
				}
				return {};
			}),
		} as never;

		const svc = new BuddyMediaShareService(dataSource, {} as never, {} as never, {} as never);
		await expect(svc.handleIncomingShareRequest(makeBuddy(), "admin-1", "item-1")).rejects.toThrow(/not enabled/i);
	});

	it("blocks file streaming for unapproved transfers", async () => {
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return { findOneBy: vi.fn().mockResolvedValue({ buddyServerId: "buddy-1", sharingEnabled: true, allowMediaTransfer: true }) };
				}
				if (entity.name === "BuddyMediaTransfer") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "t-1", status: "pending_approval" }) };
				}
				return {};
			}),
		} as never;

		const svc = new BuddyMediaShareService(dataSource, {} as never, {} as never, {} as never);
		await expect(svc.openOutboundTransferStream(makeBuddy(), "t-1")).rejects.toThrow(/not approved/i);
	});
});
