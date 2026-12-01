import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds Federated Messaging & Outbox structures:
 * - chat_remote_members
 * - chat_federated_outbox (durable retries + idempotency)
 * - federation origin/dedup columns on chat_conversations and chat_messages
 */
export class CreateFederatedChatAndCalls1798300000056 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "chat_conversations"
			ADD COLUMN IF NOT EXISTS "federation_origin_server_id" uuid,
			ADD COLUMN IF NOT EXISTS "federation_conversation_id" uuid
		`);
		await queryRunner.query(`
			CREATE UNIQUE INDEX IF NOT EXISTS "uq_chat_conversations_federation"
			ON "chat_conversations" ("federation_origin_server_id", "federation_conversation_id")
			WHERE "federation_conversation_id" IS NOT NULL
		`);

		await queryRunner.query(`
			ALTER TABLE "chat_messages"
			ADD COLUMN IF NOT EXISTS "origin_buddy_server_id" uuid,
			ADD COLUMN IF NOT EXISTS "origin_user_id" uuid,
			ADD COLUMN IF NOT EXISTS "origin_message_id" uuid,
			ADD COLUMN IF NOT EXISTS "delivery_status" character varying(16) NOT NULL DEFAULT 'local'
		`);
		await queryRunner.query(`
			CREATE UNIQUE INDEX IF NOT EXISTS "uq_chat_messages_origin"
			ON "chat_messages" ("conversation_id", "origin_message_id")
			WHERE "origin_message_id" IS NOT NULL
		`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "chat_remote_members" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"conversation_id" uuid NOT NULL,
				"buddy_server_id" uuid NOT NULL,
				"remote_user_id" uuid NOT NULL,
				"username" character varying(64) NOT NULL,
				"display_name" character varying(64),
				"avatar_url" text,
				"role" character varying(16) NOT NULL DEFAULT 'member',
				"joined_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"last_read_at" TIMESTAMP WITH TIME ZONE,
				CONSTRAINT "pk_chat_remote_members" PRIMARY KEY ("id"),
				CONSTRAINT "fk_chat_remote_members_conv" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE,
				CONSTRAINT "fk_chat_remote_members_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_chat_remote_members_conv_user" ON "chat_remote_members" ("conversation_id", "buddy_server_id", "remote_user_id")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_chat_remote_members_conv" ON "chat_remote_members" ("conversation_id")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "chat_federated_outbox" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"target_buddy_server_id" uuid NOT NULL,
				"conversation_id" uuid,
				"message_id" uuid,
				"event_type" character varying(48) NOT NULL,
				"payload" jsonb NOT NULL,
				"idempotency_key" character varying(128) NOT NULL,
				"attempts" integer NOT NULL DEFAULT 0,
				"next_retry_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"status" character varying(16) NOT NULL DEFAULT 'pending',
				"last_error" text,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_chat_federated_outbox" PRIMARY KEY ("id"),
				CONSTRAINT "fk_chat_outbox_buddy" FOREIGN KEY ("target_buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_chat_outbox_server_idempotency" ON "chat_federated_outbox" ("target_buddy_server_id", "idempotency_key")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_chat_outbox_pending" ON "chat_federated_outbox" ("status", "next_retry_at")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "chat_federated_outbox"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "chat_remote_members"`);
		await queryRunner.query(`DROP INDEX IF EXISTS "uq_chat_messages_origin"`);
		await queryRunner.query(`
			ALTER TABLE "chat_messages"
			DROP COLUMN IF EXISTS "delivery_status",
			DROP COLUMN IF EXISTS "origin_message_id",
			DROP COLUMN IF EXISTS "origin_user_id",
			DROP COLUMN IF EXISTS "origin_buddy_server_id"
		`);
		await queryRunner.query(`DROP INDEX IF EXISTS "uq_chat_conversations_federation"`);
		await queryRunner.query(`
			ALTER TABLE "chat_conversations"
			DROP COLUMN IF EXISTS "federation_conversation_id",
			DROP COLUMN IF EXISTS "federation_origin_server_id"
		`);
	}
}
