import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from "typeorm";

/**
 * Persistent logical identity for this Flixer server installation.
 * Shared across all horizontally scaled API replicas in PostgreSQL.
 */
@Entity("buddy_identity")
export class BuddyIdentity {

	@PrimaryColumn({ type: "integer", default: 1 })
	id!: number;

	@Column({ name: "server_id", type: "uuid", unique: true })
	serverId!: string;

	@Column({ name: "public_key", type: "text" })
	publicKey!: string;

	@Column({ name: "encrypted_private_key", type: "text" })
	encryptedPrivateKey!: string;

	@Column({ name: "advertised_endpoint", type: "text", nullable: true })
	advertisedEndpoint!: string | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
