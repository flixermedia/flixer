import { describe, expect, it, vi } from "vitest";
import { generateEd25519KeyPair, generateInviteToken, hashInviteToken, signEd25519, signIdentityDocument, buildCanonicalRequestString } from "./buddyCrypto.js";
import { BuddyPairingService } from "./buddyPairingService.js";
import { BuddyIdentityService } from "./buddyIdentityService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyReplayService } from "./buddyReplayService.js";

describe("BuddyPairingService", () => {
	it("rejects invitation creation if advertisedEndpoint is not configured", async () => {
		const identityService = {
			getLocalIdentity: vi.fn().mockResolvedValue({
				serverId: "11111111-1111-4111-8111-111111111111",
				name: "Alpha",
				advertisedEndpoint: null,
			}),
		} as unknown as BuddyIdentityService;

		const service = new BuddyPairingService({} as never, identityService, {} as never, {} as never, {} as never);
		await expect(service.createInvitation("admin-1", {})).rejects.toThrow(/Advertised Endpoint/i);
	});

	it("rejects incoming pair request with replayed nonce or invalid signature", async () => {
		const remoteKeys = generateEd25519KeyPair();
		const localKeys = generateEd25519KeyPair();
		const remoteIdentity = signIdentityDocument(
			{
				serverId: "22222222-2222-4222-8222-222222222222",
				name: "Beta",
				advertisedEndpoint: "https://beta.example.com",
				publicKey: remoteKeys.publicKey,
				keyFingerprint: remoteKeys.keyFingerprint,
				algorithm: "Ed25519",
				version: "1.0.0",
				capabilities: ["federation.v1"],
				timestamp: new Date().toISOString(),
			},
			remoteKeys.privateKey,
		);

		const replayService = {
			consumeNonce: vi.fn().mockResolvedValue(false),
		} as unknown as BuddyReplayService;

		const identityService = {
			getLocalIdentity: vi.fn().mockResolvedValue({
				serverId: "11111111-1111-4111-8111-111111111111",
				publicKey: localKeys.publicKey,
			}),
		} as unknown as BuddyIdentityService;

		const auditService = { record: vi.fn() } as unknown as BuddyAuditService;
		const service = new BuddyPairingService({} as never, identityService, {} as never, auditService, replayService);

		const ts = String(Date.now());
		const nonce = "nonce-abc-1234";
		const body = JSON.stringify({ inviteToken: "tok", identity: remoteIdentity });
		const sig = signEd25519(remoteKeys.privateKey, buildCanonicalRequestString("POST", "/api/federation/v1/pair/request", ts, nonce, body));

		await expect(
			service.handleIncomingPairRequest(
				{ serverId: remoteIdentity.serverId, timestamp: ts, nonce, signature: sig },
				body,
				{ inviteToken: "tok", identity: remoteIdentity },
			),
		).rejects.toThrow(/nonce has already been used/i);
	});

	it("rejects incoming pair request if invitation is revoked", async () => {
		const remoteKeys = generateEd25519KeyPair();
		const remoteIdentity = signIdentityDocument(
			{
				serverId: "22222222-2222-4222-8222-222222222222",
				name: "Beta",
				advertisedEndpoint: "https://beta.example.com",
				publicKey: remoteKeys.publicKey,
				keyFingerprint: remoteKeys.keyFingerprint,
				algorithm: "Ed25519",
				version: "1.0.0",
				capabilities: ["federation.v1"],
				timestamp: new Date().toISOString(),
			},
			remoteKeys.privateKey,
		);

		const rawToken = generateInviteToken();
		const fakeDataSource = {
			getRepository: vi.fn().mockReturnValue({
				findOneBy: vi.fn().mockResolvedValue({
					id: "inv-1",
					tokenHash: hashInviteToken(rawToken),
					revokedAt: new Date(),
					expiresAt: new Date(Date.now() + 60_000),
					maxUses: 1,
					usesCount: 0,
				}),
			}),
		};

		const service = new BuddyPairingService(
			fakeDataSource as never,
			{
				getLocalIdentity: vi.fn().mockResolvedValue({ serverId: "11111111-1111-4111-8111-111111111111" }),
				getNetworkPolicy: vi.fn().mockResolvedValue({ allowPrivateNetworks: false, allowInsecureHttp: false }),
			} as never,
			{} as never,
			{ record: vi.fn() } as never,
			{ consumeNonce: vi.fn().mockResolvedValue(true) } as never,
		);

		const ts = String(Date.now());
		const nonce = "nonce-fresh-1234";
		const body = JSON.stringify({ inviteToken: rawToken, identity: remoteIdentity });
		const sig = signEd25519(remoteKeys.privateKey, buildCanonicalRequestString("POST", "/api/federation/v1/pair/request", ts, nonce, body));

		await expect(
			service.handleIncomingPairRequest(
				{ serverId: remoteIdentity.serverId, timestamp: ts, nonce, signature: sig },
				body,
				{ inviteToken: rawToken, identity: remoteIdentity },
			),
		).rejects.toThrow(/revoked/i);
	});
});
