import { Inject, Injectable } from "@tsed/di";
import { Forbidden, NotFound } from "@tsed/exceptions";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyCatalogueTombstone } from "../../entities/buddyCatalogueTombstone.entity.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { BuddySyncState } from "../../entities/buddySyncState.entity.js";
import { MediaItem, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { MediaLibrary, type MediaLibraryType } from "../../entities/mediaLibrary.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";
import { RemoteMediaLibrary } from "../../entities/remoteMediaLibrary.entity.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";

const SYNC_LEASE_MS = 120_000;
const DEFAULT_PAGE_LIMIT = 250;
const MAX_PAGE_LIMIT = 500;
const DEFAULT_PAGES_PER_CHUNK = 5; // 5 * 500 = 2,500 items per pg-boss chunk
const INTER_PAGE_DELAY_MS = 50;
const MAX_429_RETRIES = 3;

export interface BuddySharedLibraryDto {
	id: string;
	name: string;
	type: MediaLibraryType;
}

export interface BuddySharedItemDto {
	id: string;
	libraryId: string;
	parentId: string | null;
	type: MediaItemType;
	title: string;
	sortTitle: string | null;
	year: number | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	providerIds: Record<string, string>;
	metadata: Record<string, unknown>;
	images: unknown[];
	technical: Record<string, unknown> | null;
	updatedAt: string;
}

export interface BuddyKeysetCursor {
	afterUpdatedAt?: string;
	afterId?: string;
	lastTombstoneAt?: string;
}

export interface BuddySyncDeltaPageDto {
	items: BuddySharedItemDto[];
	deletedItemIds: string[];
	nextCursor: BuddyKeysetCursor | null;
	hasMore: boolean;
}

export interface BuddySharedItemsPageDto {
	items: BuddySharedItemDto[];
	nextCursor: string | null;
	hasMore: boolean;
}

export interface RemoteCatalogueItemDto {
	id: string;
	isRemote: true;
	buddyServerId: string;
	buddyServerName: string;
	remoteLibraryId: string;
	remoteItemId: string;
	remoteParentId: string | null;
	type: MediaItemType;
	title: string;
	sortTitle: string | null;
	year: number | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	providerIds: Record<string, string>;
	metadata: Record<string, unknown>;
	images: unknown[];
	available: boolean;
}

function slimTechnical(tech: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
	if (!tech) return null;
	return {
		container: tech.container ?? null,
		videoCodec: tech.videoCodec ?? null,
		audioCodec: tech.audioCodec ?? null,
		width: typeof tech.width === "number" ? tech.width : null,
		height: typeof tech.height === "number" ? tech.height : null,
		hdr: tech.hdr ?? null,
		duration: typeof tech.duration === "number" ? tech.duration : null,
	};
}

export function sanitizeMediaItemForBuddy(item: MediaItem): BuddySharedItemDto {
	return {
		id: item.id,
		libraryId: item.libraryId,
		parentId: item.parentId,
		type: item.type,
		title: item.title,
		sortTitle: item.sortTitle,
		year: item.year,
		seasonNumber: item.seasonNumber,
		episodeNumber: item.episodeNumber,
		providerIds: item.providerIds ?? {},
		metadata: item.metadata ?? {},
		images: item.images ?? [],
		technical: slimTechnical(item.technical),
		updatedAt: item.updatedAt.toISOString(),
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class BuddySyncService {

	private readonly workerId = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
	private chunkEnqueueCallback?: (buddyServerId: string) => Promise<void>;

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
	) {}

	/** Registered by JobScheduler to enqueue continuation chunks in pg-boss. */
	setChunkEnqueuer(fn: (buddyServerId: string) => Promise<void>): void {
		this.chunkEnqueueCallback = fn;
	}

	/** Records a deletion tombstone for a removed media item so buddies drop it in O(delta). */
	async recordDeletionTombstone(libraryId: string, mediaItemId: string): Promise<void> {
		const repo = this.dataSource.getRepository(BuddyCatalogueTombstone);
		await repo.save(repo.create({ id: randomUUID(), libraryId, mediaItemId }));
	}

	/** Hosting side: lists libraries permitted for the requesting Buddy server. */
	async listSharedLibrariesForBuddy(buddyServerId: string): Promise<BuddySharedLibraryDto[]> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId });
		if (!perm || !perm.sharingEnabled || !perm.allowCatalogueVisibility || perm.sharedLibraryIds.length === 0) {
			return [];
		}
		const libs = await this.dataSource.getRepository(MediaLibrary).findBy({ id: In(perm.sharedLibraryIds) });
		return libs.map((lib) => ({ id: lib.id, name: lib.name, type: lib.type }));
	}

	/** Hosting side: lightweight head metadata so buddies skip polling when nothing changed. */
	async getLibraryHeadForBuddy(buddyServerId: string, libraryId: string): Promise<{ maxUpdatedAt: string | null; itemCount: number }> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId });
		if (!perm || !perm.sharingEnabled || !perm.allowCatalogueVisibility || !perm.sharedLibraryIds.includes(libraryId)) {
			throw new Forbidden("Buddy server does not have catalogue visibility for this library.");
		}
		const row = await this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.select("MAX(item.updated_at)", "maxUpdatedAt")
			.addSelect("COUNT(*)", "itemCount")
			.where("item.library_id = :libraryId AND item.is_placeholder = false", { libraryId })
			.getRawOne<{ maxUpdatedAt: Date | string | null; itemCount: string }>();

		const maxTs = row?.maxUpdatedAt ? new Date(row.maxUpdatedAt).toISOString() : null;
		return { maxUpdatedAt: maxTs, itemCount: Number(row?.itemCount ?? 0) };
	}

	/** Hosting side: O(1) keyset seek pagination + deletion tombstones for 100k+ item libraries. */
	async listKeysetDeltaForBuddy(
		buddyServerId: string,
		libraryId: string,
		options: BuddyKeysetCursor & { limit?: number } = {},
	): Promise<BuddySyncDeltaPageDto> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId });
		if (!perm || !perm.sharingEnabled || !perm.allowCatalogueVisibility || !perm.sharedLibraryIds.includes(libraryId)) {
			throw new Forbidden("Buddy server does not have catalogue visibility for this library.");
		}

		const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
		const qb = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.addSelect("to_char(item.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')", "exactUpdatedAt")
			.where("item.libraryId = :libraryId", { libraryId })
			.andWhere("item.isPlaceholder = false");

		if (options.afterUpdatedAt && options.afterId) {
			const afterDate = new Date(options.afterUpdatedAt);
			if (!Number.isNaN(afterDate.getTime())) {
				// RAW SQL: Compare exact microsecond timestamptz string so JS millisecond truncation never loops on the same page.
				qb.andWhere("(item.updated_at > :afterTs::timestamptz OR (item.updated_at = :afterTs::timestamptz AND item.id > :afterId))", {
					afterTs: options.afterUpdatedAt,
					afterId: options.afterId,
				});
			}
		}

		qb.orderBy("item.updated_at", "ASC").addOrderBy("item.id", "ASC").take(limit + 1);
		const { entities: rows, raw } = await qb.getRawAndEntities();
		const hasMore = rows.length > limit;
		const pageItems = hasMore ? rows.slice(0, limit) : rows;
		const lastRaw = hasMore || pageItems.length > 0 ? (raw[pageItems.length - 1] as { exactUpdatedAt?: string } | undefined) : undefined;
		const last = pageItems[pageItems.length - 1];

		let deletedItemIds: string[] = [];
		let nextTombstoneAt = options.lastTombstoneAt;
		if (options.lastTombstoneAt) {
			const since = new Date(options.lastTombstoneAt);
			if (!Number.isNaN(since.getTime())) {
				const tombstones = await this.dataSource
					.getRepository(BuddyCatalogueTombstone)
					.createQueryBuilder("t")
					.where("t.libraryId = :libraryId AND t.deletedAt > :since", { libraryId, since })
					.orderBy("t.deletedAt", "ASC")
					.take(500)
					.getMany();
				deletedItemIds = tombstones.map((t) => t.mediaItemId);
				const lastTomb = tombstones[tombstones.length - 1];
				if (lastTomb) nextTombstoneAt = lastTomb.deletedAt.toISOString();
			}
		} else {
			nextTombstoneAt = new Date().toISOString();
		}

		const nextCursor: BuddyKeysetCursor | null = last
			? {
					afterUpdatedAt: lastRaw?.exactUpdatedAt || last.updatedAt.toISOString(),
					afterId: last.id,
					lastTombstoneAt: nextTombstoneAt,
				}
			: options.afterUpdatedAt
				? { afterUpdatedAt: options.afterUpdatedAt, afterId: options.afterId, lastTombstoneAt: nextTombstoneAt }
				: { lastTombstoneAt: nextTombstoneAt };

		return {
			items: pageItems.map(sanitizeMediaItemForBuddy),
			deletedItemIds,
			nextCursor,
			hasMore,
		};
	}

	/** Legacy/simple paginated endpoint kept for backwards compatibility. */
	async listSharedLibraryItemsForBuddy(
		buddyServerId: string,
		libraryId: string,
		options: { updatedSince?: string; cursor?: string; limit?: number } = {},
	): Promise<BuddySharedItemsPageDto> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId });
		if (!perm || !perm.sharingEnabled || !perm.allowCatalogueVisibility || !perm.sharedLibraryIds.includes(libraryId)) {
			throw new Forbidden("Buddy server does not have catalogue visibility for this library.");
		}

		const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
		const qb = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.where("item.libraryId = :libraryId", { libraryId })
			.andWhere("item.isPlaceholder = false");

		if (options.updatedSince) {
			const sinceDate = new Date(options.updatedSince);
			if (!Number.isNaN(sinceDate.getTime())) {
				qb.andWhere("item.updatedAt >= :sinceDate", { sinceDate });
			}
		}

		const offset = options.cursor ? Math.max(0, Number.parseInt(options.cursor, 10) || 0) : 0;
		qb.addOrderBy("CASE WHEN item.type IN ('movie', 'series', 'album', 'video') THEN 0 ELSE 1 END", "ASC")
			.addOrderBy("item.updatedAt", "ASC")
			.addOrderBy("item.id", "ASC")
			.skip(offset)
			.take(limit + 1);
		const rows = await qb.getMany();
		const hasMore = rows.length > limit;
		const pageItems = hasMore ? rows.slice(0, limit) : rows;
		const nextCursor = hasMore ? String(offset + pageItems.length) : null;

		return {
			items: pageItems.map(sanitizeMediaItemForBuddy),
			nextCursor,
			hasMore,
		};
	}

	/** Acquires a distributed PostgreSQL sync lease so concurrent API replicas never duplicate sync work. */
	async acquireSyncLease(buddyServerId: string): Promise<boolean> {
		const syncRepo = this.dataSource.getRepository(BuddySyncState);
		await syncRepo
			.createQueryBuilder()
			.insert()
			.into(BuddySyncState)
			.values({ buddyServerId, state: "idle", itemsSynced: 0, perLibraryCursors: {} })
			.orIgnore()
			.execute();

		const now = new Date();
		const leaseExpiresAt = new Date(now.getTime() + SYNC_LEASE_MS);
		const res = await syncRepo
			.createQueryBuilder()
			.update(BuddySyncState)
			.set({
				state: "syncing",
				leaseOwner: this.workerId,
				leaseExpiresAt,
			})
			.where("buddy_server_id = :id AND (state != 'syncing' OR lease_expires_at IS NULL OR lease_expires_at < :now)", {
				id: buddyServerId,
				now,
			})
			.execute();

		return (res.affected ?? 0) > 0;
	}

	private async fetchWithBackoff<T>(endpoint: string, path: string): Promise<T> {
		let attempt = 0;
		while (true) {
			const res = await this.httpClient.getJson<T>(endpoint, path, { signed: true });
			if (res.status === 429 && attempt < MAX_429_RETRIES) {
				attempt += 1;
				const waitMs = res.retryAfterMs ?? Math.min(10_000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
				await sleep(waitMs);
				continue;
			}
			if (res.status < 200 || res.status >= 300 || !res.data) {
				throw new Error(`Buddy federation request failed for ${path} (status ${res.status}).`);
			}
			return res.data;
		}
	}

	private async fetchSyncPageWithBackoff(endpoint: string, path: string): Promise<BuddySyncDeltaPageDto> {
		const data = await this.fetchWithBackoff<BuddySyncDeltaPageDto>(endpoint, path);
		if (!Array.isArray(data.items)) {
			throw new Error("Invalid delta sync page response.");
		}
		return data;
	}

	/**
	 * Requesting side: keyset-paginated, gzipped, chunked catalogue sync.
	 * Processes up to `maxPagesPerChunk` pages per run, checkpoints `perLibraryCursors`,
	 * and enqueues a continuation chunk via `pg-boss` if more pages remain.
	 */
	async syncBuddyCatalogue(buddyServerId: string, options: { full?: boolean; maxPagesPerChunk?: number } = {}): Promise<BuddySyncState> {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		if (buddy.status !== "connected") {
			throw new Forbidden(`Cannot sync Buddy server in status '${buddy.status}'.`);
		}

		const acquired = await this.acquireSyncLease(buddy.id);
		const syncRepo = this.dataSource.getRepository(BuddySyncState);
		if (!acquired) {
			return syncRepo.findOneByOrFail({ buddyServerId: buddy.id });
		}

		const currentState = await syncRepo.findOneByOrFail({ buddyServerId: buddy.id });
		const cursors: Record<string, BuddyKeysetCursor> = options.full ? {} : { ...(currentState.perLibraryCursors ?? {}) };
		let totalSynced = options.full ? 0 : currentState.itemsSynced;
		const maxPages = options.maxPagesPerChunk ?? DEFAULT_PAGES_PER_CHUNK;
		let pagesProcessed = 0;
		let hasMoreOverall = false;

		try {
			const libsData = await this.fetchWithBackoff<{ libraries: BuddySharedLibraryDto[] }>(buddy.advertisedEndpoint, "/api/federation/v1/libraries");
			if (!Array.isArray(libsData.libraries)) {
				throw new Error("Failed to fetch Buddy libraries.");
			}

			const remoteLibs = libsData.libraries;
			const libRepo = this.dataSource.getRepository(RemoteMediaLibrary);
			const itemRepo = this.dataSource.getRepository(RemoteMediaItem);
			const now = new Date();

			const activeRemoteLibIds = new Set(remoteLibs.map((l) => l.id));
			const existingLibs = await libRepo.findBy({ buddyServerId: buddy.id });
			for (const existing of existingLibs) {
				if (!activeRemoteLibIds.has(existing.remoteLibraryId)) {
					existing.available = false;
					await libRepo.save(existing);
					await itemRepo.update({ buddyServerId: buddy.id, remoteLibraryId: existing.remoteLibraryId }, { available: false });
				}
			}

			for (const lib of remoteLibs) {
				let cachedLib = existingLibs.find((l) => l.remoteLibraryId === lib.id);
				if (!cachedLib) {
					cachedLib = libRepo.create({
						id: randomUUID(),
						buddyServerId: buddy.id,
						remoteLibraryId: lib.id,
						name: lib.name,
						type: lib.type,
						available: true,
						lastSyncedAt: now,
					});
				} else {
					cachedLib.name = lib.name;
					cachedLib.type = lib.type;
					cachedLib.available = true;
					cachedLib.lastSyncedAt = now;
				}
				await libRepo.save(cachedLib);

				let libHasMore = true;
				while (libHasMore) {
					if (pagesProcessed >= maxPages) {
						hasMoreOverall = true;
						break;
					}

					const cur = cursors[lib.id] ?? {};
					const qs = new URLSearchParams({ limit: String(MAX_PAGE_LIMIT) });
					if (cur.afterUpdatedAt && cur.afterId) {
						qs.set("afterUpdatedAt", cur.afterUpdatedAt);
						qs.set("afterId", cur.afterId);
					}
					if (cur.lastTombstoneAt) {
						qs.set("lastTombstoneAt", cur.lastTombstoneAt);
					}

					const delta = await this.fetchSyncPageWithBackoff(
						buddy.advertisedEndpoint,
						`/api/federation/v1/libraries/${encodeURIComponent(lib.id)}/sync?${qs.toString()}`,
					);
					pagesProcessed += 1;

					if (delta.items.length > 0) {
						const batch = delta.items.map((item) => ({
							id: randomUUID(),
							buddyServerId: buddy.id,
							remoteLibraryId: item.libraryId,
							remoteItemId: item.id,
							remoteParentId: item.parentId,
							type: item.type,
							title: item.title,
							sortTitle: item.sortTitle,
							year: item.year,
							seasonNumber: item.seasonNumber,
							episodeNumber: item.episodeNumber,
							providerIds: item.providerIds ?? {},
							metadata: item.metadata ?? {},
							images: item.images ?? [],
							technical: item.technical ?? null,
							available: true,
							remoteUpdatedAt: new Date(item.updatedAt),
							deletedAt: null,
						}));
						await itemRepo
							.createQueryBuilder()
							.insert()
							.into(RemoteMediaItem)
							.values(batch)
							.orUpdate(
								["remote_library_id", "remote_parent_id", "type", "title", "sort_title", "year", "season_number", "episode_number", "provider_ids", "metadata", "images", "technical", "available", "remote_updated_at", "deleted_at", "updated_at"],
								["buddy_server_id", "remote_item_id"],
							)
							.execute();
						totalSynced += batch.length;
					}

					if (delta.deletedItemIds.length > 0) {
						await itemRepo.update(
							{ buddyServerId: buddy.id, remoteItemId: In(delta.deletedItemIds) },
							{ available: false, deletedAt: new Date() },
						);
					}

					if (delta.nextCursor) {
						cursors[lib.id] = delta.nextCursor;
					}
					libHasMore = Boolean(delta.hasMore);

					await syncRepo.update(
						{ buddyServerId: buddy.id },
						{
							perLibraryCursors: cursors,
							itemsSynced: totalSynced,
							leaseExpiresAt: new Date(Date.now() + SYNC_LEASE_MS),
						},
					);

					if (libHasMore) {
						await sleep(INTER_PAGE_DELAY_MS);
					}
				}

				if (hasMoreOverall) {
					break;
				}
			}

			await syncRepo.update(
				{ buddyServerId: buddy.id },
				{
					state: "idle",
					perLibraryCursors: cursors,
					leaseOwner: null,
					leaseExpiresAt: null,
					lastSyncedAt: new Date(),
					lastError: null,
					itemsSynced: totalSynced,
				},
			);

			if (hasMoreOverall && this.chunkEnqueueCallback) {
				await this.chunkEnqueueCallback(buddy.id);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await syncRepo.update(
				{ buddyServerId: buddy.id },
				{
					state: "error",
					perLibraryCursors: cursors,
					leaseOwner: null,
					leaseExpiresAt: null,
					lastError: message,
				},
			);
			await this.auditService.record({
				buddyServerId: buddy.id,
				remoteServerId: buddy.remoteServerId,
				eventType: "sync.error",
				details: { message },
			});
		}

		return syncRepo.findOneByOrFail({ buddyServerId: buddy.id });
	}

	async syncAllConnectedBuddies(): Promise<{ synced: number }> {
		const connected = await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		for (const buddy of connected) {
			if (this.chunkEnqueueCallback) {
				await this.chunkEnqueueCallback(buddy.id);
			} else {
				await this.syncBuddyCatalogue(buddy.id).catch(() => undefined);
			}
		}
		return { synced: connected.length };
	}

	/** Pushes a lightweight signed catalogue-changed signal to all connected buddies with visibility. */
	async notifyConnectedBuddiesOfChange(libraryId?: string): Promise<void> {
		const connected = await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		for (const buddy of connected) {
			void this.httpClient
				.postJson(buddy.advertisedEndpoint, "/api/federation/v1/events/catalogue-changed", { libraryId }, { signed: true })
				.catch(() => undefined);
		}
	}

	async getSyncStatus(buddyServerId: string): Promise<BuddySyncState | null> {
		return this.dataSource.getRepository(BuddySyncState).findOneBy({ buddyServerId });
	}

	async listRemoteLibrariesForUser() {
		const connected = await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		if (connected.length === 0) return [];
		const buddyMap = new Map(connected.map((b) => [b.id, b]));
		const libs = await this.dataSource.getRepository(RemoteMediaLibrary).findBy({
			buddyServerId: In(connected.map((b) => b.id)),
			available: true,
		});
		return libs.map((lib) => ({
			id: lib.id,
			isRemote: true as const,
			buddyServerId: lib.buddyServerId,
			buddyServerName: buddyMap.get(lib.buddyServerId)?.name ?? "Buddy Server",
			remoteLibraryId: lib.remoteLibraryId,
			name: lib.name,
			type: lib.type,
			lastSyncedAt: lib.lastSyncedAt ? lib.lastSyncedAt.toISOString() : null,
		}));
	}

	async listRemoteItemsForUser(options: { buddyServerId?: string; libraryId?: string; query?: string; limit?: number; offset?: number } = {}): Promise<{ items: RemoteCatalogueItemDto[]; total: number }> {
		const connected = await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		if (connected.length === 0) return { items: [], total: 0 };
		const buddyMap = new Map(connected.map((b) => [b.id, b]));

		const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
		const offset = Math.max(options.offset ?? 0, 0);

		const qb = this.dataSource
			.getRepository(RemoteMediaItem)
			.createQueryBuilder("item")
			.where("item.buddyServerId IN (:...buddyIds)", { buddyIds: connected.map((b) => b.id) })
			.andWhere("item.available = true")
			.andWhere("item.deletedAt IS NULL");

		if (options.buddyServerId) {
			qb.andWhere("item.buddyServerId = :buddyServerId", { buddyServerId: options.buddyServerId });
		}
		if (options.libraryId) {
			qb.andWhere("item.remoteLibraryId = :libraryId", { libraryId: options.libraryId });
		}
		if (options.query?.trim()) {
			qb.andWhere("item.title ILIKE :q", { q: `%${options.query.trim()}%` });
		}

		qb.orderBy("item.title", "ASC").skip(offset).take(limit);
		const [rows, total] = await qb.getManyAndCount();

		return {
			items: rows.map((row) => ({
				id: row.id,
				isRemote: true,
				buddyServerId: row.buddyServerId,
				buddyServerName: buddyMap.get(row.buddyServerId)?.name ?? "Buddy Server",
				remoteLibraryId: row.remoteLibraryId,
				remoteItemId: row.remoteItemId,
				remoteParentId: row.remoteParentId,
				type: row.type,
				title: row.title,
				sortTitle: row.sortTitle,
				year: row.year,
				seasonNumber: row.seasonNumber,
				episodeNumber: row.episodeNumber,
				providerIds: row.providerIds,
				metadata: row.metadata,
				images: row.images,
				available: row.available,
			})),
			total,
		};
	}
}
