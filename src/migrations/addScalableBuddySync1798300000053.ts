import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds scalable Buddy sync structures:
 * - buddy_catalogue_tombstones table for O(delta) deletion sync
 * - per_library_cursors jsonb on buddy_sync_states
 * - keyset pagination index on media_items(library_id, updated_at, id)
 * - browse, parent, and GIN provider_ids indexes on remote_media_items
 */
export class AddScalableBuddySync1798300000053 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_catalogue_tombstones" (
				"id" uuid NOT NULL,
				"library_id" uuid NOT NULL,
				"media_item_id" uuid NOT NULL,
				"deleted_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_catalogue_tombstones" PRIMARY KEY ("id")
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_tombstones_lib_deleted" ON "buddy_catalogue_tombstones" ("library_id", "deleted_at", "media_item_id")`);

		await queryRunner.query(`ALTER TABLE "buddy_sync_states" ADD COLUMN IF NOT EXISTS "per_library_cursors" jsonb NOT NULL DEFAULT '{}'`);

		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_media_items_buddy_keyset" ON "media_items" ("library_id", "updated_at", "id") WHERE "is_placeholder" = false`);

		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_remote_media_items_browse" ON "remote_media_items" ("buddy_server_id", "available", "type", "remote_updated_at" DESC)`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_remote_media_items_parent" ON "remote_media_items" ("buddy_server_id", "remote_parent_id")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_remote_media_items_provider_ids" ON "remote_media_items" USING GIN ("provider_ids")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_remote_media_items_provider_ids"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_remote_media_items_parent"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_remote_media_items_browse"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_media_items_buddy_keyset"`);
		await queryRunner.query(`ALTER TABLE "buddy_sync_states" DROP COLUMN IF EXISTS "per_library_cursors"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_catalogue_tombstones"`);
	}
}
