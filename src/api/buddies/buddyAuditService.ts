import { Inject, Injectable, logger } from "@tsed/di";
import { randomUUID } from "node:crypto";
import { DataSource, LessThan } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyAuditLog, type BuddyAuditEventType } from "../../entities/buddyAuditLog.entity.js";
import type { BuddyAuditLogDto } from "./buddyTypes.js";

export interface RecordBuddyAuditInput {
	buddyServerId?: string | null;
	remoteServerId?: string | null;
	actorUserId?: string | null;
	eventType: BuddyAuditEventType;
	details?: Record<string, unknown>;
}

export interface ListBuddyAuditOptions {
	buddyServerId?: string;
	eventType?: BuddyAuditEventType;
	limit?: number;
	offset?: number;
}

@Injectable()
export class BuddyAuditService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	async record(input: RecordBuddyAuditInput): Promise<void> {
		try {
			const repo = this.dataSource.getRepository(BuddyAuditLog);
			const row = repo.create({
				id: randomUUID(),
				buddyServerId: input.buddyServerId ?? null,
				remoteServerId: input.remoteServerId ?? null,
				actorUserId: input.actorUserId ?? null,
				eventType: input.eventType,
				details: input.details ?? {},
			});
			await repo.save(row);
		} catch (error) {
			logger().error("Failed to persist Buddy audit log event.", error);
		}
	}

	async list(options: ListBuddyAuditOptions = {}): Promise<{ items: BuddyAuditLogDto[]; total: number }> {
		const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
		const offset = Math.max(options.offset ?? 0, 0);

		const qb = this.dataSource.getRepository(BuddyAuditLog).createQueryBuilder("log");
		if (options.buddyServerId) {
			qb.andWhere("log.buddyServerId = :buddyServerId", { buddyServerId: options.buddyServerId });
		}
		if (options.eventType) {
			qb.andWhere("log.eventType = :eventType", { eventType: options.eventType });
		}
		qb.orderBy("log.createdAt", "DESC").skip(offset).take(limit);

		const [rows, total] = await qb.getManyAndCount();
		return {
			items: rows.map((row) => ({
				id: row.id,
				buddyServerId: row.buddyServerId,
				remoteServerId: row.remoteServerId,
				actorUserId: row.actorUserId,
				eventType: row.eventType,
				details: row.details,
				createdAt: row.createdAt.toISOString(),
			})),
			total,
		};
	}

	async pruneOlderThan(retentionDays: number): Promise<number> {
		const safeDays = Math.max(1, retentionDays);
		const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
		const result = await this.dataSource.getRepository(BuddyAuditLog).delete({ createdAt: LessThan(cutoff) });
		return result.affected ?? 0;
	}
}
