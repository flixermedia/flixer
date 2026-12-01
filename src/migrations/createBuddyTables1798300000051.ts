import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Creates the decentralised Buddy Server federation tables:
 * buddy_identity, buddy_invitations, buddy_servers, buddy_permissions, buddy_audit_logs, and buddy_nonces.
 */
export class CreateBuddyTables1798300000051 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_identity" (
				"id" integer NOT NULL DEFAULT 1,
				"server_id" uuid NOT NULL,
				"public_key" text NOT NULL,
				"encrypted_private_key" text NOT NULL,
				"advertised_endpoint" text,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_identity" PRIMARY KEY ("id"),
				CONSTRAINT "uq_buddy_identity_server_id" UNIQUE ("server_id"),
				CONSTRAINT "chk_buddy_identity_singleton" CHECK ("id" = 1)
			)
		`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_invitations" (
				"id" uuid NOT NULL,
				"token_hash" char(64) NOT NULL,
				"label" varchar(120),
				"created_by_user_id" uuid,
				"expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
				"max_uses" integer NOT NULL DEFAULT 1,
				"uses_count" integer NOT NULL DEFAULT 0,
				"revoked_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_invitations" PRIMARY KEY ("id"),
				CONSTRAINT "uq_buddy_invitations_token_hash" UNIQUE ("token_hash")
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_invitations_expires_at" ON "buddy_invitations" ("expires_at")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_servers" (
				"id" uuid NOT NULL,
				"remote_server_id" uuid NOT NULL,
				"name" varchar(200) NOT NULL,
				"advertised_endpoint" text NOT NULL,
				"public_key" text NOT NULL,
				"key_fingerprint" varchar(128) NOT NULL,
				"version" varchar(64),
				"capabilities" jsonb NOT NULL DEFAULT '[]',
				"status" varchar(32) NOT NULL DEFAULT 'pending_approval',
				"last_seen_at" TIMESTAMP WITH TIME ZONE,
				"last_error" text,
				"consecutive_failures" integer NOT NULL DEFAULT 0,
				"next_retry_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_servers" PRIMARY KEY ("id"),
				CONSTRAINT "uq_buddy_servers_remote_server_id" UNIQUE ("remote_server_id")
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_servers_status" ON "buddy_servers" ("status")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_permissions" (
				"buddy_server_id" uuid NOT NULL,
				"sharing_enabled" boolean NOT NULL DEFAULT false,
				"allow_catalogue_visibility" boolean NOT NULL DEFAULT false,
				"allow_remote_playback" boolean NOT NULL DEFAULT false,
				"allow_transcoding" boolean NOT NULL DEFAULT false,
				"max_concurrent_streams" integer,
				"shared_library_ids" jsonb NOT NULL DEFAULT '[]',
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_permissions" PRIMARY KEY ("buddy_server_id"),
				CONSTRAINT "fk_buddy_permissions_server" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_audit_logs" (
				"id" uuid NOT NULL,
				"buddy_server_id" uuid,
				"remote_server_id" uuid,
				"actor_user_id" uuid,
				"event_type" varchar(64) NOT NULL,
				"details" jsonb NOT NULL DEFAULT '{}',
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_buddy_audit_logs" PRIMARY KEY ("id")
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_audit_logs_created_at" ON "buddy_audit_logs" ("created_at")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_audit_logs_buddy_server" ON "buddy_audit_logs" ("buddy_server_id", "created_at")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "buddy_nonces" (
				"server_id" uuid NOT NULL,
				"nonce" varchar(128) NOT NULL,
				"expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
				CONSTRAINT "pk_buddy_nonces" PRIMARY KEY ("server_id", "nonce")
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_buddy_nonces_expires_at" ON "buddy_nonces" ("expires_at")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_nonces"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_audit_logs"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_permissions"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_servers"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_invitations"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "buddy_identity"`);
	}
}
