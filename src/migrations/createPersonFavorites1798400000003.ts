import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreatePersonFavorites1798400000003 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "person_favorites" (
				"user_id" uuid NOT NULL,
				"person_id" uuid NOT NULL,
				"created_at" timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT "pk_person_favorites" PRIMARY KEY ("user_id", "person_id"),
				CONSTRAINT "fk_person_favorites_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_person_favorites_user_created" ON "person_favorites" ("user_id", "created_at")`);
		await queryRunner.query(`ALTER TABLE "person_favorites" ENABLE ROW LEVEL SECURITY`);
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_user_isolation" ON "person_favorites"`);
		await queryRunner.query(`
			DO $$
			BEGIN
				IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flixer_app') AND EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'app_current_user_id') THEN
					CREATE POLICY "rls_user_isolation" ON "person_favorites"
					FOR ALL TO flixer_app
					USING ("user_id" = app_current_user_id())
					WITH CHECK ("user_id" = app_current_user_id());
				END IF;
			END $$;
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_user_isolation" ON "person_favorites"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "person_favorites"`);
	}
}
