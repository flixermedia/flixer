import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { MEDIA_ITEM_TYPES, MediaItem, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { MediaOrganizationSettings } from "../../entities/mediaOrganization.entity.js";
import { WatchProgress } from "../../entities/watchProgress.entity.js";
import { IndexerClient } from "../indexer/indexerClient.js";
import { UpdateMediaItemRequest } from "./adminMediaRequests.js";
import { computeBlurhash } from "./blurhash.js";
import { normalizeChapterTitle } from "./chapterTitles.js";
import { normalizeWidth, resizeImage } from "./mediaImageResizer.js";
import { dataPath } from "../../config/dataPath.js";
import { deleteUpload, detectImageType, MANUAL_PROVIDER, MAX_MEDIA_IMAGE_BYTES, mimeForUpload, readUpload, saveUpload, UPLOAD_PREFIX, uploadFilename } from "./mediaImageStorage.js";

const MEDIA_IMAGE_TYPES = ["poster", "backdrop", "logo", "banner", "thumb", "disc", "back"] as const;
const MAX_IMAGES_PER_ITEM = 60;
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_PROVIDER_ID_LENGTH = 256;

interface StoredImage {
	type?: unknown;
	path?: unknown;
	url?: unknown;
	provider?: unknown;
	width?: unknown;
	height?: unknown;
	language?: unknown;
	blurhash?: unknown;
}

export interface MediaItemImage {
	index: number;
	type: string;
	provider: string;
	width: number | null;
	height: number | null;
	language: string | null;
	blurhash: string | null;
	/** Whether the file has been downloaded; remote candidates have not. */
	available: boolean;
	/** Uploaded by an admin, so it can be removed and survives rescans. */
	manual: boolean;
	/** Local file location on disk, if downloaded or stored alongside the media. */
	path: string | null;
}

function providerIdField(provider: string): string {
	return `providerId:${provider}`;
}

function toImage(raw: unknown, index: number): MediaItemImage {

	const image = (raw ?? {}) as StoredImage;
	const upload = uploadFilename(image.path);
	const localPath = upload
		? dataPath("cache", "library", upload)
		: typeof image.path === "string" && image.path.length > 0
			? image.path
			: null;
	return {
		index,
		type: typeof image.type === "string" ? image.type : "poster",
		provider: typeof image.provider === "string" ? image.provider : "",
		width: typeof image.width === "number" ? image.width : null,
		height: typeof image.height === "number" ? image.height : null,
		language: typeof image.language === "string" && image.language ? image.language : null,
		blurhash: typeof image.blurhash === "string" && image.blurhash ? image.blurhash : null,
		available: typeof image.path === "string" && image.path.length > 0,
		manual: image.provider === MANUAL_PROVIDER && upload !== null,
		path: localPath,
	};

}

function posterIndex(images: unknown[] | null | undefined): number | null {

	const list = (images ?? []).map(toImage);
	return list.find((image) => image.type === "poster" && image.available)?.index ?? null;

}

function manualPosterIndex(images: unknown[] | null | undefined): number | null {

	const list = (images ?? []).map(toImage);
	return list.find((image) => image.type === "poster" && image.available && image.manual)?.index ?? null;

}

function episodeArtworkIndex(images: unknown[] | null | undefined): number | null {

	const list = (images ?? []).map(toImage);
	return list.find((image) => image.type === "poster" && image.available && image.manual)?.index ?? list.find((image) => image.type === "poster" && image.available)?.index ?? list.find((image) => image.type === "thumb" && image.available)?.index ?? null;

}

interface MediaItemQuery {
	libraryId?: string;
	type?: string;
	parentId?: string;
	search?: string;
	reviewOnly?: boolean;
	page?: number;
	size?: number;
}

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const POPULAR_ITEMS_PER_SECTION = 13;
// RAW SQL: shared predicate: correlated EXISTS subqueries over child items
const REVIEW_QUEUE_PREDICATE = `(item.match_confidence IN ('low', 'unidentified', 'unknown')
	OR EXISTS (
		SELECT 1 FROM media_items child
		WHERE child.parent_id = item.id AND child.is_placeholder = false
			AND child.match_confidence IN ('low', 'unidentified', 'unknown')
	)
	OR EXISTS (
		SELECT 1 FROM media_items branch
		JOIN media_items leaf ON leaf.parent_id = branch.id
		WHERE branch.parent_id = item.id AND branch.is_placeholder = false AND leaf.is_placeholder = false
			AND leaf.match_confidence IN ('low', 'unidentified', 'unknown')
	))`;
const MEDIA_CATEGORIES = {
	movies: ["movie", "video"],
	tvShows: ["series"],
	music: ["album"],
} as const satisfies Record<string, readonly MediaItemType[]>;
type MediaCategory = keyof typeof MEDIA_CATEGORIES;
type MediaCategoryCounts = Record<MediaCategory, number>;
type MediaItemListFields = Pick<MediaItem, "id" | "libraryId" | "parentId" | "type" | "title" | "year" | "seasonNumber" | "episodeNumber" | "path" | "providerIds" | "matchConfidence" | "matchEvidence" | "sizeBytes" | "editedFields" | "images" | "updatedAt">;
/** Which request field maps to which item field, for tracking admin edits. */
const EDITABLE = ["title", "sortTitle", "year", "seasonNumber", "episodeNumber", "episodeEndNumber"] as const;

/** Browsing and correcting the items flixer-indexer has saved. */
@Injectable()
export class AdminMediaService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly indexer: IndexerClient,
	) {}

	async list(query: MediaItemQuery) {
		const page = Math.max(1, Math.floor(query.page ?? 1));
		const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(query.size ?? DEFAULT_PAGE_SIZE)));
		const search = query.search?.trim();
		if (!query.libraryId && !query.type && !query.parentId && !search && !query.reviewOnly) {
			return this.popularOverview();
		}

		const builder = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").leftJoin("media_items", "parent", "parent.id = item.parent_id").addSelect("parent.title", "parentTitle").where("item.is_placeholder = false");
		if (query.reviewOnly) {
			builder.andWhere(REVIEW_QUEUE_PREDICATE);
		}

		if (query.libraryId) {
			builder.andWhere("item.library_id = :libraryId", { libraryId: query.libraryId });
		}
		if (query.type) {
			if (Object.hasOwn(MEDIA_CATEGORIES, query.type)) {
				builder.andWhere("item.type IN (:...types)", { types: MEDIA_CATEGORIES[query.type as MediaCategory] });
			} else if ((MEDIA_ITEM_TYPES as readonly string[]).includes(query.type)) {
				builder.andWhere("item.type = :type", { type: query.type });
			} else {
				throw new BadRequest(`type must be one of ${MEDIA_ITEM_TYPES.join(", ")}.`);
			}
		}
		if (query.parentId) {
			builder.andWhere("item.parent_id = :parentId", { parentId: query.parentId });
		}
		// Browsing a whole library shows top-level items; children are browsed through their parent.
		if (!query.parentId && !query.type && !search) {
			builder.andWhere("item.parent_id IS NULL");
		}
		if (search) {
			const escaped = search.replace(/[\\%_]/g, "\\$&");
			builder.andWhere("(item.title ILIKE :search OR item.path ILIKE :search)", { search: `%${escaped}%` });
		}

		const total = await builder.getCount();
		const { entities, raw } = await builder
			.orderBy("COALESCE(item.sort_title, item.title)", "ASC")
			.addOrderBy("item.season_number", "ASC", "NULLS LAST")
			.addOrderBy("item.episode_number", "ASC", "NULLS LAST")
			.offset((page - 1) * size)
			.limit(size)
			.getRawAndEntities();

		const items = entities.map((item, index) => ({
			...this.toListItem(item),
			parentTitle: (raw[index]?.parentTitle as string | null) ?? null,
		}));
		const categoryCounts = search ? await this.searchCategoryCounts(query, search) : await this.globalCategoryCounts(query.reviewOnly);
		return { items, total, page, size, categoryCounts };
	}

	private async globalCategoryCounts(reviewOnly = false): Promise<MediaCategoryCounts> {
		const counts = Object.fromEntries(Object.keys(MEDIA_CATEGORIES).map((category) => [category, 0])) as MediaCategoryCounts;
		const query = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").select("CASE WHEN item.type IN ('movie', 'video') THEN 'movies' WHEN item.type = 'series' THEN 'tvShows' ELSE 'music' END", "category").addSelect("COUNT(*)::int", "count").where("item.isPlaceholder = false").andWhere("item.parentId IS NULL").andWhere("item.type IN ('movie', 'video', 'series', 'album')");
		if (reviewOnly) query.andWhere(REVIEW_QUEUE_PREDICATE);
		const rows = await query.groupBy("category").getRawMany<{ category: MediaCategory; count: number }>();
		for (const row of rows) counts[row.category] = Number(row.count);
		return counts;
	}

	private async searchCategoryCounts(query: MediaItemQuery, search: string): Promise<MediaCategoryCounts> {
		const builder = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").select("CASE WHEN item.type IN ('movie', 'video') THEN 'movies' WHEN item.type IN ('series', 'season', 'episode') THEN 'tvShows' ELSE 'music' END", "category").addSelect("COUNT(*)", "count").where("item.is_placeholder = false");
		if (query.libraryId) builder.andWhere("item.library_id = :libraryId", { libraryId: query.libraryId });
		if (query.type) {
			if (Object.hasOwn(MEDIA_CATEGORIES, query.type)) {
				builder.andWhere("item.type IN (:...types)", { types: MEDIA_CATEGORIES[query.type as MediaCategory] });
			} else {
				builder.andWhere("item.type = :type", { type: query.type });
			}
		}
		if (query.parentId) builder.andWhere("item.parent_id = :parentId", { parentId: query.parentId });
		if (query.reviewOnly) builder.andWhere(REVIEW_QUEUE_PREDICATE);
		const escaped = search.replace(/[\\%_]/g, "\\$&");
		builder.andWhere("(item.title ILIKE :search OR item.path ILIKE :search)", { search: `%${escaped}%` });

		const counts = Object.fromEntries(Object.keys(MEDIA_CATEGORIES).map((category) => [category, 0])) as MediaCategoryCounts;
		const rows = await builder.groupBy("category").getRawMany<{ category: MediaCategory; count: string }>();
		for (const row of rows) counts[row.category] = Number(row.count);
		return counts;
	}

	private async popularOverview() {
		const watcherCounts = this.dataSource.getRepository(WatchProgress).createQueryBuilder("progress").select("progress.itemId", "item_id").addSelect("COUNT(*)", "watcher_count").groupBy("progress.itemId");
		const candidates = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").leftJoin("watcher_counts", "watcher", "watcher.item_id = item.id").select("item.id", "id").addSelect("CASE WHEN item.type IN ('movie', 'video') THEN 'movies' WHEN item.type = 'series' THEN 'tvShows' ELSE 'music' END", "section").addSelect("COALESCE(watcher.watcher_count, 0)", "watcher_count").addSelect("COALESCE(item.sortTitle, item.title)", "sort_title").where("item.isPlaceholder = false").andWhere("item.parentId IS NULL").andWhere("item.type IN ('movie', 'video', 'series', 'album')");
		const rankedItems = this.dataSource.createQueryBuilder().select("candidate.id", "id").addSelect("candidate.section", "section").addSelect("ROW_NUMBER() OVER (PARTITION BY candidate.section ORDER BY candidate.watcher_count DESC, candidate.sort_title ASC, candidate.id ASC)", "section_rank").addSelect("COUNT(*) OVER (PARTITION BY candidate.section)", "section_total").addSelect("COUNT(*) OVER ()", "total").from("candidates", "candidate");
		const rows = await this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.addCommonTableExpression(watcherCounts, "watcher_counts")
			.addCommonTableExpression(candidates, "candidates")
			.addCommonTableExpression(rankedItems, "ranked_items")
			.innerJoin("ranked_items", "ranked", "ranked.id = item.id")
			.leftJoin(MediaItem, "parent", "parent.id = item.parentId")
			.select("item.id", "id")
			.addSelect("item.libraryId", "libraryId")
			.addSelect("item.parentId", "parentId")
			.addSelect("item.type", "type")
			.addSelect("item.title", "title")
			.addSelect("item.year", "year")
			.addSelect("item.seasonNumber", "seasonNumber")
			.addSelect("item.episodeNumber", "episodeNumber")
			.addSelect("item.path", "path")
			.addSelect("item.providerIds", "providerIds")
			.addSelect("item.matchConfidence", "matchConfidence")
			.addSelect("item.matchEvidence", "matchEvidence")
			.addSelect("item.sizeBytes", "sizeBytes")
			.addSelect("item.editedFields", "editedFields")
			.addSelect("item.images", "images")
			.addSelect("item.updatedAt", "updatedAt")
			.addSelect("parent.title", "parentTitle")
			.addSelect("ranked.total", "total")
			.addSelect("ranked.section", "section")
			.addSelect("ranked.section_total", "sectionTotal")
			.where("ranked.section_rank <= :limit", { limit: POPULAR_ITEMS_PER_SECTION })
			.orderBy("ranked.section", "ASC")
			.addOrderBy("ranked.section_rank", "ASC")
			.getRawMany<{
				id: string;
				libraryId: string;
				parentId: string | null;
				type: MediaItemType;
				title: string;
				year: number | null;
				seasonNumber: number | null;
				episodeNumber: number | null;
				path: string;
				providerIds: Record<string, string>;
				matchConfidence: MediaItem["matchConfidence"];
				matchEvidence: string;
				sizeBytes: string | number | null;
				editedFields: string[];
				images: unknown[];
				updatedAt: Date;
				parentTitle: string | null;
				total: string | number;
				section: MediaCategory;
				sectionTotal: string | number;
			}>();

		const categoryCounts: MediaCategoryCounts = { movies: 0, tvShows: 0, music: 0 };
		for (const row of rows) categoryCounts[row.section] = Number(row.sectionTotal);
		return {
			items: rows.map((row) => ({
				...this.toListItem({
					...row,
					sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
				}),
				parentTitle: row.parentTitle,
			})),
			total: Number(rows[0]?.total ?? 0),
			page: 1,
			size: POPULAR_ITEMS_PER_SECTION,
			categoryCounts,
		};
	}

	async get(id: string) {
		const item = await this.find(id);
		const parent = item.parentId ? await this.dataSource.getRepository(MediaItem).findOneBy({ id: item.parentId }) : null;
		const childCount = await this.dataSource.getRepository(MediaItem).countBy({ parentId: item.id });
		const { images, ...rest } = item;
		return {
			...rest,
			images: (images ?? []).map(toImage),
			parent: parent ? { id: parent.id, title: parent.title, type: parent.type } : null,
			childCount,
		};
	}

	async matchConflicts(id: string): Promise<Array<{ id: string; title: string; path: string; providers: string[] }>> {
		const item = await this.find(id);
		if (!["movie", "series"].includes(item.type)) return [];
		// RAW SQL: LATERAL jsonb_each_text join with array_agg
		return this.dataSource.query(
			`SELECT other.id, other.title, other.path, array_agg(ids.key ORDER BY ids.key) AS providers
			 FROM media_items other
			 CROSS JOIN LATERAL jsonb_each_text($4::jsonb) ids
			 WHERE other.library_id = $1 AND other.type = $2 AND other.id <> $3
			   AND NOT other.is_placeholder AND ids.value <> ''
			   AND other.provider_ids ->> ids.key = ids.value
			 GROUP BY other.id, other.title, other.path
			 ORDER BY other.title, other.path
			 LIMIT 50`,
			[item.libraryId, item.type, item.id, JSON.stringify(item.providerIds ?? {})],
		);
	}

	private readonly pendingBlurhashes = new Set<string>();

	/** The bytes of one of an item's images, read from flixer's own storage or fetched from the indexer. A width scales it down. */
	async image(id: string, index: number, width?: number): Promise<{ data: Buffer; mime: string }> {
		const item = await this.find(id);
		const stored = (item.images ?? [])[index] as StoredImage | undefined;
		if (!stored || typeof stored.path !== "string" || !stored.path) {
			throw new NotFound("Image not found.");
		}
		const path = stored.path;
		const result = await resizeImage(() => this.readImage(path), `${id}:${index}:${path}:${item.updatedAt.getTime()}`, normalizeWidth(width));
		if (typeof stored.blurhash !== "string" || !stored.blurhash) {
			void this.cacheImageBlurhash(id, index, path, result.data, result.mime);
		}
		return result;
	}

	private async cacheImageBlurhash(id: string, index: number, path: string, data: Buffer, mime: string): Promise<void> {
		const key = `${id}:${index}:${path}`;
		if (this.pendingBlurhashes.has(key)) return;
		this.pendingBlurhashes.add(key);
		try {
			const blurhash = await computeBlurhash(data, mime);
			if (!blurhash) return;
			const repository = this.dataSource.getRepository(MediaItem);
			const current = await repository.findOneBy({ id });
			if (!current || !Array.isArray(current.images)) return;
			const target = current.images[index] as StoredImage | undefined;
			if (!target || target.path !== path || (typeof target.blurhash === "string" && target.blurhash)) return;
			const updated = [...current.images];
			updated[index] = { ...target, blurhash };
			await repository.update({ id }, { images: updated as never });
		} catch {
			// Best-effort background cache; never fail image delivery.
		} finally {
			this.pendingBlurhashes.delete(key);
		}
	}

	private async readImage(path: string): Promise<{ data: Buffer; mime: string }> {
		const upload = uploadFilename(path);
		if (upload) {
			const data = await readUpload(upload);
			const mime = mimeForUpload(upload);
			if (!data || !mime) {
				throw new NotFound("Image not found.");
			}
			return { data, mime };
		}
		const { data, contentType } = await this.indexer.fetchImage(path);
		return { data, mime: contentType };
	}

	async addImage(id: string, type: string, buffer: Buffer | undefined) {
		if (!(MEDIA_IMAGE_TYPES as readonly string[]).includes(type)) {
			throw new BadRequest(`type must be one of ${MEDIA_IMAGE_TYPES.join(", ")}.`);
		}
		if (!buffer || buffer.length === 0) {
			throw new BadRequest("Choose an image file.");
		}
		if (buffer.length > MAX_MEDIA_IMAGE_BYTES) {
			throw new BadRequest("The image is too large.");
		}
		const detected = detectImageType(buffer);
		if (!detected) {
			throw new BadRequest("The file must be a PNG, JPEG, WebP or GIF image.");
		}
		const repository = this.dataSource.getRepository(MediaItem);
		const item = await this.find(id);
		if ((item.images ?? []).length >= MAX_IMAGES_PER_ITEM) {
			throw new BadRequest("This item has too many images.");
		}
		if (!item.rootId || !item.relativePath) {
			throw new BadRequest("This item has no stable library path for image storage.");
		}
		const filename = await saveUpload(item.rootId, item.relativePath, item.id, buffer, detected);
		const blurhash = await computeBlurhash(buffer, detected.mime);
		item.images = [...(item.images ?? []), { type, path: `${UPLOAD_PREFIX}${filename}`, provider: MANUAL_PROVIDER, ...(blurhash ? { blurhash } : {}) }];
		await repository.save(item);
		return this.get(id);
	}

	async removeImage(id: string, index: number) {
		const repository = this.dataSource.getRepository(MediaItem);
		const item = await this.find(id);
		const images = [...(item.images ?? [])];
		const filename = uploadFilename((images[index] as StoredImage | undefined)?.path);
		if (!filename) {
			throw new BadRequest("Only images you added can be removed.");
		}
		images.splice(index, 1);
		item.images = images;
		await repository.save(item);
		await deleteUpload(filename);
		return this.get(id);
	}

	async update(id: string, request: UpdateMediaItemRequest) {
		const repository = this.dataSource.getRepository(MediaItem);
		const item = await this.find(id);
		const previousProviderIds = { ...(item.providerIds ?? {}) };
		const edited = new Set(item.editedFields ?? []);

		if (request.title !== undefined) {
			if (request.title.trim().length === 0) {
				throw new BadRequest("The title cannot be empty.");
			}
			request.title = request.title.trim();
		}
		for (const field of EDITABLE) {
			const value = request[field];
			if (value !== undefined) {
				(item as unknown as Record<string, unknown>)[field] = typeof value === "string" && field === "sortTitle" && value.trim() === "" ? null : value;
				edited.add(field);
			}
		}
		if (request.overview !== undefined) {
			const { overview: _previous, ...rest } = item.metadata ?? {};
			item.metadata = request.overview === null || request.overview.trim() === "" ? rest : { ...rest, overview: request.overview };
			edited.add("overview");
		}
		if (request.episodeOrder !== undefined) {
			item.metadata = {
				...(item.metadata ?? {}),
				episodeOrder: request.episodeOrder,
			};
			edited.add("episodeOrder");
		}
		if (request.chapters !== undefined) {
			const durationMs = Number(item.technical?.duration) * 1000;
			const chapters = request.chapters
				.map((chapter) => ({
					title: chapter.title.trim(),
					startMs: chapter.startMs,
					endMs: chapter.endMs,
				}))
				.sort((left, right) => left.startMs - right.startMs);
			if (chapters.some((chapter) => !chapter.title || chapter.startMs < 0 || chapter.endMs <= chapter.startMs || (Number.isFinite(durationMs) && durationMs > 0 && chapter.endMs > durationMs))) {
				throw new BadRequest("Each chapter needs a title and a valid range within the media duration.");
			}
			for (let index = 1; index < chapters.length; index++) {
				if (chapters[index]!.startMs < chapters[index - 1]!.endMs) {
					throw new BadRequest("Chapter ranges cannot overlap.");
				}
			}
			item.metadata = {
				...(item.metadata ?? {}),
				adminChapters: chapters.map((chapter, index) => ({
					title: normalizeChapterTitle(chapter.title, index + 1),
					start: chapter.startMs / 1000,
					end: chapter.endMs / 1000,
				})),
			};
			edited.add("chapters");
		}
		if (request.providerIds !== undefined) {
			if (typeof request.providerIds !== "object" || request.providerIds === null || Array.isArray(request.providerIds)) {
				throw new BadRequest("providerIds must be an object of provider names and text IDs.");
			}
			item.providerIds = { ...(item.providerIds ?? {}) };
			for (const [rawProvider, rawValue] of Object.entries(request.providerIds)) {
				const provider = rawProvider.trim().toLowerCase();
				if (!PROVIDER_ID_PATTERN.test(provider)) {
					throw new BadRequest(`"${rawProvider}" is not a valid provider name.`);
				}
				if (rawValue !== null && (typeof rawValue !== "string" || rawValue.length > MAX_PROVIDER_ID_LENGTH)) {
					throw new BadRequest(`The "${provider}" ID must be text up to ${MAX_PROVIDER_ID_LENGTH} characters, or null.`);
				}
				const value = typeof rawValue === "string" ? rawValue.trim() : "";
				if (value) {
					item.providerIds[provider] = value;
					edited.add(providerIdField(provider));
				} else {
					delete item.providerIds[provider];
					edited.delete(providerIdField(provider));
				}
			}
		}

		item.editedFields = [...edited];
		await repository.save(item);
		let nfoWriteFailed = false;
		const nfoRelevantChange = request.title !== undefined || request.sortTitle !== undefined || request.year !== undefined || request.seasonNumber !== undefined || request.episodeNumber !== undefined || request.episodeEndNumber !== undefined || request.overview !== undefined || request.providerIds !== undefined;
		if (nfoRelevantChange && !item.isPlaceholder && item.path && ["movie", "video", "series", "season", "episode", "album"].includes(item.type)) {
			try {
				const writeSettings = await this.dataSource.getRepository(MediaOrganizationSettings).findOneBy({ libraryId: item.libraryId });
				if (writeSettings?.nfoWritesEnabled) {
					const metadata = item.metadata ?? {};
					const text = (value: unknown) => (typeof value === "string" ? value : "");
					const fields: Record<string, string> = {
						title: item.title,
						originaltitle: text(metadata.originalTitle),
						sorttitle: item.sortTitle ?? "",
						year: item.year ? String(item.year) : "",
						plot: text(metadata.overview),
						premiered: text(metadata.premiereDate),
					};
					if (item.seasonNumber !== null && item.seasonNumber !== undefined) fields.season = String(item.seasonNumber);
					if (item.episodeNumber !== null && item.episodeNumber !== undefined) fields.episode = String(item.episodeNumber);
					await this.indexer.request("POST", "/internal/nfo/write", {
						body: {
							libraryId: item.libraryId,
							itemType: item.type,
							path: item.path,
							fields,
							providerIds: item.providerIds ?? {},
							clearProviderIds: Object.keys(previousProviderIds).filter((provider) => !Object.hasOwn(item.providerIds ?? {}, provider)),
						},
					});
					if (!item.nfoPresent) {
						item.nfoPresent = true;
						await repository.save(item);
					}
				}
			} catch {
				nfoWriteFailed = true;
			}
		}
		const updated = await this.get(id);
		return nfoWriteFailed ? { ...updated, nfoWriteFailed: true } : updated;
	}

	/** Queues a forced re-index of the item; a series, season or album also re-indexes everything beneath it. */
	async refresh(id: string, priority = false): Promise<{ queued: boolean; alreadyQueued: boolean }> {
		const item = await this.find(id);
		if (item.isPlaceholder || !item.path) {
			throw new BadRequest("This item has no files on disk to rescan.");
		}
		const series = item.type === "season" || item.type === "episode" ? await this.findSeriesParent(item) : null;
		const episodeOrderRaw = item.type === "series" ? item.metadata?.episodeOrder : series?.metadata?.episodeOrder;
		const episodeOrder = typeof episodeOrderRaw === "string" && ["aired", "dvd", "absolute"].includes(episodeOrderRaw) ? episodeOrderRaw : undefined;
		return this.indexer.request("POST", "/internal/refresh", {
			body: {
				libraryId: item.libraryId,
				path: item.path,
				itemType: item.type,
				priority,
				providerIds: item.providerIds ?? {},
				...(series ? { seriesProviderIds: series.providerIds ?? {} } : {}),
				...(episodeOrder ? { episodeOrder } : {}),
			},
		});
	}

	private async findSeriesParent(item: MediaItem): Promise<MediaItem | null> {
		const repository = this.dataSource.getRepository(MediaItem);
		let parentId = item.parentId;
		while (parentId) {
			const parent = await repository.findOneBy({ id: parentId });
			if (!parent) return null;
			if (parent.type === "series") return parent;
			parentId = parent.parentId;
		}
		return null;
	}

	/** Removes the item and everything under it. A later scan will add it back if the files still exist. */
	async remove(id: string): Promise<void> {
		const repository = this.dataSource.getRepository(MediaItem);
		const item = await this.find(id);
		const result = await repository.delete({ id });
		if (!result.affected) {
			throw new NotFound("Media item not found.");
		}
		for (const image of item.images ?? []) {
			await deleteUpload(uploadFilename((image as StoredImage).path));
		}
	}

	private async find(id: string): Promise<MediaItem> {
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id });
		if (!item) {
			throw new NotFound("Media item not found.");
		}
		return item;
	}

	private toListItem(item: MediaItemListFields) {
		return {
			id: item.id,
			libraryId: item.libraryId,
			parentId: item.parentId,
			type: item.type as MediaItemType,
			title: item.title,
			year: item.year,
			seasonNumber: item.seasonNumber,
			episodeNumber: item.episodeNumber,
			path: item.path,
			providerIds: item.providerIds,
			matchConfidence: item.matchConfidence,
			matchEvidence: item.matchEvidence,
			sizeBytes: item.sizeBytes,
			edited: (item.editedFields ?? []).length > 0,
			poster: item.type === "track" ? manualPosterIndex(item.images) : item.type === "episode" ? episodeArtworkIndex(item.images) : posterIndex(item.images),
			updatedAt: item.updatedAt,
		};
	}
}
