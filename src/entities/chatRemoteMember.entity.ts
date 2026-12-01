import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/** Represents a remote Buddy user participating in a local ChatConversation. */
@Entity("chat_remote_members")
@Index("uq_chat_remote_members_conv_user", ["conversationId", "buddyServerId", "remoteUserId"], { unique: true })
@Index("idx_chat_remote_members_conv", ["conversationId"])
export class ChatRemoteMember {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "conversation_id", type: "uuid" })
	conversationId!: string;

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

	@Column({ type: "varchar", length: 16, default: "member" })
	role!: "owner" | "member";

	@CreateDateColumn({ name: "joined_at", type: "timestamptz" })
	joinedAt!: Date;

	@Column({ name: "last_read_at", type: "timestamptz", nullable: true })
	lastReadAt!: Date | null;
}
