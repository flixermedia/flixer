import { MigrationInterface, QueryRunner } from "typeorm";

export class AddRadioStationMode1798500000001 implements MigrationInterface {
	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "radio_stations"
			ADD COLUMN IF NOT EXISTS "mode" character varying(16) NOT NULL DEFAULT 'auto'
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "radio_stations"
			DROP COLUMN IF EXISTS "mode"
		`);
	}
}
