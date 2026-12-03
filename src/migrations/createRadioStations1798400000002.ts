import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateRadioStations1798400000002 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE "radio_stations" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"name" character varying(120) NOT NULL,
				"description" character varying(280) NOT NULL DEFAULT 'Your AI-Curated Music Station',
				"enabled" boolean NOT NULL DEFAULT false,
				"pause_when_idle" boolean NOT NULL DEFAULT true,
				"idle_grace_seconds" integer NOT NULL DEFAULT 10,
				"genres" jsonb NOT NULL DEFAULT '[]',
				"artists" jsonb NOT NULL DEFAULT '[]',
				"library_ids" jsonb NOT NULL DEFAULT '[]',
				"folder_prefixes" jsonb NOT NULL DEFAULT '[]',
				"poster_path" character varying(512),
				"dj_enabled" boolean NOT NULL DEFAULT true,
				"dj_frequency_tracks" integer NOT NULL DEFAULT 2,
				"dj_persona" character varying(32) NOT NULL DEFAULT 'energetic',
				"dj_custom_prompt" text NOT NULL DEFAULT '',
				"avoid_repeat_artist" boolean NOT NULL DEFAULT true,
				"genre_rotation_minutes" integer NOT NULL DEFAULT 5,
				"crossfade_seconds" integer NOT NULL DEFAULT 4,
				"audio_bitrate_kbps" integer NOT NULL DEFAULT 192,
				"created_at" timestamptz NOT NULL DEFAULT now(),
				"updated_at" timestamptz NOT NULL DEFAULT now(),
				CONSTRAINT "radio_stations_pkey" PRIMARY KEY ("id")
			)
		`);

		// Seed default Flixer Radio station (disabled by default)
		await queryRunner.query(`
			INSERT INTO "radio_stations" ("name", "description", "enabled", "pause_when_idle")
			VALUES ('Flixer Radio', 'Your AI-Curated Music Station', false, true)
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "radio_stations"`);
	}
}
