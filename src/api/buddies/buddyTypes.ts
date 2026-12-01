import type { BuddyAuditEventType } from "../../entities/buddyAuditLog.entity.js";
import type { BuddyServerStatus } from "../../entities/buddyServer.entity.js";

export const BUDDY_HEADER_SERVER_ID = "x-flixer-server-id";
export const BUDDY_HEADER_TIMESTAMP = "x-flixer-timestamp";
export const BUDDY_HEADER_NONCE = "x-flixer-nonce";
export const BUDDY_HEADER_SIGNATURE = "x-flixer-signature";
export const BUDDY_HEADER_ACTOR = "x-flixer-actor";
export const BUDDY_ACTOR_CONTEXT_KEY = "buddyActor";

export const BUDDY_INVITE_URI_PREFIX = "flixer-buddy://";
export const BUDDY_CAPABILITIES = [
	"federation.v1",
	"buddy.pairing.v1",
	"users.v1",
	"messaging.v1",
	"parties.v1",
	"calls.v1",
	"payments.v1",
	"metadata.sync.v1",
	"media.share.v1",
] as const;
export const BUDDY_MAX_CLOCK_SKEW_MS = 300_000;
export const BUDDY_NONCE_TTL_SECONDS = 600;
export const BUDDY_ACTOR_TTL_SECONDS = 60;

export interface BuddyActorClaims {
	iss: string;
	sub: string;
	username: string;
	displayName: string | null;
	avatarUrl: string | null;
	iat: number;
	exp: number;
	jti: string;
}

export interface BuddyMetadataSyncPolicy {
	allowImages: boolean;
	allowTrickplay: boolean;
	allowThemes: boolean;
	allowDescriptions: boolean;
	allowSegments: boolean;
	requireAttribution: boolean;
}

export const DEFAULT_METADATA_SYNC_POLICY: BuddyMetadataSyncPolicy = {
	allowImages: true,
	allowTrickplay: true,
	allowThemes: true,
	allowDescriptions: true,
	allowSegments: true,
	requireAttribution: false,
};

export interface SignedIdentityDocument {
	serverId: string;
	name: string;
	advertisedEndpoint: string | null;
	publicKey: string;
	keyFingerprint: string;
	algorithm: "Ed25519";
	version: string;
	capabilities: string[];
	timestamp: string;
	signature: string;
}

export interface BuddyInviteBundle {
	v: 1;
	endpoint: string;
	serverId: string;
	serverName: string;
	keyFingerprint: string;
	token: string;
	expiresAt: string;
}

export interface BuddyPairRequestPayload {
	inviteToken: string;
	identity: SignedIdentityDocument;
}

export interface BuddyPairConfirmPayload {
	identity: SignedIdentityDocument;
}

export interface BuddyPingResponse {
	ok: true;
	serverId: string;
	name: string;
	version: string;
	capabilities: string[];
	timestamp: string;
}

export interface BuddyPermissionDto {
	sharingEnabled: boolean;
	allowCatalogueVisibility: boolean;
	allowRemotePlayback: boolean;
	allowTranscoding: boolean;
	maxConcurrentStreams: number | null;
	sharedLibraryIds: string[];
	allowUserFederation: boolean;
	allowMessaging: boolean;
	allowWatchParties: boolean;
	allowCalls: boolean;
	allowFederatedPayments: boolean;
	allowMetadataSync: boolean;
	metadataSyncPolicy: BuddyMetadataSyncPolicy;
	allowMediaDiscovery: boolean;
	allowMediaTransfer: boolean;
	mediaTransferApproval: "auto" | "approval_required";
	transferLibraryIds: string[];
	updatedAt: string;
}

export interface BuddyServerDto {
	id: string;
	remoteServerId: string;
	name: string;
	advertisedEndpoint: string;
	publicKey: string;
	keyFingerprint: string;
	version: string | null;
	capabilities: string[];
	status: BuddyServerStatus;
	lastSeenAt: string | null;
	lastError: string | null;
	consecutiveFailures: number;
	nextRetryAt: string | null;
	createdAt: string;
	updatedAt: string;
	permissions: BuddyPermissionDto;
}

export interface BuddyInvitationDto {
	id: string;
	label: string | null;
	createdByUserId: string | null;
	expiresAt: string;
	maxUses: number;
	usesCount: number;
	revokedAt: string | null;
	status: "active" | "expired" | "exhausted" | "revoked";
	createdAt: string;
}

export interface BuddyAuditLogDto {
	id: string;
	buddyServerId: string | null;
	remoteServerId: string | null;
	actorUserId: string | null;
	eventType: BuddyAuditEventType;
	details: Record<string, unknown>;
	createdAt: string;
}
