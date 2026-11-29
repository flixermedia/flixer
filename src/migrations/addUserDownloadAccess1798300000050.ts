import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddUserDownloadAccess1798300000050 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "download_access" character varying(8) NOT NULL DEFAULT 'inherit'`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "download_access"`);
	}
}
