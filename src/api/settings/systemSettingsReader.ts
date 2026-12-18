import { Inject, Injectable } from "@tsed/di";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { MailServerSettings } from "../../entities/mailServerSettings.entity.js";
import { Setting } from "../../entities/setting.entity.js";

/**
 * Centralized reader for system-wide configuration tables (`settings`, `mail_server_settings`)
 * that are admin-only under PostgreSQL RLS, ensuring non-admin request paths safely bypass RLS
 * without exposing direct repository queries.
 */
@Injectable()
export class SystemSettingsReader {
	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	async getSetting(key: string): Promise<unknown> {
		const row = await runWithoutRls(() => this.dataSource.getRepository(Setting).findOneBy({ key }));
		return row?.value;
	}

	async getSettings(keys: string[]): Promise<Map<string, unknown>> {
		if (keys.length === 0) return new Map();
		const rows = await runWithoutRls(() => this.dataSource.getRepository(Setting).findBy({ key: In(keys) }));
		return new Map(rows.map((row) => [row.key, row.value]));
	}

	async getMailServerSettings(): Promise<MailServerSettings> {
		return runWithoutRls(async () => {
			const repo = this.dataSource.getRepository(MailServerSettings);
			return (await repo.findOneBy({ id: 1 })) ?? (await repo.save(repo.create({ id: 1 })));
		});
	}
}
