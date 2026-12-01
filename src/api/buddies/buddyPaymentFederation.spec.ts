import { describe, expect, it, vi } from "vitest";
import { BuddyPaymentFederationService } from "./buddyPaymentFederationService.js";
import type { BuddyServer } from "../../entities/buddyServer.entity.js";
import type { BuddyActorClaims } from "./buddyTypes.js";

function makeBuddy(): BuddyServer {
	return {
		id: "buddy-1",
		remoteServerId: "remote-server-1",
		name: "Remote Flixer",
		advertisedEndpoint: "https://remote.example.com",
		status: "connected",
	} as unknown as BuddyServer;
}

function makeActor(): BuddyActorClaims {
	return {
		iss: "remote-server-1",
		sub: "remote-user-1",
		username: "bob",
		displayName: "Bob",
		avatarUrl: null,
		iat: 1_700_000_000,
		exp: 1_700_000_060,
		jti: "jti-1",
	};
}

describe("BuddyPaymentFederationService", () => {
	it("blocks playback with 402 PaymentRequired when item has an active product and no host entitlement", async () => {
		const entitlements = {
			contextsFor: vi.fn().mockResolvedValue(new Map([["item-1", { ids: ["item-1"], kind: "movie", artists: [] }]])),
		};
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "PaymentProduct") {
					return {
						find: vi.fn().mockResolvedValue([
							{ id: "prod-1", kind: "buy", scope: { type: "item", ref: "item-1" }, prices: [{ currency: "usd", amountMinor: 499 }], active: true },
						]),
					};
				}
				if (entity.name === "FederatedEntitlement") {
					return { find: vi.fn().mockResolvedValue([]) };
				}
				return {};
			}),
		} as never;

		const svc = new BuddyPaymentFederationService(dataSource, {} as never, {} as never, {} as never, entitlements as never, {} as never);
		await expect(svc.assertHostPlaybackAllowed(makeBuddy(), "remote-user-1", "item-1")).rejects.toThrow(/purchase or rental/i);
	});

	it("never trusts client alone: verifies provider.retrieveCharge before granting entitlement", async () => {
		const session = {
			id: "sess-1",
			buddyServerId: "buddy-1",
			remoteUserId: "remote-user-1",
			mediaItemId: "item-1",
			kind: "buy",
			currency: "usd",
			amountMinor: 499,
			rentalHours: null,
			returnUrl: "https://server-a.test/media/1",
			handoffTokenHash: "493c98447670812f38484f53632e10a5948f48c0f0e6f8d3e49c1a11c12066e7", // sha256("tok")
			status: "pending",
			expiresAt: new Date(Date.now() + 60_000),
		};
		const provider = {
			name: "stripe" as const,
			charge: vi.fn().mockResolvedValue({ status: "paid", providerRef: "pi_123" }),
			retrieveCharge: vi.fn().mockResolvedValue({ status: "failed", providerRef: "pi_123" }),
		};
		const saveFn = vi.fn();
		const dataSource = {
			getRepository: vi.fn((entity: { name: string }) => {
				if (entity.name === "FederatedCheckoutSession") {
					return { findOneBy: vi.fn().mockResolvedValue(session), save: saveFn };
				}
				return {};
			}),
		} as never;
		const paymentConfig = { provider: vi.fn().mockResolvedValue(provider) };

		const svc = new BuddyPaymentFederationService(dataSource, {} as never, {} as never, {} as never, {} as never, paymentConfig as never);
		// Use matching token hash
		const { hashInviteToken } = await import("./buddyCrypto.js");
		session.handoffTokenHash = hashInviteToken("tok");
		await expect(svc.completePublicCheckout("sess-1", "tok", { paymentMethodId: "pm_1" })).rejects.toThrow(/verification failed/i);
		expect(provider.retrieveCharge).toHaveBeenCalledWith("pi_123");
	});
});
