import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateRadioPhraseCache1798400000001 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE "radio_phrase_cache" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"cache_key" character varying(64) NOT NULL,
				"phrase_type" character varying(32) NOT NULL,
				"text" text NOT NULL,
				"voice_id" character varying(128) NOT NULL,
				"model_id" character varying(128) NOT NULL,
				"track_id" uuid,
				"file_path" character varying(512) NOT NULL,
				"duration_ms" integer NOT NULL DEFAULT 0,
				"character_count" integer NOT NULL DEFAULT 0,
				"use_count" integer NOT NULL DEFAULT 1,
				"last_used_at" timestamptz NOT NULL DEFAULT now(),
				"created_at" timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT "radio_phrase_cache_pkey" PRIMARY KEY ("id"),
				CONSTRAINT "radio_phrase_cache_key_unique" UNIQUE ("cache_key")
			)
		`);
		await queryRunner.query(`CREATE INDEX "idx_radio_phrase_cache_type" ON "radio_phrase_cache" ("phrase_type", "voice_id", "model_id")`);
		await queryRunner.query(`CREATE INDEX "idx_radio_phrase_cache_track" ON "radio_phrase_cache" ("track_id", "phrase_type")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "radio_phrase_cache"`);
	}
}
