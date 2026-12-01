import type { MigrationInterface, QueryRunner } from "typeorm";

/** Creates `buddy_media_transfers` for admin-initiated federated media sharing & import. */
export class CreateBuddyMediaTransfers1798300000059 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_media_transfers" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"direction" character varying(16) NOT NULL,
				"buddy_server_id" uuid NOT NULL,
				"remote_transfer_id" uuid,
				"remote_item_id" uuid NOT NULL,
				"local_item_id" uuid,
				"target_library_id" uuid,
				"title" character varying(255) NOT NULL,
				"item_type" character varying(32) NOT NULL,
				"status" character varying(24) NOT NULL DEFAULT 'pending_approval',
				"bytes_transferred" bigint NOT NULL DEFAULT 0,
				"total_bytes" bigint,
				"content_hash" character varying(128),
				"requested_by_user_id" uuid,
				"approved_by_user_id" uuid,
				"error" text,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_media_transfers" PRIMARY KEY ("id"),
				CONSTRAINT "fk_buddy_transfers_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_buddy_transfers_buddy_status" ON "buddy_media_transfers" ("buddy_server_id", "status")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_media_transfers"`);
	}
}
