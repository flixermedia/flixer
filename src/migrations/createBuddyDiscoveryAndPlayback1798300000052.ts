import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Creates Phase 2 & 3 Buddy tables:
 * remote_media_libraries, remote_media_items, buddy_sync_states, and buddy_playback_sessions.
 */
export class CreateBuddyDiscoveryAndPlayback1798300000052 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "remote_media_libraries" (
				"id" uuid NOT NULL,
				"buddy_server_id" uuid NOT NULL,
				"remote_library_id" uuid NOT NULL,
				"name" varchar(120) NOT NULL,
				"type" varchar(32) NOT NULL,
				"available" boolean NOT NULL DEFAULT true,
				"last_synced_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_remote_media_libraries" PRIMARY KEY ("id"),
				CONSTRAINT "uq_remote_media_libraries_buddy_lib" UNIQUE ("buddy_server_id", "remote_library_id"),
				CONSTRAINT "fk_remote_media_libraries_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "remote_media_items" (
				"id" uuid NOT NULL,
				"buddy_server_id" uuid NOT NULL,
				"remote_library_id" uuid NOT NULL,
				"remote_item_id" uuid NOT NULL,
				"remote_parent_id" uuid,
				"type" varchar(16) NOT NULL,
				"title" text NOT NULL,
				"sort_title" text,
				"year" integer,
				"season_number" integer,
				"episode_number" integer,
				"provider_ids" jsonb NOT NULL DEFAULT '{}',
				"metadata" jsonb NOT NULL DEFAULT '{}',
				"images" jsonb NOT NULL DEFAULT '[]',
				"technical" jsonb,
				"available" boolean NOT NULL DEFAULT true,
				"remote_updated_at" TIMESTAMP WITH TIME ZONE NOT NULL,
				"deleted_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_remote_media_items" PRIMARY KEY ("id"),
				CONSTRAINT "uq_remote_media_items_buddy_item" UNIQUE ("buddy_server_id", "remote_item_id"),
				CONSTRAINT "fk_remote_media_items_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_remote_media_items_buddy_lib" ON "remote_media_items" ("buddy_server_id", "remote_library_id")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_sync_states" (
				"buddy_server_id" uuid NOT NULL,
				"state" varchar(16) NOT NULL DEFAULT 'idle',
				"sync_cursor" text,
				"lease_owner" varchar(128),
				"lease_expires_at" TIMESTAMP WITH TIME ZONE,
				"last_synced_at" TIMESTAMP WITH TIME ZONE,
				"last_error" text,
				"items_synced" integer NOT NULL DEFAULT 0,
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_sync_states" PRIMARY KEY ("buddy_server_id"),
				CONSTRAINT "fk_buddy_sync_states_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_playback_sessions" (
				"id" uuid NOT NULL,
				"buddy_server_id" uuid NOT NULL,
				"remote_user_ref" varchar(128) NOT NULL,
				"media_item_id" uuid NOT NULL,
				"expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
				"revoked_at" TIMESTAMP WITH TIME ZONE,
				"last_heartbeat_at" TIMESTAMP WITH TIME ZONE NOT NULL,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_playback_sessions" PRIMARY KEY ("id"),
				CONSTRAINT "fk_buddy_playback_sessions_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_playback_sessions_buddy_active" ON "buddy_playback_sessions" ("buddy_server_id", "revoked_at", "expires_at")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_playback_sessions"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_sync_states"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "remote_media_items"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "remote_media_libraries"`);
	}
}
