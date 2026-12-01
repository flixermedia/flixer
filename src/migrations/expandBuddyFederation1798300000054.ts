import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Expands `buddy_permissions` with per-capability federation policies
 * (users, messaging, watch parties, calls, federated payments, metadata sync,
 * and admin-initiated media discovery/transfer).
 */
export class ExpandBuddyFederation1798300000054 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "buddy_permissions"
			ADD COLUMN IF NOT EXISTS "allow_user_federation" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "allow_messaging" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "allow_watch_parties" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "allow_calls" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "allow_federated_payments" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "allow_metadata_sync" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "metadata_sync_policy" jsonb NOT NULL DEFAULT '{"allowImages":true,"allowTrickplay":true,"allowThemes":true,"allowDescriptions":true,"allowSegments":true,"requireAttribution":false}',
			ADD COLUMN IF NOT EXISTS "allow_media_discovery" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "allow_media_transfer" boolean NOT NULL DEFAULT false,
			ADD COLUMN IF NOT EXISTS "media_transfer_approval" character varying(24) NOT NULL DEFAULT 'approval_required',
			ADD COLUMN IF NOT EXISTS "transfer_library_ids" jsonb NOT NULL DEFAULT '[]'
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "buddy_permissions"
			DROP COLUMN IF EXISTS "transfer_library_ids",
			DROP COLUMN IF EXISTS "media_transfer_approval",
			DROP COLUMN IF EXISTS "allow_media_transfer",
			DROP COLUMN IF EXISTS "allow_media_discovery",
			DROP COLUMN IF EXISTS "metadata_sync_policy",
			DROP COLUMN IF EXISTS "allow_metadata_sync",
			DROP COLUMN IF EXISTS "allow_federated_payments",
			DROP COLUMN IF EXISTS "allow_calls",
			DROP COLUMN IF EXISTS "allow_watch_parties",
			DROP COLUMN IF EXISTS "allow_messaging",
			DROP COLUMN IF EXISTS "allow_user_federation"
		`);
	}
}
