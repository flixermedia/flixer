import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from "typeorm";

/**
 * Authorised remote playback session tracked on the hosting server.
 * Enforces expiry, revocation, and concurrent stream limits across all API replicas.
 */
@Entity("buddy_playback_sessions")
@Index("IDX_buddy_playback_sessions_buddy_active", ["buddyServerId", "revokedAt", "expiresAt"])
export class BuddyPlaybackSession {

	@PrimaryColumn("uuid")
	id!: string;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_user_ref", type: "varchar", length: 128 })
	remoteUserRef!: string;

	@Column({ name: "media_item_id", type: "uuid" })
	mediaItemId!: string;

	@Column({ name: "expires_at", type: "timestamptz" })
	expiresAt!: Date;

	@Column({ name: "revoked_at", type: "timestamptz", nullable: true })
	revokedAt!: Date | null;

	@Column({ name: "last_heartbeat_at", type: "timestamptz" })
	lastHeartbeatAt!: Date;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;
}
