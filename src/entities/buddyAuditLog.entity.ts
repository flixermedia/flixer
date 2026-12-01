import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from "typeorm";

export const BUDDY_AUDIT_EVENT_TYPES = [
	"invitation.created",
	"invitation.revoked",
	"pairing.requested",
	"pairing.accepted",
	"pairing.rejected",
	"buddy.disconnected",
	"buddy.revoked",
	"buddy.removed",
	"permissions.updated",
	"auth.failed",
	"sync.error",
	"playback.started",
	"playback.ended",
	"playback.revoked",
] as const;
export type BuddyAuditEventType = (typeof BUDDY_AUDIT_EVENT_TYPES)[number];

/** Auditable federation events for pairing, trust, permissions, auth failures, and playback. */
@Entity("buddy_audit_logs")
@Index("IDX_buddy_audit_logs_created_at", ["createdAt"])
@Index("IDX_buddy_audit_logs_buddy_server", ["buddyServerId", "createdAt"])
export class BuddyAuditLog {

	@PrimaryColumn("uuid")
	id!: string;

	@Column({ name: "buddy_server_id", type: "uuid", nullable: true })
	buddyServerId!: string | null;

	@Column({ name: "remote_server_id", type: "uuid", nullable: true })
	remoteServerId!: string | null;

	@Column({ name: "actor_user_id", type: "uuid", nullable: true })
	actorUserId!: string | null;

	@Column({ name: "event_type", type: "varchar", length: 64 })
	eventType!: BuddyAuditEventType;

	@Column({ type: "jsonb", default: () => "'{}'" })
	details!: Record<string, unknown>;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;
}
