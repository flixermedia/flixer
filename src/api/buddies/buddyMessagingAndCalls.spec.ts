import { describe, expect, it, vi } from "vitest";
import { BuddyMessagingAndCallsService } from "./buddyMessagingAndCallsService.js";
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

describe("BuddyMessagingAndCallsService", () => {
	it("deduplicates incoming federated messages by originMessageId", async () => {
		const userFederation = {
			isBlockedBetweenLocalAndRemote: vi.fn().mockResolvedValue(false),
		};
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return { findOneBy: vi.fn().mockResolvedValue({ buddyServerId: "buddy-1", sharingEnabled: true, allowMessaging: true }) };
				}
				if (entity.name === "User") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "local-1", disabledAt: null }) };
				}
				if (entity.name === "ChatRemoteMember") {
					return { findOneBy: vi.fn().mockResolvedValue({ conversationId: "conv-1" }) };
				}
				if (entity.name === "ChatMember") {
					return { findOneBy: vi.fn().mockResolvedValue({ conversationId: "conv-1", userId: "local-1" }) };
				}
				if (entity.name === "ChatConversation") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "conv-1" }) };
				}
				if (entity.name === "ChatMessage") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "msg-existing" }) };
				}
				return {};
			}),
		} as never;

		const svc = new BuddyMessagingAndCallsService(dataSource, {} as never, {} as never, userFederation as never, {} as never, {} as never, {} as never);
		const res = await svc.handleIncomingChatEvent(makeBuddy(), makeActor(), {
			type: "dm.message",
			conversationId: "fed-conv-1",
			targetUserId: "local-1",
			messageId: "origin-msg-1",
			body: "hello",
		});
		expect(res).toEqual({ ok: true, deduplicated: true, messageId: "msg-existing" });
	});

	it("blocks incoming federated call signals when recipient blocked the caller", async () => {
		const userFederation = {
			isBlockedBetweenLocalAndRemote: vi.fn().mockResolvedValue(true),
		};
		const callService = {
			isEnabled: vi.fn().mockResolvedValue(true),
			enqueueSignal: vi.fn(),
		};
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "BuddyPermission") {
					return { findOneBy: vi.fn().mockResolvedValue({ buddyServerId: "buddy-1", sharingEnabled: true, allowCalls: true }) };
				}
				if (entity.name === "User") {
					return { findOneBy: vi.fn().mockResolvedValue({ id: "local-1", disabledAt: null }) };
				}
				return {};
			}),
		} as never;

		const svc = new BuddyMessagingAndCallsService(dataSource, {} as never, {} as never, userFederation as never, {} as never, callService as never, {} as never);
		await expect(
			svc.handleIncomingCallSignal(makeBuddy(), makeActor(), {
				conversationId: "conv-1",
				targetUserId: "local-1",
				callId: "call-1",
				payload: "{}",
			}),
		).rejects.toThrow(/blocked/i);
		expect(callService.enqueueSignal).not.toHaveBeenCalled();
	});
});
