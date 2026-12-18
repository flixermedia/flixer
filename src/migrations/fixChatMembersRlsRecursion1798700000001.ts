import { MigrationInterface, QueryRunner } from "typeorm";

export class FixChatMembersRlsRecursion1798700000001 implements MigrationInterface {
	async up(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`
			CREATE OR REPLACE FUNCTION app_is_chat_member(conv_id uuid) RETURNS boolean
			LANGUAGE sql STABLE SECURITY DEFINER
			SET search_path = public, pg_temp
			AS $$
				SELECT EXISTS (
					SELECT 1 FROM "chat_members" m
					WHERE m."conversation_id" = conv_id
					AND m."user_id" = app_current_user_id()
				);
			$$;
		`);
		await queryRunner.query(`REVOKE ALL ON FUNCTION app_is_chat_member(uuid) FROM PUBLIC`);
		await queryRunner.query(`GRANT EXECUTE ON FUNCTION app_is_chat_member(uuid) TO "flixer_app"`);

		await queryRunner.query(`DROP POLICY IF EXISTS "rls_chat_members" ON "chat_members"`);
		await queryRunner.query(`
			CREATE POLICY "rls_chat_members" ON "chat_members"
			AS PERMISSIVE FOR ALL TO "flixer_app"
			USING (
				"user_id" = app_current_user_id()
				OR app_is_chat_member("conversation_id")
			)
			WITH CHECK (
				"user_id" = app_current_user_id()
				OR app_is_chat_member("conversation_id")
			)
		`);
	}

	async down(queryRunner: QueryRunner): Promise<void> {
		await queryRunner.query(`DROP POLICY IF EXISTS "rls_chat_members" ON "chat_members"`);
		await queryRunner.query(`
			CREATE POLICY "rls_chat_members" ON "chat_members"
			AS PERMISSIVE FOR ALL TO "flixer_app"
			USING (
				"user_id" = app_current_user_id()
				OR EXISTS (SELECT 1 FROM "chat_members" m WHERE m."conversation_id" = "chat_members"."conversation_id" AND m."user_id" = app_current_user_id())
			)
			WITH CHECK (
				"user_id" = app_current_user_id()
				OR EXISTS (SELECT 1 FROM "chat_members" m WHERE m."conversation_id" = "chat_members"."conversation_id" AND m."user_id" = app_current_user_id())
			)
		`);
		await queryRunner.query(`DROP FUNCTION IF EXISTS app_is_chat_member(uuid)`);
	}
}
