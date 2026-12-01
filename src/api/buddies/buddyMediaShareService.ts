import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound } from "@tsed/exceptions";
import { createHash } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { appendFile, copyFile, mkdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { DataSource, In, IsNull } from "typeorm";
import { dataPath } from "../../config/dataPath.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyMediaTransfer } from "../../entities/buddyMediaTransfer.entity.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { MediaItem, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { MediaLibrary } from "../../entities/mediaLibrary.entity.js";
import { User } from "../../entities/user.entity.js";
import { MediaRootsService } from "../mediaLibraries/mediaRootsService.js";
import { AdminMediaService } from "../media/adminMediaService.js";
import { NotificationService } from "../notifications/notificationService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";

const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;

export interface DiscoverableMediaItem {
	buddyServerId: string;
	serverName: string;
	remoteItemId: string;
	title: string;
	type: MediaItemType;
	year: number | null;
	overview: string | null;
	posterUrl: string | null;
	sizeBytes: number | null;
	contentHash: string | null;
	container: string | null;
	transferPolicy: "stream_only" | "approval_required" | "auto";
	alreadyInLibrary: boolean;
}

@Injectable()
export class BuddyMediaShareService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly mediaRoots: MediaRootsService,
		private readonly notifications?: NotificationService,
		private readonly adminMedia?: AdminMediaService,
	) {}

	private async requireDiscoveryPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowMediaDiscovery) {
			throw new Forbidden("Admin media discovery is not enabled for this Buddy server.");
		}
		return perm;
	}

	private async requireTransferPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowMediaTransfer) {
			throw new Forbidden("Media file transfer is not enabled for this Buddy server.");
		}
		return perm;
	}

	// --- S2S Host Handlers ---

	async listDiscoverableMediaForBuddy(buddy: BuddyServer, query = "", type?: string, limit = 40) {
		const perm = await this.requireDiscoveryPermission(buddy);
		const allowedLibs = perm.transferLibraryIds.length > 0 ? perm.transferLibraryIds : perm.sharedLibraryIds;
		if (allowedLibs.length === 0) return { items: [], transferPolicy: "stream_only" as const };

		const qb = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("m")
			.where("m.isPlaceholder = false")
			.andWhere("m.libraryId IN (:...libs)", { libs: allowedLibs })
			.andWhere("m.type IN ('movie', 'episode', 'track', 'video')");

		if (type && ["movie", "episode", "track", "video"].includes(type)) {
			qb.andWhere("m.type = :type", { type });
		}
		if (query.trim()) {
			qb.andWhere("LOWER(m.title) LIKE LOWER(:q)", { q: `%${query.trim()}%` });
		}
		const items = await qb.orderBy("m.updatedAt", "DESC").take(Math.min(Math.max(1, limit), 100)).getMany();
		const transferPolicy = !perm.allowMediaTransfer ? "stream_only" : perm.mediaTransferApproval;

		return {
			transferPolicy,
			items: items.map((m) => ({
				remoteItemId: m.id,
				title: m.title,
				type: m.type,
				year: m.year,
				overview: m.overview ? m.overview.slice(0, 220) : null,
				providerIds: m.providerIds,
				sizeBytes: m.sizeBytes ? Number(m.sizeBytes) : null,
				contentHash: m.contentHash,
				container: typeof m.technical?.container === "string" ? m.technical.container : null,
				transferPolicy,
			})),
		};
	}

	async handleIncomingShareRequest(buddy: BuddyServer, adminUserId: string | undefined, itemId: string) {
		const perm = await this.requireTransferPermission(buddy);
		const allowedLibs = perm.transferLibraryIds.length > 0 ? perm.transferLibraryIds : perm.sharedLibraryIds;
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item || !allowedLibs.includes(item.libraryId)) {
			throw new NotFound("Media item is not available for transfer.");
		}
		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const status = perm.mediaTransferApproval === "auto" ? "approved" : "pending_approval";
		const transfer = await repo.save(
			repo.create({
				direction: "outbound",
				buddyServerId: buddy.id,
				remoteItemId: item.id,
				localItemId: item.id,
				title: item.title,
				itemType: item.type,
				status,
				totalBytes: item.sizeBytes ?? null,
				contentHash: item.contentHash ?? null,
				requestedByUserId: adminUserId ?? null,
			}),
		);
		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			eventType: "share.requested",
			details: { transferId: transfer.id, itemId: item.id, status },
		});
		if (this.notifications) {
			const admins = await this.dataSource.getRepository(User).find({ select: { id: true }, where: { role: "admin", disabledAt: IsNull() } }).catch(() => []);
			const adminIds = admins.map((a) => a.id);
			if (adminIds.length > 0) {
				await this.notifications
					.send(
						{
							kind: "admin",
							title: status === "pending_approval" ? "Media transfer approval needed" : "Buddy media transfer started",
							body: `${buddy.name} requested a copy of "${item.title}".`,
							url: "/admin?tab=buddies",
						},
						adminIds,
					)
					.catch(() => undefined);
			}
		}
		return {
			transferId: transfer.id,
			status: transfer.status,
			totalBytes: transfer.totalBytes ? Number(transfer.totalBytes) : null,
			contentHash: transfer.contentHash,
		};
	}

	async getOutboundTransferStatus(buddy: BuddyServer, transferId: string) {
		await this.requireTransferPermission(buddy);
		const transfer = await this.dataSource.getRepository(BuddyMediaTransfer).findOneBy({
			id: transferId,
			buddyServerId: buddy.id,
			direction: "outbound",
		});
		if (!transfer) throw new NotFound("Transfer not found.");
		return {
			transferId: transfer.id,
			status: transfer.status,
			totalBytes: transfer.totalBytes ? Number(transfer.totalBytes) : null,
			contentHash: transfer.contentHash,
		};
	}

	async openOutboundTransferStream(
		buddy: BuddyServer,
		transferId: string,
		rangeHeader?: string,
	): Promise<{ stream: ReadStream; start: number; end: number; total: number; filename: string }> {
		await this.requireTransferPermission(buddy);
		const transfer = await this.dataSource.getRepository(BuddyMediaTransfer).findOneBy({
			id: transferId,
			buddyServerId: buddy.id,
			direction: "outbound",
		});
		if (!transfer || (transfer.status !== "approved" && transfer.status !== "downloading")) {
			throw new Forbidden("Transfer is not approved.");
		}
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: transfer.localItemId ?? transfer.remoteItemId });
		if (!item || !item.rootId || !item.relativePath) {
			throw new NotFound("Media file not found.");
		}
		const relDir = dirname(item.relativePath) === "." ? "" : dirname(item.relativePath);
		const parentDir = await this.mediaRoots.resolveDirectory(item.rootId, relDir);
		const fullPath = await realpath(join(parentDir, basename(item.relativePath)));
		if (!fullPath.startsWith(`${parentDir}/`)) {
			throw new NotFound("Media file not found.");
		}
		const fileStat = await stat(fullPath);
		if (!fileStat.isFile()) {
			throw new NotFound("Media file not found.");
		}
		const total = fileStat.size;
		let start = 0;
		let end = Math.max(0, total - 1);
		if (rangeHeader) {
			const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
			if (match) {
				start = Math.min(Number(match[1]), end);
				if (match[2]) end = Math.min(Number(match[2]), end);
			}
		}
		return {
			stream: createReadStream(fullPath, { start, end }),
			start,
			end,
			total,
			filename: basename(fullPath),
		};
	}

	// --- Admin Discovery & Import ---

	async discoverRemoteMedia(query = "", type?: string, buddyServerId?: string): Promise<DiscoverableMediaItem[]> {
		const buddies = buddyServerId
			? await this.dataSource.getRepository(BuddyServer).findBy({ id: buddyServerId, status: "connected" })
			: await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		if (buddies.length === 0) return [];

		const localTmdbs = new Set(
			(
				await this.dataSource
					.getRepository(MediaItem)
					.createQueryBuilder("m")
					.select("m.provider_ids ->> 'tmdb'", "tmdb")
					.where("m.provider_ids ->> 'tmdb' IS NOT NULL")
					.getRawMany<{ tmdb: string }>()
			).map((r) => r.tmdb),
		);

		const results: DiscoverableMediaItem[] = [];
		await Promise.all(
			buddies.map(async (buddy) => {
				try {
					const qs = new URLSearchParams();
					if (query) qs.set("q", query);
					if (type) qs.set("type", type);
					const res = await this.httpClient.getJson<{
						items: Array<{
							remoteItemId: string;
							title: string;
							type: MediaItemType;
							year: number | null;
							overview?: string | null;
							providerIds?: Record<string, string>;
							sizeBytes: number | null;
							contentHash: string | null;
							container: string | null;
							transferPolicy: "stream_only" | "approval_required" | "auto";
						}>;
					}>(buddy.advertisedEndpoint, `/api/federation/v1/shares/discover?${qs.toString()}`, { signed: true, timeoutMs: 5000 });
					if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data?.items)) return;
					for (const item of res.data.items) {
						const tmdb = item.providerIds?.tmdb;
						results.push({
							buddyServerId: buddy.id,
							serverName: buddy.name,
							remoteItemId: item.remoteItemId,
							title: item.title,
							type: item.type,
							year: item.year,
							overview: item.overview ?? null,
							posterUrl: `/admin/buddies/shares/items/${buddy.id}/${item.remoteItemId}/poster`,
							sizeBytes: item.sizeBytes,
							contentHash: item.contentHash,
							container: item.container,
							transferPolicy: item.transferPolicy,
							alreadyInLibrary: Boolean(tmdb && localTmdbs.has(tmdb)),
						});
					}
				} catch {
					// Skip offline/unconfigured buddy
				}
			}),
		);
		return results;
	}

	async listTransfers() {
		const transfers = await this.dataSource.getRepository(BuddyMediaTransfer).find({ order: { createdAt: "DESC" }, take: 100 });
		if (transfers.length === 0) return [];
		const buddyIds = [...new Set(transfers.map((t) => t.buddyServerId))];
		const buddies = await this.dataSource.getRepository(BuddyServer).find({ where: { id: In(buddyIds) } });
		const serverNames = new Map(buddies.map((b) => [b.id, b.name]));
		return transfers.map((t) => ({
			...t,
			serverName: serverNames.get(t.buddyServerId) ?? "Buddy Server",
			posterUrl:
				t.direction === "inbound"
					? `/admin/buddies/shares/items/${t.buddyServerId}/${t.remoteItemId}/poster`
					: `/admin/buddies/shares/local-items/${t.localItemId ?? t.remoteItemId}/poster`,
		}));
	}

	async getLocalSharePoster(buddy: BuddyServer, itemId: string) {
		if (!this.adminMedia) throw new NotFound("Poster service unavailable.");
		const perm = await this.requireDiscoveryPermission(buddy);
		const allowedLibs = perm.transferLibraryIds.length > 0 ? perm.transferLibraryIds : perm.sharedLibraryIds;
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item || !allowedLibs.includes(item.libraryId)) {
			throw new NotFound("Poster not found.");
		}
		const imgs = Array.isArray(item.images) ? item.images : [];
		const posterIdx = imgs.findIndex((img) => (img as { type?: string }).type === "poster");
		return this.adminMedia.image(item.id, posterIdx >= 0 ? posterIdx : 0, 240);
	}

	async getRemoteSharePoster(buddyServerId: string, remoteItemId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server not found.");
		const res = await this.httpClient.getBuffer(
			buddy.advertisedEndpoint,
			`/api/federation/v1/shares/items/${encodeURIComponent(remoteItemId)}/poster`,
			{ signed: true, timeoutMs: 8000 },
		);
		if (res.status < 200 || res.status >= 300 || res.data.length === 0) {
			throw new NotFound("Remote poster not found.");
		}
		return { data: res.data, mime: res.contentType || "image/jpeg" };
	}

	async getOwnItemPoster(itemId: string) {
		if (!this.adminMedia) throw new NotFound("Poster service unavailable.");
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item) throw new NotFound("Poster not found.");
		const imgs = Array.isArray(item.images) ? item.images : [];
		const posterIdx = imgs.findIndex((img) => (img as { type?: string }).type === "poster");
		return this.adminMedia.image(item.id, posterIdx >= 0 ? posterIdx : 0, 240);
	}

	async requestRemoteImport(adminUserId: string, input: { buddyServerId: string; remoteItemId: string; targetLibraryId: string; title: string; itemType: string }) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: input.buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		const lib = await this.dataSource.getRepository(MediaLibrary).findOneBy({ id: input.targetLibraryId });
		if (!lib) throw new NotFound("Target library not found.");

		const res = await this.httpClient.postJson<{ transferId: string; status: "approved" | "pending_approval"; totalBytes: number | null; contentHash: string | null; message?: string }>(
			buddy.advertisedEndpoint,
			"/api/federation/v1/shares/requests",
			{ itemId: input.remoteItemId, adminUserId },
			{ signed: true },
		);
		if (res.status < 200 || res.status >= 300 || !res.data?.transferId) {
			throw new BadRequest(res.data?.message || `Remote server declined import request (${res.status}).`);
		}

		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const transfer = await repo.save(
			repo.create({
				direction: "inbound",
				buddyServerId: buddy.id,
				remoteTransferId: res.data.transferId,
				remoteItemId: input.remoteItemId,
				targetLibraryId: lib.id,
				title: input.title,
				itemType: input.itemType,
				status: res.data.status,
				totalBytes: res.data.totalBytes != null ? String(res.data.totalBytes) : null,
				contentHash: res.data.contentHash,
				requestedByUserId: adminUserId,
			}),
		);
		if (transfer.status === "approved") {
			void this.executeInboundTransfer(transfer.id).catch(() => undefined);
		}
		return transfer;
	}

	async approveOutboundTransfer(adminUserId: string, transferId: string) {
		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const transfer = await repo.findOneBy({ id: transferId, direction: "outbound" });
		if (!transfer) throw new NotFound("Share request not found.");
		transfer.status = "approved";
		transfer.approvedByUserId = adminUserId;
		await repo.save(transfer);
		await this.auditService.record({
			buddyServerId: transfer.buddyServerId,
			actorUserId: adminUserId,
			eventType: "share.approved",
			details: { transferId: transfer.id, itemId: transfer.remoteItemId },
		});
		return transfer;
	}

	async rejectOutboundTransfer(adminUserId: string, transferId: string) {
		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const transfer = await repo.findOneBy({ id: transferId, direction: "outbound" });
		if (!transfer) throw new NotFound("Share request not found.");
		transfer.status = "rejected";
		transfer.approvedByUserId = adminUserId;
		await repo.save(transfer);
		return transfer;
	}

	async cancelTransfer(transferId: string) {
		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const transfer = await repo.findOneBy({ id: transferId });
		if (!transfer) throw new NotFound("Transfer not found.");
		transfer.status = "canceled";
		await repo.save(transfer);
		return transfer;
	}

	async retryInboundTransfer(transferId: string) {
		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const transfer = await repo.findOneBy({ id: transferId, direction: "inbound" });
		if (!transfer) throw new NotFound("Transfer not found.");
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: transfer.buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		if (transfer.remoteTransferId && transfer.status === "pending_approval") {
			const statusRes = await this.httpClient.getJson<{ status: string }>(
				buddy.advertisedEndpoint,
				`/api/federation/v1/shares/transfers/${encodeURIComponent(transfer.remoteTransferId)}/status`,
				{ signed: true },
			);
			if (statusRes.data?.status === "approved") {
				transfer.status = "approved";
				await repo.save(transfer);
			}
		}
		if (transfer.status === "approved" || transfer.status === "failed" || transfer.status === "downloading") {
			transfer.status = "approved";
			transfer.error = null;
			await repo.save(transfer);
			void this.executeInboundTransfer(transfer.id).catch(() => undefined);
		}
		return transfer;
	}

	async executeInboundTransfer(transferId: string): Promise<void> {
		const repo = this.dataSource.getRepository(BuddyMediaTransfer);
		const transfer = await repo.findOneBy({ id: transferId, direction: "inbound" });
		if (!transfer || !transfer.remoteTransferId || !transfer.targetLibraryId) return;

		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: transfer.buddyServerId, status: "connected" });
		const lib = await this.dataSource.getRepository(MediaLibrary).findOneBy({ id: transfer.targetLibraryId });
		const firstFolder = lib?.folders?.[0];
		if (!buddy || !lib || !firstFolder) {
			transfer.status = "failed";
			transfer.error = "Missing Buddy connection or target library folder.";
			await repo.save(transfer);
			return;
		}

		transfer.status = "downloading";
		await repo.save(transfer);

		const stageDir = dataPath("cache", "transfers");
		const stageFile = join(stageDir, `${transfer.id}.part`);

		try {
			await mkdir(stageDir, { recursive: true });
			const total = Number(transfer.totalBytes ?? 0);
			let offset = 0;
			const hash = createHash("sha256");
			await writeFile(stageFile, Buffer.alloc(0));

			// Download in bounded chunks
			while (offset < total || (total === 0 && offset === 0)) {
				const latest = await repo.findOneBy({ id: transfer.id });
				if (latest?.status === "canceled") return;

				const rangeHeader = total > 0 ? `bytes=${offset}-${Math.min(offset + CHUNK_SIZE_BYTES - 1, total - 1)}` : undefined;
				const res = await this.httpClient.getBuffer(
					buddy.advertisedEndpoint,
					`/api/federation/v1/shares/transfers/${encodeURIComponent(transfer.remoteTransferId)}/file`,
					{ signed: true, timeoutMs: 60_000, headers: rangeHeader ? { range: rangeHeader } : undefined },
				);
				if (res.status < 200 || res.status >= 300) {
					throw new Error(`Remote transfer returned HTTP ${res.status}`);
				}
				if (res.data.length === 0) break;
				await appendFile(stageFile, res.data);
				hash.update(res.data);
				offset += res.data.length;
				transfer.bytesTransferred = String(offset);
				await repo.save(transfer);
				if (total === 0 || res.status === 200 || res.data.length < CHUNK_SIZE_BYTES) break;
			}

			if (transfer.contentHash && hash.digest("hex") !== transfer.contentHash) {
				throw new Error("Transferred file SHA-256 checksum mismatch.");
			}

			const targetDir = await this.mediaRoots.resolveDirectory(firstFolder.rootId, firstFolder.path);
			const safeName = transfer.title.replace(/[^a-zA-Z0-9._ -]+/g, "_").trim() || transfer.id;
			const destPath = join(targetDir, `${safeName}${extname(safeName) || ".mp4"}`);
			await mkdir(dirname(destPath), { recursive: true });
			try {
				await rename(stageFile, destPath);
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
					await copyFile(stageFile, destPath);
					await unlink(stageFile).catch(() => undefined);
				} else {
					throw err;
				}
			}

			transfer.status = "completed";
			transfer.error = null;
			await repo.save(transfer);
		} catch (error) {
			await unlink(stageFile).catch(() => undefined);
			transfer.status = "failed";
			transfer.error = error instanceof Error ? error.message : String(error);
			await repo.save(transfer);
		}
	}
}
