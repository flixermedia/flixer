import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddApiKeyScopes1798400000000 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "api_keys"
			ADD COLUMN IF NOT EXISTS "scopes" jsonb NOT NULL DEFAULT '["*"]'::jsonb,
			ADD COLUMN IF NOT EXISTS "expires_at" timestamptz
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "api_keys"
			DROP COLUMN IF EXISTS "expires_at",
			DROP COLUMN IF EXISTS "scopes"
		`);
	}
}
