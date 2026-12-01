import type { MigrationInterface, QueryRunner } from "typeorm";

/** Adds `metadata_provenance` JSONB column on `media_items` for federated metadata sync. */
export class AddMetadataProvenance1798300000058 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "media_items" ADD COLUMN IF NOT EXISTS "metadata_provenance" jsonb NOT NULL DEFAULT '{}'`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`ALTER TABLE "media_items" DROP COLUMN IF EXISTS "metadata_provenance"`);
	}
}
