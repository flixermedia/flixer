import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds User Federation & Blocking tables:
 * - remote_users (cached profiles/presence for users on connected Buddy servers)
 * - federated_friendships (cross-server friend requests and friendships)
 * - user_blocks (local, remote-user, and remote-server blocks)
 * - user_preferences federation privacy flags
 */
export class CreateUserFederationTables1798300000055 implements MigrationInterface {

	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			ALTER TABLE "user_preferences"
			ADD COLUMN IF NOT EXISTS "allow_federation_discovery" boolean NOT NULL DEFAULT true,
			ADD COLUMN IF NOT EXISTS "share_presence_with_buddies" boolean NOT NULL DEFAULT true
		`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "remote_users" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"buddy_server_id" uuid NOT NULL,
				"remote_user_id" uuid NOT NULL,
				"username" character varying(64) NOT NULL,
				"display_name" character varying(64),
				"avatar_url" text,
				"profile_visibility" character varying(16) NOT NULL DEFAULT 'public',
				"presence_status" character varying(16),
				"last_synced_at" TIMESTAMP WITH TIME ZONE,
				"stale_at" TIMESTAMP WITH TIME ZONE,
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_remote_users" PRIMARY KEY ("id"),
				CONSTRAINT "fk_remote_users_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_remote_users_server_user" ON "remote_users" ("buddy_server_id", "remote_user_id")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_remote_users_server_username" ON "remote_users" ("buddy_server_id", "username")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "federated_friendships" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"local_user_id" uuid NOT NULL,
				"buddy_server_id" uuid NOT NULL,
				"remote_user_id" uuid NOT NULL,
				"direction" character varying(16) NOT NULL,
				"status" character varying(16) NOT NULL DEFAULT 'pending',
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				"accepted_at" TIMESTAMP WITH TIME ZONE,
				CONSTRAINT "pk_federated_friendships" PRIMARY KEY ("id"),
				CONSTRAINT "fk_federated_friendships_user" FOREIGN KEY ("local_user_id") REFERENCES "users"("id") ON DELETE CASCADE,
				CONSTRAINT "fk_federated_friendships_buddy" FOREIGN KEY ("buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_federated_friendships_pair" ON "federated_friendships" ("local_user_id", "buddy_server_id", "remote_user_id")`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_federated_friendships_remote" ON "federated_friendships" ("buddy_server_id", "remote_user_id")`);

		await queryRunner.query(`
			CREATE TABLE IF NOT EXISTS "user_blocks" (
				"id" uuid NOT NULL DEFAULT gen_random_uuid(),
				"blocker_user_id" uuid NOT NULL,
				"blocked_local_user_id" uuid,
				"blocked_buddy_server_id" uuid,
				"blocked_remote_user_id" uuid,
				"reason" character varying(256),
				"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
				CONSTRAINT "pk_user_blocks" PRIMARY KEY ("id"),
				CONSTRAINT "fk_user_blocks_blocker" FOREIGN KEY ("blocker_user_id") REFERENCES "users"("id") ON DELETE CASCADE,
				CONSTRAINT "fk_user_blocks_local_target" FOREIGN KEY ("blocked_local_user_id") REFERENCES "users"("id") ON DELETE CASCADE,
				CONSTRAINT "fk_user_blocks_buddy_target" FOREIGN KEY ("blocked_buddy_server_id") REFERENCES "buddy_servers"("id") ON DELETE CASCADE
			)
		`);
		await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_user_blocks_blocker" ON "user_blocks" ("blocker_user_id")`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP TABLE IF EXISTS "user_blocks"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "federated_friendships"`);
		await queryRunner.query(`DROP TABLE IF EXISTS "remote_users"`);
		await queryRunner.query(`
			ALTER TABLE "user_preferences"
			DROP COLUMN IF EXISTS "share_presence_with_buddies",
			DROP COLUMN IF EXISTS "allow_federation_discovery"
		`);
	}
}
