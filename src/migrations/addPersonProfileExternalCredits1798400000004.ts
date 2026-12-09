import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddPersonProfileExternalCredits1798400000004 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "person_profiles" ADD COLUMN IF NOT EXISTS "external_credits" jsonb`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "person_profiles" DROP COLUMN IF EXISTS "external_credits"`);
	}
}
