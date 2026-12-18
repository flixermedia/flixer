import { type MigrationInterface, type QueryRunner } from "typeorm";

const ADMIN_ONLY_TABLES = [
	"buddy_identity",
	"buddy_invitations",
	"buddy_media_transfers",
	"buddy_servers",
	"buddy_permissions",
	"buddy_audit_logs",
	"buddy_nonces",
	"buddy_sync_states",
	"buddy_catalogue_tombstones",
	"chat_federated_outbox",
	"chat_remote_members",
	"federated_checkout_sessions",
	"federated_entitlements",
	"federated_friendships",
	"buddy_playback_sessions",
] as const;

const PUBLIC_READ_ADMIN_WRITE_TABLES = [
	"radio_stations",
	"radio_phrase_cache",
	"remote_media_libraries",
	"remote_media_items",
	"remote_users",
] as const;

/** Enables Row-Level Security on buddy, federation, radio, and user preference tables added after 1798300000046. */
export class EnableBuddyAndRadioRls1798600000001 implements MigrationInterface {
	name = "EnableBuddyAndRadioRls1798600000001";

	async up(queryRunner: QueryRunner): Promise<void> {
		// User-owned tables
		await queryRunner.query(`ALTER TABLE "person_favorites" ENABLE ROW LEVEL SECURITY`);
		await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_person_favorites ON "person_favorites"`);
		await queryRunner.query(
			`CREATE POLICY flixer_app_person_favorites ON "person_favorites" USING (user_id = app_current_user_id() OR app_current_user_role() = 'admin') WITH CHECK (user_id = app_current_user_id() OR app_current_user_role() = 'admin')`,
		);

		await queryRunner.query(`ALTER TABLE "user_blocks" ENABLE ROW LEVEL SECURITY`);
		await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_user_blocks ON "user_blocks"`);
		await queryRunner.query(
			`CREATE POLICY flixer_app_user_blocks ON "user_blocks" USING (blocker_user_id = app_current_user_id() OR app_current_user_role() = 'admin') WITH CHECK (blocker_user_id = app_current_user_id() OR app_current_user_role() = 'admin')`,
		);

		// Public-read / admin-write catalog & radio tables
		for (const table of PUBLIC_READ_ADMIN_WRITE_TABLES) {
			await queryRunner.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
			await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_${table}_read ON "${table}"`);
			await queryRunner.query(
				`CREATE POLICY flixer_app_${table}_read ON "${table}" FOR SELECT USING (true)`,
			);
			await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_${table}_write ON "${table}"`);
			await queryRunner.query(
				`CREATE POLICY flixer_app_${table}_write ON "${table}" FOR ALL USING (app_current_user_role() = 'admin') WITH CHECK (app_current_user_role() = 'admin')`,
			);
		}

		// Admin / federation-service tables
		for (const table of ADMIN_ONLY_TABLES) {
			await queryRunner.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
			await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_${table} ON "${table}"`);
			await queryRunner.query(
				`CREATE POLICY flixer_app_${table} ON "${table}" USING (app_current_user_role() = 'admin') WITH CHECK (app_current_user_role() = 'admin')`,
			);
		}
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		for (const table of ADMIN_ONLY_TABLES) {
			await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_${table} ON "${table}"`);
			await queryRunner.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
		}

		for (const table of PUBLIC_READ_ADMIN_WRITE_TABLES) {
			await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_${table}_write ON "${table}"`);
			await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_${table}_read ON "${table}"`);
			await queryRunner.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`);
		}

		await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_user_blocks ON "user_blocks"`);
		await queryRunner.query(`ALTER TABLE "user_blocks" DISABLE ROW LEVEL SECURITY`);

		await queryRunner.query(`DROP POLICY IF EXISTS flixer_app_person_favorites ON "person_favorites"`);
		await queryRunner.query(`ALTER TABLE "person_favorites" DISABLE ROW LEVEL SECURITY`);
	}
}
