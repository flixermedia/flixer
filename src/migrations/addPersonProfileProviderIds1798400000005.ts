import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddPersonProfileProviderIds1798400000005 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "person_profiles" ADD COLUMN IF NOT EXISTS "provider_ids" jsonb`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "person_profiles" DROP COLUMN IF EXISTS "provider_ids"`);
	}
}
