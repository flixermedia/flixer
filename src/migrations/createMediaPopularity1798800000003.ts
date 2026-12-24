import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateMediaPopularity1798800000003 implements MigrationInterface {
	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "media_popularity" (
				"item_id" uuid NOT NULL,
				"global_score" real NOT NULL DEFAULT 0,
				"watcher_user_ids" uuid[] NOT NULL DEFAULT '{}'::uuid[],
				"updated_at" timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT "PK_media_popularity_item_id" PRIMARY KEY ("item_id"),
				CONSTRAINT "FK_media_popularity_item" FOREIGN KEY ("item_id") REFERENCES "media_items"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_media_popularity_global_score" ON "media_popularity" ("global_score" DESC)`);
		await queryRunner.query(`ALTER TABLE "media_popularity" ENABLE ROW LEVEL SECURITY`);
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_public_read" ON "media_popularity"`);
		await queryRunner.query(`CREATE POLICY "rls_public_read" ON "media_popularity" FOR SELECT TO flixer_app USING (true)`);
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_admin_write" ON "media_popularity"`);
		await queryRunner.query(`CREATE POLICY "rls_admin_write" ON "media_popularity" FOR ALL TO flixer_app USING (app_current_user_role() = 'admin') WITH CHECK (app_current_user_role() = 'admin')`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_admin_write" ON "media_popularity"`);
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_public_read" ON "media_popularity"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_media_popularity_global_score"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "media_popularity"`);
	}
}
