import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddMediaItemHomeIndexes1798800000002 implements MigrationInterface {
	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_media_items_type_created" ON "media_items" ("type", "created_at" DESC) WHERE "is_placeholder" = false`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_media_items_library_type_created" ON "media_items" ("library_id", "type", "created_at" DESC) WHERE "is_placeholder" = false`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_media_items_library_type_created"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "IDX_media_items_type_created"`);
	}
}
