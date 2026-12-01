import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound } from "@tsed/exceptions";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DataSource } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { MediaItem, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { MediaSegment } from "../../entities/mediaSegment.entity.js";
import { detectAvatarType } from "../auth/avatar/avatarStorage.js";
import { AdminMediaService } from "../media/adminMediaService.js";
import { saveUpload } from "../media/mediaImageStorage.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import { DEFAULT_METADATA_SYNC_POLICY, type BuddyMetadataSyncPolicy } from "./buddyTypes.js";

export interface MetadataMatchQuery {
	type: MediaItemType;
	providerIds?: Record<string, string>;
	title?: string;
	year?: number | null;
	seasonNumber?: number | null;
	episodeNumber?: number | null;
}

export interface MetadataSyncRequest {
	buddyServerId?: string;
	remoteItemId?: string;
	fields?: Array<"descriptions" | "images" | "themes" | "trickplay" | "segments">;
	force?: boolean;
}

function mediaCacheKey(item: Pick<MediaItem, "id" | "providerIds">): string {
	const tmdb = item.providerIds?.tmdb;
	if (tmdb && /^\d+$/.test(tmdb)) return `tmdb-${tmdb}`;
	return `item-${item.id}`;
}

function normalizeTitle(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

@Injectable()
export class BuddyMetadataSyncService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly adminMedia: AdminMediaService,
	) {}

	async requireMetadataPermission(buddy: BuddyServer): Promise<{ perm: BuddyPermission; policy: BuddyMetadataSyncPolicy }> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowMetadataSync) {
			throw new Forbidden("Metadata synchronisation is not enabled for this Buddy server.");
		}
		return {
			perm,
			policy: { ...DEFAULT_METADATA_SYNC_POLICY, ...(perm.metadataSyncPolicy ?? {}) },
		};
	}

	private getLibraryCacheRoot(): string {
		const dataDir = appConfig().get("dataDir") || "data";
		return resolve(dataDir, "cache", "library");
	}

	private async hasLocalTrickplay(item: MediaItem): Promise<boolean> {
		try {
			const manifestPath = join(this.getLibraryCacheRoot(), mediaCacheKey(item), "trickplay", "index.json");
			const s = await stat(manifestPath);
			return s.isFile();
		} catch {
			return false;
		}
	}

	private async hasLocalTheme(item: MediaItem): Promise<boolean> {
		try {
			const themePath = join(this.getLibraryCacheRoot(), mediaCacheKey(item), "theme.mp3");
			const s = await stat(themePath);
			return s.isFile();
		} catch {
			return false;
		}
	}

	// --- S2S Host Handlers ---

	async matchItemsForBuddy(buddy: BuddyServer, queries: MetadataMatchQuery[]) {
		const { perm, policy } = await this.requireMetadataPermission(buddy);
		const repo = this.dataSource.getRepository(MediaItem);
		const results: Array<{
			queryIndex: number;
			matchedItemId: string | null;
			matchMethod: string | null;
			title: string | null;
			year: number | null;
			available: {
				descriptions: boolean;
				images: string[];
				themes: boolean;
				trickplay: boolean;
				segments: boolean;
			} | null;
		}> = [];

		for (let i = 0; i < Math.min(queries.length, 50); i++) {
			const q = queries[i]!;
			let matched: MediaItem | null = null;
			let matchMethod: string | null = null;

			// 1. Deterministic provider ID matching (tmdb, imdb, tvdb, musicbrainz)
			for (const provider of ["tmdb", "imdb", "tvdb", "musicbrainz"] as const) {
				const val = q.providerIds?.[provider];
				if (!val) continue;
				const qb = repo
					.createQueryBuilder("m")
					.where("m.isPlaceholder = false")
					.andWhere("m.type = :type", { type: q.type })
					.andWhere("m.provider_ids ->> :provider = :val", { provider, val });
				if (perm.sharedLibraryIds.length > 0) {
					qb.andWhere("m.libraryId IN (:...libs)", { libs: perm.sharedLibraryIds });
				}
				if (q.seasonNumber != null) qb.andWhere("m.seasonNumber = :sn", { sn: q.seasonNumber });
				if (q.episodeNumber != null) qb.andWhere("m.episodeNumber = :en", { en: q.episodeNumber });
				matched = await qb.getOne();
				if (matched) {
					matchMethod = `provider:${provider}`;
					break;
				}
			}

			// 2. Fallback to normalized title + year + type when external IDs are absent
			if (!matched && q.title && q.year != null) {
				const candidates = await repo.find({
					where: { type: q.type, year: q.year, isPlaceholder: false },
					take: 20,
				});
				const targetNorm = normalizeTitle(q.title);
				matched =
					candidates.find(
						(c) =>
							(perm.sharedLibraryIds.length === 0 || perm.sharedLibraryIds.includes(c.libraryId)) &&
							normalizeTitle(c.title) === targetNorm,
					) ?? null;
				if (matched) matchMethod = "title_year";
			}

			if (!matched) {
				results.push({ queryIndex: i, matchedItemId: null, matchMethod: null, title: null, year: null, available: null });
				continue;
			}

			const imgs = Array.isArray(matched.images) ? matched.images : [];
			const imageTypes = policy.allowImages
				? [...new Set(imgs.map((img) => String((img as { type?: string }).type ?? "")).filter(Boolean))]
				: [];
			const segCount = policy.allowSegments
				? await this.dataSource.getRepository(MediaSegment).count({ where: { itemId: matched.id } })
				: 0;

			results.push({
				queryIndex: i,
				matchedItemId: matched.id,
				matchMethod,
				title: matched.title,
				year: matched.year,
				available: {
					descriptions: policy.allowDescriptions && Boolean(matched.metadata?.overview || matched.metadata?.genres),
					images: imageTypes,
					themes: policy.allowThemes && (await this.hasLocalTheme(matched)),
					trickplay: policy.allowTrickplay && (await this.hasLocalTrickplay(matched)),
					segments: policy.allowSegments && segCount > 0,
				},
			});
		}

		return { matches: results };
	}

	async getMetadataBundleForBuddy(buddy: BuddyServer, itemId: string) {
		const { perm, policy } = await this.requireMetadataPermission(buddy);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item || (perm.sharedLibraryIds.length > 0 && !perm.sharedLibraryIds.includes(item.libraryId))) {
			throw new NotFound("Media item not found.");
		}
		const segments = policy.allowSegments
			? await this.dataSource.getRepository(MediaSegment).findBy({ itemId: item.id })
			: [];
		const images = policy.allowImages && Array.isArray(item.images)
			? item.images.map((img, idx) => ({
					index: idx,
					type: (img as { type?: string }).type ?? "poster",
					width: (img as { width?: number }).width ?? null,
					height: (img as { height?: number }).height ?? null,
					blurhash: (img as { blurhash?: string }).blurhash ?? null,
				}))
			: [];

		return {
			itemId: item.id,
			type: item.type,
			title: item.title,
			year: item.year,
			providerIds: item.providerIds,
			metadata: policy.allowDescriptions ? item.metadata : null,
			images,
			segments: segments.map((s) => ({
				type: s.type,
				startMs: s.startMs,
				endMs: s.endMs,
				source: s.source,
			})),
			hasTheme: policy.allowThemes && (await this.hasLocalTheme(item)),
			hasTrickplay: policy.allowTrickplay && (await this.hasLocalTrickplay(item)),
		};
	}

	async getSupplementalAssetForBuddy(buddy: BuddyServer, itemId: string, kind: "theme" | "trickplay", assetPath = "index.json") {
		const { perm, policy } = await this.requireMetadataPermission(buddy);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item || (perm.sharedLibraryIds.length > 0 && !perm.sharedLibraryIds.includes(item.libraryId))) {
			throw new NotFound("Media item not found.");
		}
		if (kind === "theme") {
			if (!policy.allowThemes) throw new Forbidden("Theme sharing is disabled.");
			const filePath = join(this.getLibraryCacheRoot(), mediaCacheKey(item), "theme.mp3");
			try {
				return { data: await readFile(filePath), contentType: "audio/mpeg" };
			} catch {
				throw new NotFound("Theme audio not found.");
			}
		}

		if (!policy.allowTrickplay) throw new Forbidden("Trickplay sharing is disabled.");
		const clean = assetPath.replace(/^\/+/, "");
		if (!clean || clean.includes("..") || !/^[a-zA-Z0-9._/-]+$/.test(clean)) {
			throw new BadRequest("Invalid trickplay asset path.");
		}
		const trickplayRoot = resolve(this.getLibraryCacheRoot(), mediaCacheKey(item), "trickplay");
		const fullPath = resolve(trickplayRoot, clean);
		if (!fullPath.startsWith(trickplayRoot)) {
			throw new BadRequest("Invalid trickplay asset path.");
		}
		try {
			const data = await readFile(fullPath);
			const contentType = clean.endsWith(".json") ? "application/json" : clean.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "image/jpeg";
			return { data, contentType };
		} catch {
			throw new NotFound("Trickplay asset not found.");
		}
	}

	// --- Local Admin Enrichment ---

	async syncMissingMetadataForItem(actorUserId: string, localItemId: string, req: MetadataSyncRequest) {
		const repo = this.dataSource.getRepository(MediaItem);
		const localItem = await repo.findOneBy({ id: localItemId, isPlaceholder: false });
		if (!localItem) throw new NotFound("Local media item not found.");

		const buddy = req.buddyServerId
			? await this.dataSource.getRepository(BuddyServer).findOneBy({ id: req.buddyServerId, status: "connected" })
			: (await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" }))[0];
		if (!buddy) throw new NotFound("No connected Buddy server available.");

		let remoteItemId = req.remoteItemId;
		if (!remoteItemId) {
			const matchRes = await this.httpClient.postJson<{ matches: Array<{ matchedItemId: string | null }> }>(
				buddy.advertisedEndpoint,
				"/api/federation/v1/metadata/match",
				{
					queries: [
						{
							type: localItem.type,
							providerIds: localItem.providerIds,
							title: localItem.title,
							year: localItem.year,
							seasonNumber: localItem.seasonNumber,
							episodeNumber: localItem.episodeNumber,
						},
					],
				},
				{ signed: true },
			);
			remoteItemId = matchRes.data?.matches?.[0]?.matchedItemId ?? undefined;
		}
		if (!remoteItemId) {
			throw new NotFound("No matching media item found on the Buddy server.");
		}

		const bundleRes = await this.httpClient.getJson<{
			itemId: string;
			metadata: Record<string, unknown> | null;
			images: Array<{ index: number; type: string; width: number | null; height: number | null; blurhash: string | null }>;
			segments: Array<{ type: string; startMs: number; endMs: number; source: string }>;
			hasTheme: boolean;
			hasTrickplay: boolean;
		}>(buddy.advertisedEndpoint, `/api/federation/v1/metadata/items/${encodeURIComponent(remoteItemId)}`, { signed: true });

		if (bundleRes.status < 200 || bundleRes.status >= 300 || !bundleRes.data) {
			throw new BadRequest("Buddy server declined metadata exchange.");
		}

		const bundle = bundleRes.data;
		const wanted = new Set(req.fields ?? ["descriptions", "images", "themes", "trickplay", "segments"]);
		const edited = new Set(localItem.editedFields ?? []);
		const provenance = { ...(localItem.metadataProvenance ?? {}) };
		const nowIso = new Date().toISOString();
		const updatedFields: string[] = [];

		// 1. Merge missing description/metadata fields without overwriting editedFields
		if (wanted.has("descriptions") && bundle.metadata) {
			const currentMeta = { ...(localItem.metadata ?? {}) } as Record<string, unknown>;
			for (const field of ["overview", "tagline", "contentRating", "genres", "studios", "cast", "crew", "ratings"] as const) {
				if (!req.force && edited.has(field)) continue;
				const hasLocal = currentMeta[field] !== undefined && currentMeta[field] !== null && (!Array.isArray(currentMeta[field]) || (currentMeta[field] as unknown[]).length > 0);
				if ((!hasLocal || req.force) && bundle.metadata[field] !== undefined) {
					currentMeta[field] = bundle.metadata[field];
					provenance[field] = { sourceServerId: buddy.remoteServerId, sourceItemId: bundle.itemId, syncedAt: nowIso };
					updatedFields.push(field);
				}
			}
			localItem.metadata = currentMeta as MediaItem["metadata"];
		}

		// 2. Pull missing image types (poster, backdrop, logo)
		if (wanted.has("images") && bundle.images.length > 0) {
			const existingImages = Array.isArray(localItem.images) ? [...localItem.images] : [];
			const existingTypes = new Set(existingImages.map((img) => String((img as { type?: string }).type ?? "")));
			for (const img of bundle.images) {
				if (!req.force && existingTypes.has(img.type)) continue;
				if (!req.force && edited.has(`image:${img.type}`)) continue;
				try {
					const imgRes = await this.httpClient.getBuffer(
						buddy.advertisedEndpoint,
						`/api/federation/v1/items/${encodeURIComponent(bundle.itemId)}/images/${img.index}`,
						{ signed: true },
					);
					if (imgRes.status >= 200 && imgRes.status < 300 && imgRes.data.length > 0) {
						const imgType = detectAvatarType(imgRes.data) ?? { extension: "jpg", mime: "image/jpeg" };
						const storedPath = await saveUpload(localItem.rootId ?? localItem.id, localItem.relativePath ?? `${localItem.id}`, localItem.id, imgRes.data, imgType);
						existingImages.push({
							type: img.type,
							path: storedPath,
							provider: "federated",
							width: img.width ?? undefined,
							height: img.height ?? undefined,
							blurhash: img.blurhash ?? undefined,
						});
						existingTypes.add(img.type);
						provenance[`image:${img.type}`] = { sourceServerId: buddy.remoteServerId, sourceItemId: bundle.itemId, syncedAt: nowIso };
						updatedFields.push(`image:${img.type}`);
					}
				} catch {
					// Skip failed individual asset cleanly
				}
			}
			localItem.images = existingImages;
		}

		// 3. Pull missing theme audio
		if (wanted.has("themes") && bundle.hasTheme && (!(await this.hasLocalTheme(localItem)) || req.force)) {
			try {
				const themeRes = await this.httpClient.getBuffer(
					buddy.advertisedEndpoint,
					`/api/federation/v1/metadata/items/${encodeURIComponent(bundle.itemId)}/theme`,
					{ signed: true },
				);
				if (themeRes.status >= 200 && themeRes.status < 300 && themeRes.data.length > 0) {
					const dir = join(this.getLibraryCacheRoot(), mediaCacheKey(localItem));
					await mkdir(dir, { recursive: true });
					await writeFile(join(dir, "theme.mp3"), themeRes.data);
					provenance.theme = { sourceServerId: buddy.remoteServerId, sourceItemId: bundle.itemId, syncedAt: nowIso };
					updatedFields.push("theme");
				}
			} catch {
				// Non-fatal
			}
		}

		// 4. Pull missing trickplay manifest
		if (wanted.has("trickplay") && bundle.hasTrickplay && (!(await this.hasLocalTrickplay(localItem)) || req.force)) {
			try {
				const tpRes = await this.httpClient.getBuffer(
					buddy.advertisedEndpoint,
					`/api/federation/v1/metadata/items/${encodeURIComponent(bundle.itemId)}/trickplay/index.json`,
					{ signed: true },
				);
				if (tpRes.status >= 200 && tpRes.status < 300 && tpRes.data.length > 0) {
					const dir = join(this.getLibraryCacheRoot(), mediaCacheKey(localItem), "trickplay");
					await mkdir(dir, { recursive: true });
					await writeFile(join(dir, "index.json"), tpRes.data);
					provenance.trickplay = { sourceServerId: buddy.remoteServerId, sourceItemId: bundle.itemId, syncedAt: nowIso };
					updatedFields.push("trickplay");
				}
			} catch {
				// Non-fatal
			}
		}

		localItem.metadataProvenance = provenance;
		await repo.save(localItem);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "metadata.synced",
			details: { localItemId: localItem.id, remoteItemId: bundle.itemId, updatedFields },
		});

		return { localItemId: localItem.id, remoteItemId: bundle.itemId, updatedFields };
	}
}
