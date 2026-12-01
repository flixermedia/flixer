import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { appConfig } from "../../config/store/appConfig.js";
import { aesGcmDecrypt, aesGcmEncrypt, deriveAesKey } from "../../utils/aesGcm.js";
import { BUDDY_ACTOR_TTL_SECONDS, BUDDY_INVITE_URI_PREFIX, BUDDY_MAX_CLOCK_SKEW_MS, type BuddyActorClaims, type BuddyInviteBundle, type SignedIdentityDocument } from "./buddyTypes.js";

const BUDDY_KEY_CONTEXT = "flixer:buddy:identity:v1";
const BUDDY_KEY_AAD = Buffer.from(BUDDY_KEY_CONTEXT);

function getBuddyEncryptionKey(): Buffer {
	return deriveAesKey(appConfig().require("appSecret"), BUDDY_KEY_CONTEXT, "APP_SECRET must be at least 32 bytes to store Buddy server identity keys.");
}

export function encryptBuddyPrivateKey(privateKeyBase64Url: string): string {
	return aesGcmEncrypt(privateKeyBase64Url, getBuddyEncryptionKey(), BUDDY_KEY_AAD);
}

export function decryptBuddyPrivateKey(encoded: string): string {
	return aesGcmDecrypt(encoded, getBuddyEncryptionKey(), BUDDY_KEY_AAD, "Stored Buddy server private key is corrupted.");
}

/** Computes a human-readable SHA-256 fingerprint for an Ed25519 SPKI public key. */
export function computeKeyFingerprint(publicKeyBase64Url: string): string {
	const raw = Buffer.from(publicKeyBase64Url, "base64url");
	const hex = createHash("sha256").update(raw).digest("hex");
	return `sha256:${hex}`;
}

/** Generates a new Ed25519 keypair encoded as base64url SPKI (public) and PKCS8 (private). */
export function generateEd25519KeyPair(): { publicKey: string; privateKey: string; keyFingerprint: string } {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const publicDer = publicKey.export({ type: "spki", format: "der" });
	const privateDer = privateKey.export({ type: "pkcs8", format: "der" });
	const publicBase64Url = Buffer.from(publicDer).toString("base64url");
	const privateBase64Url = Buffer.from(privateDer).toString("base64url");
	return {
		publicKey: publicBase64Url,
		privateKey: privateBase64Url,
		keyFingerprint: computeKeyFingerprint(publicBase64Url),
	};
}

/** Builds the canonical string signed in every federation HTTP request. */
export function buildCanonicalRequestString(method: string, pathWithQuery: string, timestamp: string, nonce: string, body: string | Buffer): string {
	const bodyHash = createHash("sha256").update(body).digest("hex");
	return `${method.toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${bodyHash}`;
}

/** Signs an arbitrary UTF-8 payload using an Ed25519 PKCS8 base64url private key. */
export function signEd25519(privateKeyBase64Url: string, payload: string): string {
	const key = createPrivateKey({
		key: Buffer.from(privateKeyBase64Url, "base64url"),
		format: "der",
		type: "pkcs8",
	});
	return sign(null, Buffer.from(payload, "utf8"), key).toString("base64url");
}

/** Verifies an Ed25519 signature against a base64url SPKI public key. */
export function verifyEd25519(publicKeyBase64Url: string, payload: string, signatureBase64Url: string): boolean {
	try {
		const key = createPublicKey({
			key: Buffer.from(publicKeyBase64Url, "base64url"),
			format: "der",
			type: "spki",
		});
		return verify(null, Buffer.from(payload, "utf8"), key, Buffer.from(signatureBase64Url, "base64url"));
	} catch {
		return false;
	}
}

export function buildIdentityCanonicalString(doc: Omit<SignedIdentityDocument, "signature">): string {
	return JSON.stringify({
		serverId: doc.serverId,
		name: doc.name,
		advertisedEndpoint: doc.advertisedEndpoint,
		publicKey: doc.publicKey,
		keyFingerprint: doc.keyFingerprint,
		algorithm: doc.algorithm,
		version: doc.version,
		capabilities: [...doc.capabilities].sort(),
		timestamp: doc.timestamp,
	});
}

export function signIdentityDocument(doc: Omit<SignedIdentityDocument, "signature">, privateKeyBase64Url: string): SignedIdentityDocument {
	const signature = signEd25519(privateKeyBase64Url, buildIdentityCanonicalString(doc));
	return { ...doc, signature };
}

