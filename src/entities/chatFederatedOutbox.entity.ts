import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

export type ChatOutboxStatus = "pending" | "delivered" | "failed";

/** Durable outbox for federated chat events with idempotency keys and exponential retry. */
@Entity("chat_federated_outbox")
@Index("uq_chat_outbox_server_idempotency", ["targetBuddyServerId", "idempotencyKey"], { unique: true })
@Index("idx_chat_outbox_pending", ["status", "nextRetryAt"])
export class ChatFederatedOutbox {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "target_buddy_server_id", type: "uuid" })
	targetBuddyServerId!: string;

	@Column({ name: "conversation_id", type: "uuid", nullable: true })
	conversationId!: string | null;

	@Column({ name: "message_id", type: "uuid", nullable: true })
	messageId!: string | null;

	@Column({ name: "event_type", type: "varchar", length: 48 })
	eventType!: string;

	@Column({ type: "jsonb" })
	payload!: Record<string, unknown>;

	@Column({ name: "idempotency_key", type: "varchar", length: 128 })
	idempotencyKey!: string;

	@Column({ type: "integer", default: 0 })
	attempts!: number;

	@Column({ name: "next_retry_at", type: "timestamptz" })
	nextRetryAt!: Date;

	@Column({ type: "varchar", length: 16, default: "pending" })
	status!: ChatOutboxStatus;

	@Column({ name: "last_error", type: "text", nullable: true })
	lastError!: string | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
