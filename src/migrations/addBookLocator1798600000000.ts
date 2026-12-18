import { MigrationInterface, QueryRunner } from "typeorm";

export class AddBookLocator1798600000000 implements MigrationInterface {
	name = "AddBookLocator1798600000000";

	public async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "watch_progress" ADD COLUMN IF NOT EXISTS "locator" text`);
	}

	public async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "watch_progress" DROP COLUMN IF EXISTS "locator"`);
	}
}