export function verifyIdentityDocument(doc: SignedIdentityDocument, nowMs = Date.now()): boolean {
	if (doc.algorithm !== "Ed25519" || !doc.serverId || !doc.publicKey || !doc.signature) {
		return false;
	}
	if (computeKeyFingerprint(doc.publicKey) !== doc.keyFingerprint) {
		return false;
	}
	const ts = Date.parse(doc.timestamp);
	if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > BUDDY_MAX_CLOCK_SKEW_MS) {
		return false;
	}
	const { signature, ...unsigned } = doc;
	return verifyEd25519(doc.publicKey, buildIdentityCanonicalString(unsigned), signature);
}

export function generateInviteToken(): string {
	return randomBytes(32).toString("base64url");
}

export function hashInviteToken(rawToken: string): string {
	return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function encodeInviteBundle(bundle: BuddyInviteBundle): string {
	return `${BUDDY_INVITE_URI_PREFIX}${Buffer.from(JSON.stringify(bundle), "utf8").toString("base64url")}`;
}

export function decodeInviteBundle(input: string): BuddyInviteBundle | null {
	const trimmed = input.trim();
	if (!trimmed.startsWith(BUDDY_INVITE_URI_PREFIX)) {
		return null;
	}
	const encoded = trimmed.slice(BUDDY_INVITE_URI_PREFIX.length);
	if (!encoded) {
		return null;
	}
	try {
		const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<BuddyInviteBundle>;
		if (
			parsed.v !== 1 ||
			typeof parsed.endpoint !== "string" ||
			typeof parsed.serverId !== "string" ||
			typeof parsed.serverName !== "string" ||
			typeof parsed.keyFingerprint !== "string" ||
			typeof parsed.token !== "string" ||
			typeof parsed.expiresAt !== "string"
		) {
			return null;
		}
		return parsed as BuddyInviteBundle;
	} catch {
		return null;
	}
}

export function isTimestampWithinSkew(timestampHeader: string, nowMs = Date.now(), maxSkewMs = BUDDY_MAX_CLOCK_SKEW_MS): boolean {
	const parsed = Number(timestampHeader);
	if (!Number.isFinite(parsed)) {
		return false;
	}
	return Math.abs(nowMs - parsed) <= maxSkewMs;
}

/** Signs a short-lived Ed25519 actor assertion proving a local user initiated a federated S2S request. */
export function signActorAssertion(
	claims: Omit<BuddyActorClaims, "iat" | "exp" | "jti">,
	privateKeyBase64Url: string,
	ttlSeconds = BUDDY_ACTOR_TTL_SECONDS,
	nowSeconds = Math.floor(Date.now() / 1000),
): string {
	const full: BuddyActorClaims = {
		iss: claims.iss,
		sub: claims.sub,
		username: claims.username,
		displayName: claims.displayName ?? null,
		avatarUrl: claims.avatarUrl ?? null,
		iat: nowSeconds,
		exp: nowSeconds + ttlSeconds,
		jti: randomBytes(12).toString("base64url"),
	};
	const payload = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
	const sig = signEd25519(privateKeyBase64Url, payload);
	return `${payload}.${sig}`;
}

/** Verifies an Ed25519 actor assertion against the authenticated Buddy server's identity and public key. */
export function verifyActorAssertion(
	token: string,
	expectedServerId: string,
	publicKeyBase64Url: string,
	nowSeconds = Math.floor(Date.now() / 1000),
): BuddyActorClaims | null {
	const parts = token.trim().split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) {
		return null;
	}
	const [payload, sig] = parts;
	if (!verifyEd25519(publicKeyBase64Url, payload, sig)) {
		return null;
	}
	try {
		const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<BuddyActorClaims>;
		if (
			parsed.iss !== expectedServerId ||
			typeof parsed.sub !== "string" ||
			!parsed.sub ||
			typeof parsed.username !== "string" ||
			!parsed.username ||
			typeof parsed.iat !== "number" ||
			typeof parsed.exp !== "number" ||
			typeof parsed.jti !== "string" ||
			!parsed.jti
		) {
			return null;
		}
		if (parsed.iat > nowSeconds + 60 || parsed.exp < nowSeconds - 30 || parsed.exp - parsed.iat > 300) {
			return null;
		}
		return {
			iss: parsed.iss,
			sub: parsed.sub,
			username: parsed.username,
			displayName: typeof parsed.displayName === "string" ? parsed.displayName : null,
			avatarUrl: typeof parsed.avatarUrl === "string" ? parsed.avatarUrl : null,
			iat: parsed.iat,
			exp: parsed.exp,
			jti: parsed.jti,
		};
	} catch {
		return null;
	}
}
