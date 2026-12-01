import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/**
 * Per-user block list supporting local users, specific remote Buddy users,
 * or entire remote Buddy servers (when `blockedRemoteUserId` is null).
 */
@Entity("user_blocks")
@Index("idx_user_blocks_blocker", ["blockerUserId"])
export class UserBlock {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "blocker_user_id", type: "uuid" })
	blockerUserId!: string;

	@Column({ name: "blocked_local_user_id", type: "uuid", nullable: true })
	blockedLocalUserId!: string | null;

	@Column({ name: "blocked_buddy_server_id", type: "uuid", nullable: true })
	blockedBuddyServerId!: string | null;

	@Column({ name: "blocked_remote_user_id", type: "uuid", nullable: true })
	blockedRemoteUserId!: string | null;

	@Column({ type: "varchar", length: 256, nullable: true })
	reason!: string | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;
}
