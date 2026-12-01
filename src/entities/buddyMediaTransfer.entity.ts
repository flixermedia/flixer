import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

export type BuddyTransferStatus = "pending_approval" | "approved" | "rejected" | "downloading" | "completed" | "failed" | "canceled";

/** Tracks admin-initiated federated media share requests and chunked transfers. */
@Entity("buddy_media_transfers")
@Index("idx_buddy_transfers_buddy_status", ["buddyServerId", "status"])
export class BuddyMediaTransfer {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ type: "varchar", length: 16 })
	direction!: "outbound" | "inbound";

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_transfer_id", type: "uuid", nullable: true })
	remoteTransferId!: string | null;

	@Column({ name: "remote_item_id", type: "uuid" })
	remoteItemId!: string;

	@Column({ name: "local_item_id", type: "uuid", nullable: true })
	localItemId!: string | null;

	@Column({ name: "target_library_id", type: "uuid", nullable: true })
	targetLibraryId!: string | null;

	@Column({ type: "varchar", length: 255 })
	title!: string;

	@Column({ name: "item_type", type: "varchar", length: 32 })
	itemType!: string;

	@Column({ type: "varchar", length: 24, default: "pending_approval" })
	status!: BuddyTransferStatus;

	@Column({ name: "bytes_transferred", type: "bigint", default: "0" })
	bytesTransferred!: string;

	@Column({ name: "total_bytes", type: "bigint", nullable: true })
	totalBytes!: string | null;

	@Column({ name: "content_hash", type: "varchar", length: 128, nullable: true })
	contentHash!: string | null;

	@Column({ name: "requested_by_user_id", type: "uuid", nullable: true })
	requestedByUserId!: string | null;

	@Column({ name: "approved_by_user_id", type: "uuid", nullable: true })
	approvedByUserId!: string | null;

	@Column({ type: "text", nullable: true })
	error!: string | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
