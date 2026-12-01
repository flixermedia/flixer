import { Column, Entity, PrimaryColumn, UpdateDateColumn } from "typeorm";

export const BUDDY_SYNC_STATES = ["idle", "syncing", "error"] as const;
export type BuddySyncStatus = (typeof BUDDY_SYNC_STATES)[number];

/**
 * Distributed synchronisation state for a Buddy server's remote catalogue.
 * Uses leaseOwner + leaseExpiresAt so horizontally scaled API replicas never
 * duplicate sync work and can recover mid-sync if a replica restarts.
 */
@Entity("buddy_sync_states")
export class BuddySyncState {

	@PrimaryColumn({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ type: "varchar", length: 16, default: "idle" })
	state!: BuddySyncStatus;

	@Column({ name: "sync_cursor", type: "text", nullable: true })
	syncCursor!: string | null;

	@Column({ name: "per_library_cursors", type: "jsonb", default: () => "'{}'" })
	perLibraryCursors!: Record<string, { afterUpdatedAt?: string; afterId?: string; lastTombstoneAt?: string }>;

	@Column({ name: "lease_owner", type: "varchar", length: 128, nullable: true })
	leaseOwner!: string | null;

	@Column({ name: "lease_expires_at", type: "timestamptz", nullable: true })
	leaseExpiresAt!: Date | null;

	@Column({ name: "last_synced_at", type: "timestamptz", nullable: true })
	lastSyncedAt!: Date | null;

	@Column({ name: "last_error", type: "text", nullable: true })
	lastError!: string | null;

	@Column({ name: "items_synced", type: "integer", default: 0 })
	itemsSynced!: number;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
