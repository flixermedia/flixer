import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

export type FederatedCheckoutStatus = "pending" | "requires_action" | "paid" | "failed" | "refunded" | "expired";

/**
 * Hosted on the content-owning Buddy server (Server B) so checkout,
 * card tokenization, and merchant settlement remain on the owner's domain.
 */
@Entity("federated_checkout_sessions")
@Index("idx_federated_checkout_buddy_user", ["buddyServerId", "remoteUserId"])
export class FederatedCheckoutSession {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_user_id", type: "uuid" })
	remoteUserId!: string;

	@Column({ name: "remote_username", type: "varchar", length: 64 })
	remoteUsername!: string;

	@Column({ name: "media_item_id", type: "uuid" })
	mediaItemId!: string;

	@Column({ name: "product_id", type: "uuid" })
	productId!: string;

	@Column({ type: "varchar", length: 16 })
	kind!: "buy" | "rent";

	@Column({ type: "varchar", length: 8 })
	currency!: string;

	@Column({ name: "amount_minor", type: "integer" })
	amountMinor!: number;

	@Column({ name: "rental_hours", type: "integer", nullable: true })
	rentalHours!: number | null;

	@Column({ name: "return_url", type: "text" })
	returnUrl!: string;

	@Column({ name: "handoff_token_hash", type: "character", length: 64 })
	handoffTokenHash!: string;

	@Column({ type: "varchar", length: 24, default: "pending" })
	status!: FederatedCheckoutStatus;

	@Column({ type: "varchar", length: 16, nullable: true })
	provider!: "stripe" | "square" | null;

	@Column({ name: "provider_ref", type: "varchar", length: 128, nullable: true })
	providerRef!: string | null;

	@Column({ name: "expires_at", type: "timestamptz" })
	expiresAt!: Date;

	@Column({ name: "paid_at", type: "timestamptz", nullable: true })
	paidAt!: Date | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
