import { Column, Entity, PrimaryColumn, UpdateDateColumn } from "typeorm";
import { DEFAULT_METADATA_SYNC_POLICY, type BuddyMetadataSyncPolicy } from "../api/buddies/buddyTypes.js";

/** Per-Buddy opt-in sharing and federation permissions enforced by the hosting server. */
@Entity("buddy_permissions")
export class BuddyPermission {

	@PrimaryColumn({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "sharing_enabled", type: "boolean", default: false })
	sharingEnabled!: boolean;

	@Column({ name: "allow_catalogue_visibility", type: "boolean", default: false })
	allowCatalogueVisibility!: boolean;

	@Column({ name: "allow_remote_playback", type: "boolean", default: false })
	allowRemotePlayback!: boolean;

	@Column({ name: "allow_transcoding", type: "boolean", default: false })
	allowTranscoding!: boolean;

	@Column({ name: "max_concurrent_streams", type: "integer", nullable: true })
	maxConcurrentStreams!: number | null;

	@Column({ name: "shared_library_ids", type: "jsonb", default: () => "'[]'" })
	sharedLibraryIds!: string[];

	@Column({ name: "allow_user_federation", type: "boolean", default: false })
	allowUserFederation!: boolean;

	@Column({ name: "allow_messaging", type: "boolean", default: false })
	allowMessaging!: boolean;

	@Column({ name: "allow_watch_parties", type: "boolean", default: false })
	allowWatchParties!: boolean;

	@Column({ name: "allow_calls", type: "boolean", default: false })
	allowCalls!: boolean;

	@Column({ name: "allow_federated_payments", type: "boolean", default: false })
	allowFederatedPayments!: boolean;

	@Column({ name: "allow_metadata_sync", type: "boolean", default: false })
	allowMetadataSync!: boolean;

	@Column({ name: "metadata_sync_policy", type: "jsonb", default: () => `'${JSON.stringify(DEFAULT_METADATA_SYNC_POLICY)}'` })
	metadataSyncPolicy!: BuddyMetadataSyncPolicy;

	@Column({ name: "allow_media_discovery", type: "boolean", default: false })
	allowMediaDiscovery!: boolean;

	@Column({ name: "allow_media_transfer", type: "boolean", default: false })
	allowMediaTransfer!: boolean;

	@Column({ name: "media_transfer_approval", type: "varchar", length: 24, default: "approval_required" })
	mediaTransferApproval!: "auto" | "approval_required";

	@Column({ name: "transfer_library_ids", type: "jsonb", default: () => "'[]'" })
	transferLibraryIds!: string[];

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
