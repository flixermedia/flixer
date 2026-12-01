import { ArrayOf, Enum, Integer, Max, MaxLength, Min, Nullable, Optional, Property } from "@tsed/schema";
import type { BuddyMetadataSyncPolicy } from "./buddyTypes.js";

export class UpdateBuddyEndpointRequest {

	@Property(String)
	@Nullable(String)
	@Optional()
	advertisedEndpoint?: string | null;
}

export class UpdateBuddyNetworkPolicyRequest {

	@Property(Boolean)
	@Optional()
	allowPrivateNetworks?: boolean;

	@Property(Boolean)
	@Optional()
	allowInsecureHttp?: boolean;
}

export class CreateBuddyInvitationRequest {

	@Property(String)
	@Nullable(String)
	@MaxLength(120)
	@Optional()
	label?: string | null;

	@Property(Number)
	@Integer()
	@Min(1)
	@Max(720)
	@Optional()
	expiresInHours?: number;

	@Property(Number)
	@Integer()
	@Min(1)
	@Max(100)
	@Optional()
	maxUses?: number;
}

export class AcceptBuddyInvitationRequest {

	@Property(String)
	@Optional()
	inviteUri?: string;

	@Property(String)
	@Optional()
	endpoint?: string;

	@Property(String)
	@Optional()
	token?: string;

	@Property(String)
	@Optional()
	expectedFingerprint?: string;
}

export class BuddyMetadataSyncPolicyRequest implements Partial<BuddyMetadataSyncPolicy> {

	@Property(Boolean)
	@Optional()
	allowImages?: boolean;

	@Property(Boolean)
	@Optional()
	allowTrickplay?: boolean;

	@Property(Boolean)
	@Optional()
	allowThemes?: boolean;

	@Property(Boolean)
	@Optional()
	allowDescriptions?: boolean;

	@Property(Boolean)
	@Optional()
	allowSegments?: boolean;

	@Property(Boolean)
	@Optional()
	requireAttribution?: boolean;
}

export class UpdateBuddyPermissionsRequest {

	@Property(Boolean)
	@Optional()
	sharingEnabled?: boolean;

	@Property(Boolean)
	@Optional()
	allowCatalogueVisibility?: boolean;

	@Property(Boolean)
	@Optional()
	allowRemotePlayback?: boolean;

	@Property(Boolean)
	@Optional()
	allowTranscoding?: boolean;

	@Property(Number)
	@Nullable(Number)
	@Integer()
	@Min(1)
	@Max(100)
	@Optional()
	maxConcurrentStreams?: number | null;

	@ArrayOf(String)
	@Optional()
	sharedLibraryIds?: string[];

	@Property(Boolean)
	@Optional()
	allowUserFederation?: boolean;

	@Property(Boolean)
	@Optional()
	allowMessaging?: boolean;

	@Property(Boolean)
	@Optional()
	allowWatchParties?: boolean;

	@Property(Boolean)
	@Optional()
	allowCalls?: boolean;

	@Property(Boolean)
	@Optional()
	allowFederatedPayments?: boolean;

	@Property(Boolean)
	@Optional()
	allowMetadataSync?: boolean;

	@Property(BuddyMetadataSyncPolicyRequest)
	@Optional()
	metadataSyncPolicy?: BuddyMetadataSyncPolicyRequest;

	@Property(Boolean)
	@Optional()
	allowMediaDiscovery?: boolean;

	@Property(Boolean)
	@Optional()
	allowMediaTransfer?: boolean;

	@Enum("auto", "approval_required")
	@Optional()
	mediaTransferApproval?: "auto" | "approval_required";

	@ArrayOf(String)
	@Optional()
	transferLibraryIds?: string[];
}
