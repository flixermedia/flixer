import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

export type FederatedFriendshipDirection = "incoming" | "outgoing";
export type FederatedFriendshipStatus = "pending" | "accepted";

/** Cross-server friendship between a local user and a user on a connected Buddy server. */
@Entity("federated_friendships")
@Index("uq_federated_friendships_pair", ["localUserId", "buddyServerId", "remoteUserId"], { unique: true })
@Index("idx_federated_friendships_remote", ["buddyServerId", "remoteUserId"])
export class FederatedFriendship {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ name: "local_user_id", type: "uuid" })
	localUserId!: string;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_user_id", type: "uuid" })
	remoteUserId!: string;

	@Column({ type: "varchar", length: 16 })
	direction!: FederatedFriendshipDirection;

	@Column({ type: "varchar", length: 16, default: "pending" })
	status!: FederatedFriendshipStatus;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@Column({ name: "accepted_at", type: "timestamptz", nullable: true })
	acceptedAt!: Date | null;
}
