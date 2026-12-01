import { Column, Entity, Index, PrimaryColumn } from "typeorm";

/** PostgreSQL fallback for distributed anti-replay nonce tracking across API replicas. */
@Entity("buddy_nonces")
@Index("IDX_buddy_nonces_expires_at", ["expiresAt"])
export class BuddyNonce {

	@PrimaryColumn({ name: "server_id", type: "uuid" })
	serverId!: string;

	@PrimaryColumn({ type: "varchar", length: 128 })
	nonce!: string;

	@Column({ name: "expires_at", type: "timestamptz" })
	expiresAt!: Date;
}
