import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds Federated Content Payments tables:
 * - federated_checkout_sessions (hosted by content owner Server B)
 * - federated_entitlements (authoritative host grants + verified buyer mirrors)
 */
export class CreateFederatedPayments1798300000057 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "federated_checkout_sessions" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"buddy_server_id" uuid NOT NULL,
				"remote_user_id" uuid NOT NULL,
				"remote_username" character varying(64) NOT NULL,
				"media_item_id" uuid NOT NULL,
				"product_id" uuid NOT NULL,
				"kind" character varying(16) NOT NULL,
				"currency" character varying(8) NOT NULL,
				"amount_minor" integer NOT NULL,
				"rental_hours" integer,
				"return_url" text NOT NULL,
				"handoff_token_hash" character(64) NOT NULL,
				"status" character varying(24) NOT NULL DEFAULT 'pending',
				"provider" character varying(16),
				"provider_ref" character varying(128),
				"expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
				"paid_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_federated_checkout_sessions" PRIMARY KEY ("id"),
				CONSTRAINT "fk_federated_checkout_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_federated_checkout_buddy_user" ON "federated_checkout_sessions" ("buddy_server_id", "remote_user_id")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "federated_entitlements" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"owner_role" character varying(16) NOT NULL,
				"local_user_id" uuid,
				"buddy_server_id" uuid NOT NULL,
				"remote_user_id" uuid,
				"media_item_id" uuid NOT NULL,
				"remote_item_id" uuid NOT NULL,
				"checkout_session_id" uuid NOT NULL,
				"kind" character varying(16) NOT NULL,
				"expires_at" TIMESTAMP WITH TIME ZONE,
				"revoked_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_federated_entitlements" PRIMARY KEY ("id"),
				CONSTRAINT "fk_federated_entitlements_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_federated_entitlements_role_session" ON "federated_entitlements" ("owner_role", "checkout_session_id")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_federated_entitlements_lookup" ON "federated_entitlements" ("owner_role", "buddy_server_id", "remote_user_id", "media_item_id")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "federated_entitlements"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "federated_checkout_sessions"`);
	}
}
