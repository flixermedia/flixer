import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/**
 * Tracks federated content ownership.
 * - `ownerRole = "host"` is authoritative on the content-owning server and enforced at playback.
 * - `ownerRole = "buyer"` is the verified mirror on the buyer's home server.
 */
@Entity("federated_entitlements")
@Index("uq_federated_entitlements_role_session", ["ownerRole", "checkoutSessionId"], { unique: true })
@Index("idx_federated_entitlements_lookup", ["ownerRole", "buddyServerId", "remoteUserId", "mediaItemId"])
export class FederatedEntitlement {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "owner_role", type: "varchar", length: 16 })
	ownerRole!: "host" | "buyer";

	@Column({ name: "local_user_id", type: "uuid", nullable: true })
	localUserId!: string | null;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_user_id", type: "uuid", nullable: true })
	remoteUserId!: string | null;

	@Column({ name: "media_item_id", type: "uuid" })
	mediaItemId!: string;

	@Column({ name: "remote_item_id", type: "uuid" })
	remoteItemId!: string;

	@Column({ name: "checkout_session_id", type: "uuid" })
	checkoutSessionId!: string;

	@Column({ type: "varchar", length: 16 })
	kind!: "buy" | "rent";

	@Column({ name: "expires_at", type: "timestamptz", nullable: true })
	expiresAt!: Date | null;

	@Column({ name: "revoked_at", type: "timestamptz", nullable: true })
	revokedAt!: Date | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;
}
