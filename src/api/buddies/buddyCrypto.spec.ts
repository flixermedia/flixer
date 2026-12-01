import { describe, expect, it } from "vitest";
import {
	buildCanonicalRequestString,
	computeKeyFingerprint,
	decodeInviteBundle,
	encodeInviteBundle,
	generateEd25519KeyPair,
	generateInviteToken,
	hashInviteToken,
	isTimestampWithinSkew,
	signActorAssertion,
	signEd25519,
	signIdentityDocument,
	verifyActorAssertion,
	verifyEd25519,
	verifyIdentityDocument,
} from "./buddyCrypto.js";

describe("buddyCrypto", () => {
	it("generates Ed25519 keypairs and verifies signatures", () => {
		const pair = generateEd25519KeyPair();
		expect(pair.keyFingerprint).toBe(computeKeyFingerprint(pair.publicKey));
		expect(pair.keyFingerprint.startsWith("sha256:")).toBe(true);

		const msg = buildCanonicalRequestString("POST", "/api/federation/v1/ping", "1700000000000", "nonce-1234", '{"ok":true}');
		const sig = signEd25519(pair.privateKey, msg);
		expect(verifyEd25519(pair.publicKey, msg, sig)).toBe(true);
		expect(verifyEd25519(pair.publicKey, `${msg}tampered`, sig)).toBe(false);
	});

	it("signs and verifies identity documents and detects tampering", () => {
		const pair = generateEd25519KeyPair();
		const doc = signIdentityDocument(
			{
				serverId: "11111111-1111-4111-8111-111111111111",
				name: "Alpha Flixer",
				advertisedEndpoint: "https://alpha.example.com",
				publicKey: pair.publicKey,
				keyFingerprint: pair.keyFingerprint,
				algorithm: "Ed25519",
				version: "1.13.23",
				capabilities: ["federation.v1"],
				timestamp: new Date().toISOString(),
			},
			pair.privateKey,
		);

		expect(verifyIdentityDocument(doc)).toBe(true);
		expect(verifyIdentityDocument({ ...doc, name: "Evil Flixer" })).toBe(false);
		expect(verifyIdentityDocument({ ...doc, keyFingerprint: "sha256:0000" })).toBe(false);
	});

	it("validates timestamp skew and invite bundles", () => {
		const now = 1_700_000_000_000;
		expect(isTimestampWithinSkew(String(now), now)).toBe(true);
		expect(isTimestampWithinSkew(String(now - 299_000), now)).toBe(true);
		expect(isTimestampWithinSkew(String(now - 301_000), now)).toBe(false);
		expect(isTimestampWithinSkew("not-a-number", now)).toBe(false);

		const token = generateInviteToken();
		expect(hashInviteToken(token)).toHaveLength(64);

		const uri = encodeInviteBundle({
			v: 1,
			endpoint: "https://alpha.example.com",
			serverId: "11111111-1111-4111-8111-111111111111",
			serverName: "Alpha",
			keyFingerprint: "sha256:abcd",
			token,
			expiresAt: "2026-12-01T00:00:00.000Z",
		});
		const decoded = decodeInviteBundle(uri);
		expect(decoded?.token).toBe(token);
		expect(decoded?.endpoint).toBe("https://alpha.example.com");
		expect(decodeInviteBundle("invalid://foo")).toBeNull();
	});

	it("signs and verifies actor assertions and prevents server spoofing or expiry", () => {
		const pair = generateEd25519KeyPair();
		const now = 1_700_000_000;
		const token = signActorAssertion(
			{
				iss: "server-a",
				sub: "user-123",
				username: "ashley",
				displayName: "Ashley",
				avatarUrl: null,
			},
			pair.privateKey,
			60,
			now,
		);

		const verified = verifyActorAssertion(token, "server-a", pair.publicKey, now + 10);
		expect(verified).toMatchObject({ iss: "server-a", sub: "user-123", username: "ashley", displayName: "Ashley" });

		// Rejects spoofing another server ID
		expect(verifyActorAssertion(token, "server-b", pair.publicKey, now + 10)).toBeNull();
		// Rejects expired token
		expect(verifyActorAssertion(token, "server-a", pair.publicKey, now + 120)).toBeNull();
		// Rejects tampered payload
		const [, sig] = token.split(".");
		const fakePayload = Buffer.from(JSON.stringify({ iss: "server-a", sub: "admin", username: "admin", iat: now, exp: now + 60, jti: "x" })).toString("base64url");
		expect(verifyActorAssertion(`${fakePayload}.${sig}`, "server-a", pair.publicKey, now)).toBeNull();
	});
});
