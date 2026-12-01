import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from "typeorm";

export const BUDDY_SERVER_STATUSES = ["pending_approval", "pending_remote", "connected", "disconnected", "revoked"] as const;
export type BuddyServerStatus = (typeof BUDDY_SERVER_STATUSES)[number];

/** A remote Flixer server with an established or pending Buddy relationship. */
@Entity("buddy_servers")
@Index("IDX_buddy_servers_status", ["status"])
export class BuddyServer {

	@PrimaryColumn("uuid")
	id!: string;

	@Column({ name: "remote_server_id", type: "uuid", unique: true })
	remoteServerId!: string;

	@Column({ type: "varchar", length: 200 })
	name!: string;

	@Column({ name: "advertised_endpoint", type: "text" })
	advertisedEndpoint!: string;

	@Column({ name: "public_key", type: "text" })
	publicKey!: string;

	@Column({ name: "key_fingerprint", type: "varchar", length: 128 })
	keyFingerprint!: string;

	@Column({ type: "varchar", length: 64, nullable: true })
	version!: string | null;

	@Column({ type: "jsonb", default: () => "'[]'" })
	capabilities!: string[];

	@Column({ type: "varchar", length: 32, default: "pending_approval" })
	status!: BuddyServerStatus;

	@Column({ name: "last_seen_at", type: "timestamptz", nullable: true })
	lastSeenAt!: Date | null;

	@Column({ name: "last_error", type: "text", nullable: true })
	lastError!: string | null;

	@Column({ name: "consecutive_failures", type: "integer", default: 0 })
	consecutiveFailures!: number;

	@Column({ name: "next_retry_at", type: "timestamptz", nullable: true })
	nextRetryAt!: Date | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
