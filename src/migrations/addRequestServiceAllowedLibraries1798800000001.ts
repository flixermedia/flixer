import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddRequestServiceAllowedLibraries1798800000001 implements MigrationInterface {
	name = "AddRequestServiceAllowedLibraries1798800000001";

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "request_services" ADD COLUMN IF NOT EXISTS "allowed_library_ids" jsonb`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "request_services" DROP COLUMN IF EXISTS "allowed_library_ids"`);
	}
}
