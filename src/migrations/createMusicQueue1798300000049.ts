import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateMusicQueue1798300000049 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE "music_queue_items" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"user_id" uuid NOT NULL,
				"item_id" uuid NOT NULL,
				"position" integer NOT NULL,
				"source_context" character varying(128),
				"added_at" timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT "music_queue_items_pkey" PRIMARY KEY ("id"),
				CONSTRAINT "music_queue_items_position_check" CHECK ("position" >= 0),
				CONSTRAINT "music_queue_items_user_id_position_key" UNIQUE ("user_id", "position"),
				CONSTRAINT "music_queue_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE,
				CONSTRAINT "music_queue_items_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "media_items"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX "idx_music_queue_items_user_position" ON "music_queue_items" ("user_id", "position")`);

		await queryRunner.query(`
			CREATE TABLE "music_queue_state" (
				"user_id" uuid NOT NULL,
				"current_index" integer NOT NULL DEFAULT -1,
				"position_seconds" double precision NOT NULL DEFAULT 0,
				"shuffle" boolean NOT NULL DEFAULT false,
				"repeat_mode" character varying(8) NOT NULL DEFAULT 'off',
				"updated_at" timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT "music_queue_state_pkey" PRIMARY KEY ("user_id"),
				CONSTRAINT "music_queue_state_repeat_check" CHECK ("repeat_mode" IN ('off', 'all', 'one')),
				CONSTRAINT "music_queue_state_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
			)
		`);

		for (const table of ["music_queue_items", "music_queue_state"] as const) {
			await queryRunner.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
			await queryRunner.query(`DROP POLICY IF EXISTS "rls_user_isolation" ON "${table}"`);
			await queryRunner.query(`
				CREATE POLICY "rls_user_isolation" ON "${table}"
				FOR ALL TO flixer_app
				USING ("user_id" = app_current_user_id())
				WITH CHECK ("user_id" = app_current_user_id())
			`);
		}
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		for (const table of ["music_queue_state", "music_queue_items"] as const) {
			await queryRunner.query(`DROP POLICY IF EXISTS "rls_user_isolation" ON "${table}"`);
			await queryRunner.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
		}
		await queryRunner.query(`DROP TABLE IF EXISTS "music_queue_state"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "idx_music_queue_items_user_position"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "music_queue_items"`);
	}
}
