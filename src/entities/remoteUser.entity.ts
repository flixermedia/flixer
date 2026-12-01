import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

/** Cached profile and presence state for a user whose home is a connected Buddy server. */
@Entity("remote_users")
@Index("uq_remote_users_server_user", ["buddyServerId", "remoteUserId"], { unique: true })
@Index("idx_remote_users_server_username", ["buddyServerId", "username"])
export class RemoteUser {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_user_id", type: "uuid" })
	remoteUserId!: string;

	@Column({ type: "varchar", length: 64 })
	username!: string;

	@Column({ name: "display_name", type: "varchar", length: 64, nullable: true })
	displayName!: string | null;

	@Column({ name: "avatar_url", type: "text", nullable: true })
	avatarUrl!: string | null;

	@Column({ name: "profile_visibility", type: "varchar", length: 16, default: "public" })
	profileVisibility!: "public" | "hidden" | "friends";

	@Column({ name: "presence_status", type: "varchar", length: 16, nullable: true })
	presenceStatus!: "online" | "away" | "offline" | null;

	@Column({ name: "last_synced_at", type: "timestamptz", nullable: true })
	lastSyncedAt!: Date | null;

	@Column({ name: "stale_at", type: "timestamptz", nullable: true })
	staleAt!: Date | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
