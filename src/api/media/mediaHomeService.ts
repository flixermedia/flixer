import { parseMediaChapters } from "./segmentLogic.js";
import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound, ServiceUnavailable } from "@tsed/exceptions";
import { DataSource, In, type SelectQueryBuilder } from "typeorm";
import { CloudEntitlementService } from "../cloud/cloudEntitlementService.js";
import { MediaAccessService, type AccessPolicy } from "../access/mediaAccessService.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { rlsRepo } from "../../datasources/rlsContext.js";
import { MediaCredit, personIdOf } from "../../entities/mediaCredit.entity.js";
import { MediaItem, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { MediaPopularity } from "../../entities/mediaPopularity.entity.js";
import { popularityOrderSql } from "./popularMediaService.js";
import { MediaLibrary } from "../../entities/mediaLibrary.entity.js";
import { MediaSearchLyrics } from "../../entities/mediaSearch.entity.js";
import { PersonProfile, type PersonExternalCredit } from "../../entities/personProfile.entity.js";
import { classifyLyricsStatus, readCachedTrackLyrics, type LyricsStatus } from "./lyricsHelpers.js";
import { WatchProgress } from "../../entities/watchProgress.entity.js";
import { IndexerClient } from "../indexer/indexerClient.js";
import { ThemesService } from "../themes/themesService.js";
import { MediaSearchService } from "./mediaSearchService.js";
import { normalizeWidth, resizeImage } from "./mediaImageResizer.js";
import { readLocalPersonImage } from "./mediaImageStorage.js";
import { allowedPersonImage, fetchPersonImage } from "./personImages.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";
import { RemoteMediaLibrary } from "../../entities/remoteMediaLibrary.entity.js";
import { findMatchingBuddySources, findRemoteItemsByParent, loadRemoteItemsByTypes, mergeCardsWithRemoteItems, remoteImageBlurhash, remoteImageIndex, type MediaSourceOption } from "../buddies/buddyCatalogueMerge.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_REFRESH_MS = 180 * 24 * 60 * 60 * 1000;
const PROFILE_RETRY_MS = 14 * 24 * 60 * 60 * 1000;
const PROFILE_LINK_PREFIXES = ["https://en.wikipedia.org/", "https://www.discogs.com/"];

export interface PersonProfileView {
	description: string | null;
	biography: string | null;
	source: string | null;
	sourceUrl: string | null;
	image?: string | null;
	externalCredits?: PersonExternalCredit[] | null;
	providerIds?: Record<string, string> | null;
}

function toProfileView(row: PersonProfile): PersonProfileView | null {
	return row.biography || row.description || row.image || row.externalCredits?.length || (row.providerIds && Object.keys(row.providerIds).length > 0)
		? {
			description: row.description,
			biography: row.biography,
			source: row.source,
			sourceUrl: row.sourceUrl,
			image: row.image,
			externalCredits: row.externalCredits ?? null,
			providerIds: row.providerIds ?? null,
		}
		: null;
}

const ROLE_ORDER = ["artist", "actor", "director", "writer", "producer", "composer"];
const FEATURED_COUNT = 5;
const ROW_SIZE = 20;
/** Item types that make up a library's top level; seasons, episodes and tracks sit beneath them. */
const TOP_LEVEL_TYPES: MediaItemType[] = ["movie", "series", "album", "book", "audiobook", "video"];
const NESTED_SEARCH_TYPES: MediaItemType[] = ["episode", "track"];
const SEARCH_TYPE_FAMILIES: Partial<Record<MediaItemType, MediaItemType[]>> = {
	series: ["series", "episode"],
	album: ["album", "track"],
	audiobook: ["audiobook", "track"],
};
const SEARCH_LIMIT = 60;
type MediaSearchEngine = "meilisearch" | "postgresql" | "none";

interface SearchFilters {
	type?: string;
	genre?: string;
	yearFrom?: number;
	yearTo?: number;
	sort?: string;
	unwatched?: boolean;
	includeChildren?: boolean;
	cast?: string;
	studio?: string;
	runtimeFrom?: number;
	runtimeTo?: number;
	hdr?: string;
	resolution?: number;
	audioLanguage?: string;
}

export function applyBrowseFilters(query: SelectQueryBuilder<MediaItem>, filters: SearchFilters): void {

	const cast = filters.cast?.trim().slice(0, 100);
	const studio = filters.studio?.trim().slice(0, 100);
	if (cast) {
		const pattern = `%${cast.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
		// RAW SQL: jsonb array EXISTS filter on cast
		query.andWhere(`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item.metadata -> 'cast') = 'array' THEN item.metadata -> 'cast' ELSE '[]'::jsonb END) person WHERE person ->> 'name' ILIKE :cast)`, { cast: pattern });
	}
	if (studio) {
		const pattern = `%${studio.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
		// RAW SQL: jsonb array EXISTS filter on studios
		query.andWhere(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(item.metadata -> 'studios') = 'array' THEN item.metadata -> 'studios' ELSE '[]'::jsonb END) studio WHERE studio ILIKE :studio)`, { studio: pattern });
	}
	const runtime = `COALESCE(CASE WHEN item.metadata ->> 'runtime' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (item.metadata ->> 'runtime')::numeric END, CASE WHEN item.technical ->> 'duration' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (item.technical ->> 'duration')::numeric / 60 END)`;
	if (Number.isFinite(filters.runtimeFrom) && (filters.runtimeFrom as number) >= 0) query.andWhere(`${runtime} >= :runtimeFrom`, { runtimeFrom: filters.runtimeFrom });
	if (Number.isFinite(filters.runtimeTo) && (filters.runtimeTo as number) >= 0) query.andWhere(`${runtime} <= :runtimeTo`, { runtimeTo: filters.runtimeTo });
	if (filters.hdr?.trim()) query.andWhere("lower(item.technical ->> 'hdr') = lower(:hdr)", { hdr: filters.hdr.trim().slice(0, 30) });
	if (Number.isInteger(filters.resolution) && (filters.resolution as number) > 0) {
		query.andWhere(`CASE WHEN item.technical ->> 'height' ~ '^[0-9]+$' THEN (item.technical ->> 'height')::integer >= :resolution ELSE false END`, { resolution: filters.resolution });
	}
	if (filters.audioLanguage?.trim()) {
		// RAW SQL: jsonb array EXISTS filter on audio languages
		query.andWhere(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(item.technical -> 'audioLanguages') = 'array' THEN item.technical -> 'audioLanguages' ELSE '[]'::jsonb END) language WHERE lower(language) = lower(:audioLanguage))`, { audioLanguage: filters.audioLanguage.trim().slice(0, 30) });
	}

}
const BROWSE_KINDS: Record<string, MediaItemType[]> = {
	movies: ["movie", "video"],
	tv: ["series"],
	music: ["album"],
	books: ["book", "audiobook"],
};

/** Hide audiobooks from Books lists when a companion book exists in the same folder or title. */
const AUDIOBOOK_WITHOUT_BOOK_SQL = `NOT (
	item.type = 'audiobook'
	AND EXISTS (
		SELECT 1 FROM media_items b
		WHERE b.library_id = item.library_id
			AND b.type = 'book'
			AND b.is_placeholder = false
			AND (
				item.path LIKE regexp_replace(b.path, '/[^/]+$', '') || '/%'
				OR (
					regexp_replace(b.path, '/[^/]+$', '') = regexp_replace(item.path, '/[^/]+$', '')
					AND lower(b.title) = lower(item.title)
				)
			)
	)
)`;

interface StoredImage {
	type?: unknown;
	path?: unknown;
	blurhash?: unknown;
}

/** Index of the first downloaded image of one of the given types, preferring earlier types in the list. */
function imageIndex(images: unknown[] | null | undefined, types: string[]): number | null {

	const list = (images ?? []) as StoredImage[];
	for (const type of types) {
		const index = list.findIndex((image) => image?.type === type && typeof image.path === "string" && image.path.length > 0);
		if (index >= 0) {
			return index;
		}
	}
	return null;

}

function imageBlurhash(images: unknown[] | null | undefined, types: string[]): string | null {

	const index = imageIndex(images, types);
	if (index === null) {
		return null;
	}
	const image = (images ?? [])[index] as StoredImage | undefined;
	return typeof image?.blurhash === "string" && image.blurhash ? image.blurhash : null;

}

function textOf(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

function stringsOf(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0) : [];
}

function runtimeOf(item: MediaItem): number | null {

	const minutes = Number(item.metadata?.runtime);
	if (Number.isFinite(minutes) && minutes > 0) {
		return Math.round(minutes);
	}
	const seconds = Number(item.technical?.duration);
	return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds / 60) : null;

}

/** Names, roles and whether a photo is available; the photo URL itself is never exposed. */
function peopleOf(value: unknown): Array<{ id: string; name: string; role: string | null; hasImage: boolean }> {

	if (!Array.isArray(value)) {
		return [];
	}
	return value
		.map((person) => person as { name?: unknown; role?: unknown; image?: unknown; fallbackImage?: unknown })
		.filter((person) => typeof person?.name === "string" && person.name.trim().length > 0)
		.slice(0, 20)
		.map((person) => ({
			id: personIdOf(person.name as string),
			name: person.name as string,
			role: textOf(person.role),
			hasImage: allowedPersonImage(person.image) !== null || allowedPersonImage(person.fallbackImage) !== null,
		}));

}

/** Crew with their department (director, writer, ...), one entry per person and department. */
function crewOf(value: unknown): Array<{ id: string; name: string; role: string; hasImage: boolean }> {

	if (!Array.isArray(value)) {
		return [];
	}
	const seen = new Set<string>();
	const crew: Array<{ id: string; name: string; role: string; hasImage: boolean }> = [];
	for (const entry of value) {
		const person = entry as { name?: unknown; type?: unknown; image?: unknown; fallbackImage?: unknown } | null;
		if (typeof person?.name !== "string" || !person.name.trim()) {
			continue;
		}
		const role = typeof person.type === "string" && person.type.trim() ? person.type.trim().toLowerCase() : "crew";
		if (!seen.has(`${person.name}|${role}`)) {
			seen.add(`${person.name}|${role}`);
			crew.push({
				id: personIdOf(person.name),
				name: person.name.trim(),
				role,
				hasImage: allowedPersonImage(person.image) !== null || allowedPersonImage(person.fallbackImage) !== null,
			});
		}
	}
	return crew.slice(0, 30);

}

export interface HomeCard {
	id: string;
	type: MediaItemType;
	title: string;
	year: number | null;
	searchContext?: string | null;
	/** Image indexes to request from /media/items/:id/images/:index, or null when none has been downloaded. */
	poster: number | null;
	backdrop: number | null;
	posterBlurhash?: string | null;
	backdropBlurhash?: string | null;
	logo?: number | null;
	updatedAt: Date;
	/** Set when the item is restricted for this user and the admin chose to show restricted media locked. */
	locked?: true;
	lockReason?: "library" | "rating" | "unrated" | "tags";
}

interface HomeFeatured extends HomeCard {
	tagline: string | null;
	overview: string | null;
	rating: string | null;
	runtimeMinutes: number | null;
}

export interface HomeLibrary {
	id: string;
	name: string;
	type: string;
	itemCount: number;
	/** A representative item whose artwork is shown for the library. */
	cover: { itemId: string; index: number; blurhash?: string | null; updatedAt: Date } | null;
}

export interface ContinueCard {
	id: string;
	type: MediaItemType;
	title: string;
	subtitle: string | null;
	/** The item whose image to show; episodes fall back to their series' artwork. */
	imageItemId: string;
	imageIndex: number | null;
	imageBlurhash?: string | null;
	imageUpdatedAt: Date;
	positionSeconds: number;
	progress: number;
	updatedAt: Date;
}

/** At or beyond this fraction of the runtime an item counts as finished. */
const COMPLETED_FRACTION = 0.92;
/** Watching less than this isn't worth resuming. */
const MIN_RESUME_SECONDS = 20;
const CONTINUE_TYPES: MediaItemType[] = ["movie", "episode", "video", "book", "audiobook"];
const CONTINUE_LIMIT = 20;

/** The content shown on the signed-in home page. */
@Injectable()
export class MediaHomeService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		@Inject(IndexerClient) private readonly indexer: IndexerClient,
		private readonly mediaSearch: MediaSearchService,
		private readonly access: MediaAccessService,
		private readonly themes?: ThemesService,
		private readonly cloudEntitlements?: CloudEntitlementService,
	) {}

	private readonly profileLookups = new Map<string, Promise<PersonProfile | null>>();

	async cardsByIds(ids: string[], policy?: AccessPolicy): Promise<HomeCard[]> {
		const orderedIds = [...new Set(ids.filter((id) => UUID_PATTERN.test(id)))];
		if (orderedIds.length === 0) {
			return [];
		}
		const items = await this.dataSource.getRepository(MediaItem).findBy({
			id: In(orderedIds),
			isPlaceholder: false,
		});
		const cards = new Map(items.map((item) => [item.id, this.toCard(item)]));
		const ordered = orderedIds.flatMap((id) => {
			const card = cards.get(id);
			return card ? [card] : [];
		});
		return policy ? this.access.shape(policy, ordered) : ordered;
	}

	async home(userId: string, policy: AccessPolicy) {
		const candidateLimit = ROW_SIZE * 2;
		const [libraries, movies, shows, albums, books, popularMovies, popularShows, popularAlbums, popularBooks, continueWatching, watchLaterRows, moviesRemote, showsRemote, albumsRemote, booksRemote] = await Promise.all([
			this.libraries(policy),
			this.latest(["movie"], candidateLimit, policy, userId),
			this.latest(["series"], candidateLimit, policy, userId),
			this.latest(["album"], candidateLimit, policy),
			this.latest(["book", "audiobook"], candidateLimit, policy, userId),
			this.popular(["movie"], candidateLimit, policy, userId),
			this.popular(["series"], candidateLimit, policy, userId),
			this.popular(["album"], candidateLimit, policy, userId),
			this.popular(["book", "audiobook"], candidateLimit, policy, userId, AUDIOBOOK_WITHOUT_BOOK_SQL),
			this.continueWatching(userId, policy),
			this.dataSource.query<Array<{ item_id: string }>>("SELECT item_id FROM watch_later_items WHERE user_id = $1", [userId]),
			loadRemoteItemsByTypes(this.dataSource, ["movie"], { limit: ROW_SIZE }),
			loadRemoteItemsByTypes(this.dataSource, ["series"], { limit: ROW_SIZE }),
			loadRemoteItemsByTypes(this.dataSource, ["album"], { limit: ROW_SIZE }),
			loadRemoteItemsByTypes(this.dataSource, ["book", "audiobook"], { limit: ROW_SIZE }),
		]);

		const featured = [...movies, ...shows]
			.filter((item) => item.backdrop !== null)
			.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
			.slice(0, FEATURED_COUNT)
			.map(({ raw, createdAt: _createdAt, ...card }) => ({ ...card, ...raw }));

		const toHomeCard = (r: RemoteMediaItem, buddyName: string) => ({
			id: r.id,
			type: r.type,
			title: r.title,
			year: r.year,
			poster: remoteImageIndex(r.images, ["poster"]),
			backdrop: remoteImageIndex(r.images, ["backdrop", "thumb"]),
			posterBlurhash: remoteImageBlurhash(r.images, ["poster"]),
			backdropBlurhash: remoteImageBlurhash(r.images, ["backdrop", "thumb"]),
			logo: remoteImageIndex(r.images, ["logo"]),
			updatedAt: r.remoteUpdatedAt,
			genres: Array.isArray(r.metadata?.genres) ? r.metadata.genres.filter((g): g is string => typeof g === "string") : [],
			overview: typeof r.metadata?.overview === "string" ? r.metadata.overview : null,
			runtimeMinutes: typeof r.metadata?.runtime === "number" ? r.metadata.runtime : null,
			rating: null,
			sources: [{ kind: "buddy" as const, label: buddyName, itemId: r.id, buddyServerId: r.buddyServerId, remoteItemId: r.remoteItemId }],
		});

		const seenHomeIds = new Set<string>(watchLaterRows.map((row) => row.item_id));
		const takeUnique = <T extends { id: string }>(list: T[]): T[] => {
			const out: T[] = [];
			for (const entry of list) {
				if (seenHomeIds.has(entry.id)) continue;
				seenHomeIds.add(entry.id);
				out.push(entry);
				if (out.length >= ROW_SIZE) break;
			}
			return out;
		};

		const mergeHomeRow = <T extends { id: string; type: MediaItemType; title: string; year: number | null; poster: number | null; imageVersion?: Date | null; updatedAt: Date }>(
			localRows: T[],
			remote: { items: RemoteMediaItem[]; buddyMap: Map<string, BuddyServer> },
		) => {
			const mappedLocal = localRows.map((c) => ({ ...c, imageVersion: c.updatedAt, genres: [] as string[], overview: null, runtimeMinutes: null, rating: null }));
			const merged = mergeCardsWithRemoteItems(mappedLocal, remote.items, remote.buddyMap);
			return takeUnique(merged).map((entry) => {
				if (entry.sources?.[0]?.kind === "buddy" && !("backdrop" in entry)) {
					const r = remote.items.find((x) => x.id === entry.id)!;
					return toHomeCard(r, entry.sources[0].label);
				}
				return entry;
			});
		};

		const mapPopularRow = (cards: HomeCard[]) =>
			takeUnique(cards).map((card) => ({ ...card, imageVersion: card.updatedAt, genres: [] as string[], overview: null, runtimeMinutes: null, rating: null }));

		// Popular rows are claimed before recent rows so each item appears at most once across home rows (continueWatching is exempt).
		const popularMoviesRow = mapPopularRow(popularMovies);
		const recentMoviesRow = mergeHomeRow(movies.map(({ raw: _raw, createdAt: _createdAt, ...card }) => card), moviesRemote);
		const popularShowsRow = mapPopularRow(popularShows);
		const recentShowsRow = mergeHomeRow(shows.map(({ raw: _raw, createdAt: _createdAt, ...card }) => card), showsRemote);
		const popularAlbumsRow = mapPopularRow(popularAlbums);
		const recentAlbumsRow = mergeHomeRow(albums.map(({ raw: _raw, createdAt: _createdAt, ...card }) => card), albumsRemote);
		const popularBooksRow = mapPopularRow(popularBooks);
		const recentBooksRow = mergeHomeRow(books.map(({ raw: _raw, createdAt: _createdAt, ...card }) => card), booksRemote);

		return {
			libraries,
			featured,
			continueWatching,
			recentMovies: recentMoviesRow,
			recentShows: recentShowsRow,
			recentAlbums: recentAlbumsRow,
			recentBooks: recentBooksRow,
			popularMovies: popularMoviesRow,
			popularShows: popularShowsRow,
			popularAlbums: popularAlbumsRow,
			popularBooks: popularBooksRow,
		};
	}

	async getProgress(userId: string, itemId: string) {
		const row = await rlsRepo(this.dataSource, WatchProgress).findOneBy({ userId, itemId });
		return {
			positionSeconds: row && !row.completed ? row.positionSeconds : 0,
			durationSeconds: row?.durationSeconds ?? 0,
			completed: row?.completed ?? false,
			locator: row && !row.completed ? (row.locator ?? null) : null,
		};
	}

	/** Records a position; finishing an item marks it completed so it leaves "Continue watching". */
	async saveProgress(userId: string, itemId: string, positionSeconds: number, durationSeconds: number, locator?: string) {
		const item = await this.dataSource.getRepository(MediaItem).findOne({ where: { id: itemId }, select: { id: true, type: true } });
		if (!item || !CONTINUE_TYPES.includes(item.type)) {
			throw new NotFound("Media item not found.");
		}
		const repo = rlsRepo(this.dataSource, WatchProgress);
		const completed = durationSeconds > 0 && positionSeconds >= durationSeconds * COMPLETED_FRACTION;
		const cleanLocator = typeof locator === "string" && locator.trim() ? locator.trim().slice(0, 512) : null;
		if (!completed && !cleanLocator && positionSeconds < MIN_RESUME_SECONDS) {
			const existing = await repo.findOneBy({ userId, itemId });
			if (!existing) {
				return;
			}
		}
		await repo.upsert(
			{
				userId,
				itemId,
				positionSeconds: completed ? 0 : positionSeconds,
				durationSeconds,
				completed,
				locator: completed ? null : cleanLocator,
				updatedAt: new Date(),
			},
			["userId", "itemId"],
		);
	}

	/** Marks an item watched or unwatched; a series or season applies to every episode beneath it. */
	async setWatched(userId: string, itemId: string, watched: boolean) {
		const repo = this.dataSource.getRepository(MediaItem);
		const item = await repo.findOne({
			where: { id: itemId, isPlaceholder: false },
			select: { id: true, type: true },
		});
		if (!item) {
			throw new NotFound("Media item not found.");
		}
		let ids: string[];
		if (CONTINUE_TYPES.includes(item.type)) {
			ids = [item.id];
		} else if (item.type === "season" || item.type === "series") {
			ids = await this.episodeIds(item.id, item.type);
		} else {
			throw new NotFound("Media item not found.");
		}
		if (ids.length === 0) {
			return;
		}
		const progress = rlsRepo(this.dataSource, WatchProgress);
		if (watched) {
			await progress.upsert(
				ids.map((id) => ({ userId, itemId: id, positionSeconds: 0, completed: true, updatedAt: new Date() })),
				["userId", "itemId"],
			);
		} else {
			await progress.delete({ userId, itemId: In(ids) });
		}
	}

	private async episodeIds(id: string, type: "season" | "series"): Promise<string[]> {
		const query = this.dataSource.getRepository(MediaItem).createQueryBuilder("episode").select("episode.id", "id").where("episode.type = :type", { type: "episode" }).andWhere("episode.isPlaceholder = false");
		if (type === "season") query.andWhere("episode.parentId = :id", { id });
		else query.innerJoin(MediaItem, "season", "episode.parentId = season.id").andWhere("season.parentId = :id", { id });
		const rows = await query.getRawMany<{ id: string }>();
		return rows.map((row) => row.id);
	}

	/** Unfinished movies, episodes and videos the user has started, most recent first. */
	private async continueWatching(userId: string, policy: AccessPolicy): Promise<ContinueCard[]> {
		const rows = await rlsRepo(this.dataSource, WatchProgress).find({ where: { userId, completed: false }, order: { updatedAt: "DESC" }, take: CONTINUE_LIMIT * 2 });
		if (rows.length === 0) {
			return [];
		}
		const repo = this.dataSource.getRepository(MediaItem);
		const found = await repo.find({ where: { id: In(rows.map((row) => row.itemId)), isPlaceholder: false } });
		const allowed = await this.access.visibleIds(
			policy,
			found.map((item) => item.id),
		);
		const items = found.filter((item) => allowed.has(item.id));
		const byId = new Map(items.map((item) => [item.id, item]));
		const seasonIds = [...new Set(items.filter((item) => item.type === "episode" && item.parentId).map((item) => item.parentId as string))];
		const seasons = seasonIds.length > 0 ? await repo.findBy({ id: In(seasonIds) }) : [];
		const seasonById = new Map(seasons.map((season) => [season.id, season]));
		const seriesIds = [...new Set(seasons.filter((season) => season.parentId).map((season) => season.parentId as string))];
		const seriesList = seriesIds.length > 0 ? await repo.findBy({ id: In(seriesIds) }) : [];
		const seriesById = new Map(seriesList.map((series) => [series.id, series]));

		const cards: ContinueCard[] = [];
		for (const row of rows) {
			const item = byId.get(row.itemId);
			if (!item || !CONTINUE_TYPES.includes(item.type)) {
				continue;
			}
			const season = item.parentId ? seasonById.get(item.parentId) : undefined;
			const series = season?.parentId ? seriesById.get(season.parentId) : undefined;
			let title = item.title;
			let subtitle: string | null = item.year ? String(item.year) : null;
			if (item.type === "episode" && series) {
				const code = season?.seasonNumber != null && item.episodeNumber != null ? `S${season.seasonNumber}E${item.episodeNumber}` : null;
				title = series.title;
				subtitle = [code, item.title].filter(Boolean).join(" · ");
			}
			let imageSource = item;
			let index = imageIndex(item.images, ["backdrop", "thumb", "poster"]);
			if (index === null && series) {
				index = imageIndex(series.images, ["backdrop", "thumb", "poster"]);
				imageSource = series;
			}
			const imageBlurhashValue = imageBlurhash(imageSource.images, ["backdrop", "thumb", "poster"]);
			const duration = row.durationSeconds > 0 ? row.durationSeconds : (runtimeOf(item) ?? 0) * 60;
			cards.push({
				id: item.id,
				type: item.type,
				title,
				subtitle,
				imageItemId: imageSource.id,
				imageIndex: index,
				imageBlurhash: imageBlurhashValue,
				imageUpdatedAt: imageSource.updatedAt,
				positionSeconds: row.positionSeconds,
				progress: duration > 0 ? Math.min(99, Math.max(1, Math.round((row.positionSeconds / duration) * 100))) : 0,
				updatedAt: row.updatedAt,
			});
			if (cards.length >= CONTINUE_LIMIT) {
				break;
			}
		}
		return cards;
	}

	/** One item for the detail page, with its seasons and episodes (or tracks) beneath it. */
	async detail(id: string, userId: string | undefined, policy: AccessPolicy) {
		const repo = this.dataSource.getRepository(MediaItem);
		const item = await repo.findOneBy({ id });
		if (!item || item.isPlaceholder) {
			return this.remoteDetail(id);
		}
		const blocked = await this.access.blockReason(policy, id);
		if (blocked && (blocked === "library" || policy.displayMode === "hidden")) {
			throw new NotFound("Media item not found.");
		}
		if (blocked) {
			return { id: item.id, type: item.type, title: item.title, year: item.year, poster: imageIndex(item.images, ["poster"]), locked: true as const, lockReason: blocked, hasTheme: false, children: [] };
		}
		const parent = item.parentId ? await repo.findOneBy({ id: item.parentId }) : null;
		const series = parent?.parentId && parent.type === "season" ? await repo.findOneBy({ id: parent.parentId }) : null;

		let children = await repo.createQueryBuilder("child").where("child.parent_id = :id", { id }).andWhere("child.is_placeholder = false").orderBy("child.season_number", "ASC", "NULLS LAST").addOrderBy("child.episode_number", "ASC", "NULLS LAST").addOrderBy("COALESCE(child.sort_title, child.title)", "ASC").getMany();

		let audiobookId: string | null = null;
		if (item.type === "book") {
			const bookDir = item.path.replace(/\/[^/]+$/, "");
			const companion = await repo
				.createQueryBuilder("ab")
				.where("ab.library_id = :libraryId", { libraryId: item.libraryId })
				.andWhere("ab.type = 'audiobook'")
				.andWhere("ab.is_placeholder = false")
				.andWhere("(ab.path LIKE :subPrefix OR (regexp_replace(ab.path, '/[^/]+$', '') = :bookDir AND lower(ab.title) = lower(:title)))", {
					subPrefix: `${bookDir}/%`,
					bookDir,
					title: item.title,
				})
				.orderBy("ab.created_at", "ASC")
				.getOne();
			if (companion) {
				audiobookId = companion.id;
				children = await repo
					.createQueryBuilder("child")
					.where("child.parent_id = :abId", { abId: companion.id })
					.andWhere("child.is_placeholder = false")
					.orderBy("child.season_number", "ASC", "NULLS LAST")
					.addOrderBy("child.episode_number", "ASC", "NULLS LAST")
					.addOrderBy("COALESCE(child.sort_title, child.title)", "ASC")
					.getMany();
			}
		}

		// A show lists its episodes under each season so the page can show everything at once.
		const grandchildren =
			item.type === "series" && children.length > 0
				? await repo
						.createQueryBuilder("episode")
						.where("episode.parent_id IN (:...ids)", { ids: children.map((child) => child.id) })
						.andWhere("episode.is_placeholder = false")
						.orderBy("episode.episode_number", "ASC", "NULLS LAST")
						.getMany()
				: [];

		const episodeIds = [...grandchildren, ...children, item].filter((entry) => entry.type === "episode" || entry.type === "movie" || entry.type === "video").map((entry) => entry.id);
		const watchedIds = new Set(
			userId && episodeIds.length > 0
				? (
						await rlsRepo(this.dataSource, WatchProgress).find({
							where: { userId, itemId: In(episodeIds), completed: true },
							select: { itemId: true },
						})
					).map((row) => row.itemId)
				: [],
		);

		const trackItems = [...children, item].filter((entry) => entry.type === "track");
		const trackIds = trackItems.map((entry) => entry.id);
		const lyricsStatusById = new Map<string, LyricsStatus>();
		if (trackIds.length > 0) {
			const lyricsById = new Map<string, string>();
			try {
				const rows = await this.dataSource.getRepository(MediaSearchLyrics).find({ select: { itemId: true, lyrics: true }, where: { itemId: In(trackIds) } });
				for (const row of rows) {
					if (row.lyrics?.trim()) lyricsById.set(row.itemId, row.lyrics);
				}
			} catch {
				// Ignore if lyrics search table is unavailable in lightweight test doubles.
			}
			await Promise.all(
				trackIds.map(async (trackId) => {
					const text = lyricsById.get(trackId) ?? (await readCachedTrackLyrics(trackId));
					lyricsStatusById.set(trackId, classifyLyricsStatus(text));
				}),
			);
		}

		const summarize = (entry: MediaItem) => ({
			id: entry.id,
			watched: watchedIds.has(entry.id),
			type: entry.type,
			title: entry.title,
			year: entry.year,
			seasonNumber: entry.seasonNumber,
			episodeNumber: entry.episodeNumber,
			overview: textOf(entry.metadata?.overview),
			runtimeMinutes: runtimeOf(entry),
			poster: imageIndex(entry.images, ["poster"]),
			posterBlurhash: imageBlurhash(entry.images, ["poster"]),
			thumb: imageIndex(entry.images, ["thumb", "backdrop", "poster"]),
			thumbBlurhash: imageBlurhash(entry.images, ["thumb", "backdrop", "poster"]),
			...(entry.type === "track" ? { lyricsStatus: lyricsStatusById.get(entry.id) ?? "none" } : {}),
			updatedAt: entry.updatedAt,
		});

		const metadata = item.metadata ?? {};
		const cast = peopleOf(metadata.cast);
		const crew = crewOf(metadata.crew);
		const missingPhotoIds = [...new Set([...cast, ...crew].filter((person) => !person.hasImage).map((person) => person.id))];
		if (missingPhotoIds.length > 0) {
			const creditImages = this.dataSource.getRepository(MediaCredit).createQueryBuilder("credit").innerJoin(MediaItem, "credited_item", "credited_item.id = credit.item_id AND credited_item.is_placeholder = false").select("DISTINCT credit.person_id", "id").where("credit.person_id IN (:...ids) AND credit.image IS NOT NULL", { ids: missingPhotoIds });
			this.access.restrict(creditImages, "credited_item", policy, { content: true });
			const [creditsWithImages, profiles] = await Promise.all([creditImages.getRawMany<{ id: string }>(), this.dataSource.getRepository(PersonProfile).findBy({ personId: In(missingPhotoIds) })]);
			const available = new Set([...creditsWithImages.map((credit) => credit.id), ...profiles.filter((profile) => allowedPersonImage(profile.image)).map((profile) => profile.personId)]);
			for (const person of [...cast, ...crew]) if (available.has(person.id)) person.hasImage = true;
		}
		return {
			id: item.id,
			libraryId: item.libraryId,
			watched: watchedIds.has(item.id),
			type: item.type,
			title: item.title,
			year: item.year,
			seasonNumber: item.seasonNumber,
			episodeNumber: item.episodeNumber,
			tagline: textOf(metadata.tagline),
			overview: textOf(metadata.overview),
			rating: textOf(metadata.contentRating),
			runtimeMinutes: runtimeOf(item),
			genres: stringsOf(metadata.genres),
			studios: stringsOf(metadata.studios),
			cast,
			crew,
			ratings: (metadata.ratings && typeof metadata.ratings === "object" ? metadata.ratings : {}) as Record<string, number>,
			status: textOf(metadata.status),
			artist: textOf(metadata.artist ?? metadata.albumArtist),
			artistId: (() => {
				const artist = textOf(metadata.artist ?? metadata.albumArtist);
				return artist ? personIdOf(artist) : null;
			})(),
			technical: item.technical
				? {
						container: textOf(item.technical.container),
						videoCodec: textOf(item.technical.videoCodec),
						audioCodec: textOf(item.technical.audioCodec),
						width: typeof item.technical.width === "number" ? item.technical.width : null,
						height: typeof item.technical.height === "number" ? item.technical.height : null,
						hdr: textOf(item.technical.hdr),
					}
				: null,
			chapters: parseMediaChapters(item.technical, item.metadata),
			poster: imageIndex(item.images, ["poster"]),
			backdrop: imageIndex(item.images, ["backdrop", "thumb"]),
			posterBlurhash: imageBlurhash(item.images, ["poster"]),
			backdropBlurhash: imageBlurhash(item.images, ["backdrop", "thumb"]),
			logo: imageIndex(item.images, ["logo"]),
			...(item.type === "track" ? { lyricsStatus: lyricsStatusById.get(item.id) ?? "none" } : {}),
			...(item.type === "book" ? { audiobookId } : {}),
			updatedAt: item.updatedAt,
			hasTheme: this.themes ? await this.themes.hasTheme(item) : false,
			parent: parent ? { id: parent.id, type: parent.type, title: parent.title } : null,
			series: series ? { id: series.id, title: series.title } : null,
			children: children.map((child) => ({
				...summarize(child),
				episodes: grandchildren.filter((episode) => episode.parentId === child.id).map(summarize),
			})),
			sources: [
				{ kind: "local", label: "This Server", itemId: item.id },
				...(await findMatchingBuddySources(this.dataSource, item.type, item.title, item.year, item.providerIds)),
			] satisfies MediaSourceOption[],
		};
	}

	private async remoteDetail(id: string) {
		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id, available: true });
		if (!remote) {
			throw new NotFound("Media item not found.");
		}
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: remote.buddyServerId, status: "connected" });
		if (!buddy) {
			throw new NotFound("Media item not found.");
		}
		const meta = remote.metadata ?? {};
		const children = await findRemoteItemsByParent(this.dataSource, remote.buddyServerId, [remote.remoteItemId]);
		const grandchildren = remote.type === "series" && children.length > 0 ? await findRemoteItemsByParent(this.dataSource, remote.buddyServerId, children.map((c) => c.remoteItemId)) : [];

		const summarizeRemote = (entry: RemoteMediaItem) => ({
			id: entry.id,
			type: entry.type,
			title: entry.title,
			seasonNumber: entry.seasonNumber,
			episodeNumber: entry.episodeNumber,
			overview: textOf(entry.metadata?.overview),
			runtimeMinutes: typeof entry.metadata?.runtime === "number" ? entry.metadata.runtime : null,
			poster: remoteImageIndex(entry.images, ["poster", "thumb"]),
			posterBlurhash: remoteImageBlurhash(entry.images, ["poster", "thumb"]),
			watched: false,
			updatedAt: entry.remoteUpdatedAt,
		});

		const remoteCredits = (list: unknown) =>
			Array.isArray(list)
				? list
						.filter((entry): entry is { name: string; role?: string } => Boolean(entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"))
						.map((entry) => ({ id: personIdOf(entry.name), name: entry.name, role: typeof entry.role === "string" ? entry.role : "" }))
				: [];

		return {
			id: remote.id,
			type: remote.type,
			title: remote.title,
			year: remote.year,
			seasonNumber: remote.seasonNumber,
			episodeNumber: remote.episodeNumber,
			tagline: textOf(meta.tagline),
			overview: textOf(meta.overview),
			rating: textOf(meta.contentRating),
			runtimeMinutes: typeof meta.runtime === "number" ? meta.runtime : null,
			genres: stringsOf(meta.genres),
			studios: stringsOf(meta.studios),
			cast: remoteCredits(meta.cast),
			crew: remoteCredits(meta.crew),
			ratings: (meta.ratings && typeof meta.ratings === "object" ? meta.ratings : {}) as Record<string, number>,
			status: textOf(meta.status),
			artist: textOf(meta.artist ?? meta.albumArtist),
			artistId: (() => {
				const artist = textOf(meta.artist ?? meta.albumArtist);
				return artist ? personIdOf(artist) : null;
			})(),
			technical: null,
			chapters: [],
			poster: remoteImageIndex(remote.images, ["poster"]),
			backdrop: remoteImageIndex(remote.images, ["backdrop", "thumb"]),
			posterBlurhash: remoteImageBlurhash(remote.images, ["poster"]),
			backdropBlurhash: remoteImageBlurhash(remote.images, ["backdrop", "thumb"]),
			logo: remoteImageIndex(remote.images, ["logo"]),
			updatedAt: remote.remoteUpdatedAt,
			hasTheme: false,
			parent: null,
			series: null,
			children: children.map((child) => ({
				...summarizeRemote(child),
				episodes: grandchildren.filter((ep) => ep.remoteParentId === child.remoteItemId).map(summarizeRemote),
			})),
			sources: [
				{
					kind: "buddy",
					label: buddy.name,
					itemId: remote.id,
					buddyServerId: remote.buddyServerId,
					remoteItemId: remote.remoteItemId,
				},
			] satisfies MediaSourceOption[],
		};
	}

	/** Every genre present in the library, for the search filter. */
	async genres(policy?: AccessPolicy): Promise<string[]> {
		const rows = await this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.innerJoin(
				// RAW SQL: PostgreSQL JSON array expansion is a set-returning expression.
				(query) => query.select("jsonb_array_elements_text(CASE WHEN jsonb_typeof(source.metadata -> 'genres') = 'array' THEN source.metadata -> 'genres' ELSE '[]'::jsonb END)", "genre").from(MediaItem, "source").where("source.isPlaceholder = false"),
				"genres",
				"TRUE",
			)
			.select("DISTINCT genres.genre", "genre")
			.where("item.isPlaceholder = false")
			.orderBy("genre", "ASC")
			.getRawMany<{ genre: string }>();
		const hidden = new Set(policy?.enforced && policy.displayMode === "hidden" ? policy.blockedTags : []);
		const genreSet = new Set(rows.map((row) => row.genre).filter((genre) => Boolean(genre) && !hidden.has(genre.trim().toLowerCase())));
		const remoteTop = await loadRemoteItemsByTypes(this.dataSource, TOP_LEVEL_TYPES, { limit: 1000 });
		for (const r of remoteTop.items) {
			for (const g of stringsOf(r.metadata?.genres)) {
				if (!hidden.has(g.trim().toLowerCase())) genreSet.add(g);
			}
		}
		return [...genreSet].sort((a, b) => a.localeCompare(b));
	}

	/** Searches configured media fields and returns matching nested tracks and episodes with their parent titles. */
	async search(userId: string, query: string, filters: SearchFilters = {}, policy?: AccessPolicy): Promise<{ items: HomeCard[]; engine: MediaSearchEngine }> {
		const term = query.trim().slice(0, 100);
		const genre = filters.genre?.trim().slice(0, 60) || undefined;
		const extendedFilters = Boolean(filters.cast || filters.studio || filters.runtimeFrom !== undefined || filters.runtimeTo !== undefined || filters.hdr || filters.resolution || filters.audioLanguage);
		const hasFilter = Boolean(filters.type || genre || filters.yearFrom || filters.yearTo || filters.unwatched || extendedFilters);
		if (term.length < 2 && !(term.length === 0 && hasFilter)) {
			return { items: [], engine: "none" };
		}
		const includeChildren = filters.includeChildren === true;
		const searchableTypes = includeChildren ? [...TOP_LEVEL_TYPES, ...NESTED_SEARCH_TYPES] : TOP_LEVEL_TYPES;
		const types = filters.type && searchableTypes.includes(filters.type as MediaItemType) ? (includeChildren ? (SEARCH_TYPE_FAMILIES[filters.type as MediaItemType] ?? [filters.type as MediaItemType]) : [filters.type as MediaItemType]) : searchableTypes;
		const searchIds = extendedFilters
			? null
			: await this.mediaSearch.searchIds(term, {
					type: types,
					genre,
					yearFrom: filters.yearFrom,
					yearTo: filters.yearTo,
					sort: filters.sort,
				});
		if (searchIds?.length === 0) return { items: [], engine: "meilisearch" };
		const query_ = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").select(["item.id", "item.type", "item.title", "item.year", "item.parentId", "item.images", "item.updatedAt"]).where("item.is_placeholder = false").andWhere("item.type IN (:...types)", { types });

		if (policy) this.access.restrict(query_, "item", policy);
		applyBrowseFilters(query_, filters);
		if (searchIds) {
			query_.andWhere("item.id IN (:...searchIds)", { searchIds });
		} else if (term) {
			const escaped = term.replace(/[\\%_]/g, (character) => `\\${character}`);
			query_.andWhere(
				// RAW SQL: search predicate: jsonb arrays and correlated EXISTS over related items and lyrics
				`(
						item.title ILIKE :contains
						OR item.metadata ->> 'overview' ILIKE :contains
						OR item.metadata ->> 'tagline' ILIKE :contains
						OR (item.type IN ('album', 'track') AND (
							item.metadata ->> 'artist' ILIKE :contains
							OR item.metadata ->> 'albumArtist' ILIKE :contains
						))
						OR (item.type IN ('movie', 'series', 'episode', 'video') AND (item.metadata -> 'studios')::text ILIKE :contains)
						OR (item.type IN ('movie', 'series', 'episode') AND EXISTS (
							SELECT 1 FROM jsonb_array_elements(
								CASE WHEN jsonb_typeof(item.metadata -> 'cast') = 'array' THEN item.metadata -> 'cast' ELSE '[]'::jsonb END
							) person
							WHERE concat_ws(' ', person ->> 'name', person ->> 'role', person ->> 'character') ILIKE :contains
						))
						OR (item.type IN ('movie', 'series', 'episode') AND EXISTS (
							SELECT 1 FROM jsonb_array_elements(
								CASE WHEN jsonb_typeof(item.metadata -> 'crew') = 'array' THEN item.metadata -> 'crew' ELSE '[]'::jsonb END
							) person
							WHERE concat_ws(' ', person ->> 'name', person ->> 'role', person ->> 'job', person ->> 'department') ILIKE :contains
						))
						OR EXISTS (
							SELECT 1 FROM media_items parent
							WHERE item.type = 'track' AND parent.id = item.parent_id AND parent.type = 'album' AND parent.title ILIKE :contains
						)
						OR EXISTS (
							SELECT 1 FROM media_items season
							JOIN media_items show ON show.id = season.parent_id
							WHERE item.type = 'episode' AND season.id = item.parent_id AND show.title ILIKE :contains
						)
						OR EXISTS (
							SELECT 1 FROM media_items season
							JOIN media_items episode ON episode.parent_id = season.id
							WHERE item.type = 'series' AND season.parent_id = item.id AND episode.type = 'episode' AND episode.title ILIKE :contains
						)
						OR EXISTS (
							SELECT 1 FROM media_items track
							WHERE item.type = 'album' AND track.parent_id = item.id AND track.type = 'track' AND track.title ILIKE :contains
						)
						OR EXISTS (
							SELECT 1 FROM media_items track
							WHERE item.type = 'album' AND track.parent_id = item.id AND (
								track.metadata ->> 'artist' ILIKE :contains OR track.metadata ->> 'albumArtist' ILIKE :contains
							)
						)
						OR EXISTS (
							SELECT 1 FROM media_items album
							WHERE item.type = 'track' AND album.id = item.parent_id AND (
								album.metadata ->> 'artist' ILIKE :contains OR album.metadata ->> 'albumArtist' ILIKE :contains
							)
						)
						OR EXISTS (
							SELECT 1 FROM media_search_lyrics lyrics
							WHERE item.type = 'track' AND lyrics.item_id = item.id AND lyrics.lyrics ILIKE :contains
						)
					)`,
				{ contains: `%${escaped}%` },
			);
		}
		if (genre && !searchIds) {
			// RAW SQL: jsonb array EXISTS filter on genres
			query_.andWhere("EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(item.metadata -> 'genres') = 'array' THEN item.metadata -> 'genres' ELSE '[]'::jsonb END) g WHERE lower(g) = lower(:genre))", { genre });
		}
		if (!searchIds && Number.isInteger(filters.yearFrom)) {
			query_.andWhere("item.year >= :yearFrom", { yearFrom: filters.yearFrom });
		}
		if (!searchIds && Number.isInteger(filters.yearTo)) {
			query_.andWhere("item.year <= :yearTo", { yearTo: filters.yearTo });
		}
		if (filters.unwatched) {
			// RAW SQL: NOT EXISTS subselect on watch_progress
			query_.andWhere("NOT EXISTS (SELECT 1 FROM watch_progress w WHERE w.user_id = :userId AND w.item_id = item.id AND w.completed = true)", { userId });
		}

		if (!searchIds || (filters.sort && filters.sort !== "relevance")) {
			switch (filters.sort) {
				case "title":
					query_.orderBy("COALESCE(item.sort_title, item.title)", "ASC");
					break;
				case "year":
					query_.orderBy("item.year", "DESC", "NULLS LAST").addOrderBy("item.title", "ASC");
					break;
				case "added":
					query_.orderBy("item.created_at", "DESC");
					break;
				default:
					query_.orderBy("item.title", "ASC");
			}
		}
		const items = await query_.limit(searchIds ? Math.min(searchIds.length + SEARCH_LIMIT, 1000 + SEARCH_LIMIT) : SEARCH_LIMIT).getMany();
		let orderedItems = items;
		if (searchIds) {
			const searchOrder = new Map(searchIds.map((id, index) => [id, index]));
			orderedItems = items.sort((left, right) => {
				return (searchOrder.get(left.id) ?? items.length) - (searchOrder.get(right.id) ?? items.length);
			});
		}
		const parentIds = [...new Set(items.flatMap((item) => (item.parentId ? [item.parentId] : [])))];
		const parents = parentIds.length > 0 ? await this.dataSource.getRepository(MediaItem).findBy({ id: In(parentIds) }) : [];
		const seriesIds = [...new Set(parents.flatMap((item) => (item.type === "season" && item.parentId ? [item.parentId] : [])))];
		const series = seriesIds.length > 0 ? await this.dataSource.getRepository(MediaItem).findBy({ id: In(seriesIds) }) : [];
		const contextById = new Map([...parents, ...series].map((item) => [item.id, item]));

		const cards = orderedItems.slice(0, SEARCH_LIMIT).map((item) => ({
			id: item.id,
			type: item.type,
			title: item.title,
			year: item.year,
			searchContext: item.type === "track" ? (contextById.get(item.parentId ?? "")?.title ?? null) : item.type === "episode" ? (contextById.get(item.parentId ?? "")?.type === "series" ? (contextById.get(item.parentId ?? "")?.title ?? null) : (contextById.get(contextById.get(item.parentId ?? "")?.parentId ?? "")?.title ?? null)) : null,
			poster: imageIndex(item.images, ["poster"]),
			backdrop: imageIndex(item.images, ["backdrop", "thumb"]),
			posterBlurhash: imageBlurhash(item.images, ["poster"]),
			backdropBlurhash: imageBlurhash(item.images, ["backdrop", "thumb"]),
			logo: imageIndex(item.images, ["logo"]),
			...(item.type === "track" ? { lyricsStatus: lyricsStatusById.get(item.id) ?? "none" } : {}),
			updatedAt: item.updatedAt,
		}));
		const shapedLocal = policy ? await this.access.shape(policy, cards) : cards;
		const remoteSearchTypes: MediaItemType[] = filters.type && (TOP_LEVEL_TYPES.includes(filters.type as MediaItemType) || NESTED_SEARCH_TYPES.includes(filters.type as MediaItemType)) ? [filters.type as MediaItemType] : TOP_LEVEL_TYPES;
		const remote = await loadRemoteItemsByTypes(this.dataSource, remoteSearchTypes, { query, limit: SEARCH_LIMIT });
		const merged = mergeCardsWithRemoteItems(
			shapedLocal.map((c) => ({ ...c, imageVersion: c.updatedAt, genres: [] as string[], overview: null, runtimeMinutes: null, rating: null })),
			remote.items,
			remote.buddyMap,
		).slice(0, SEARCH_LIMIT);
		return { items: merged, engine: searchIds === null ? "postgresql" : "meilisearch" };
	}

	/** A paged, sorted listing of one section (movies, tv or music). */
	async browse(kind: string, sort: string, offset: number, limit: number, policy: AccessPolicy, filters: SearchFilters = {}) {
		const types = BROWSE_KINDS[kind];
		if (!types) {
			throw new NotFound("Unknown section.");
		}
		const query = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").select(["item.id", "item.type", "item.title", "item.year", "item.images", "item.updatedAt"]).where("item.is_placeholder = false").andWhere("item.type IN (:...types)", { types });
		if (kind === "books") query.andWhere(AUDIOBOOK_WITHOUT_BOOK_SQL);
		this.access.restrict(query, "item", policy);
		applyBrowseFilters(query, filters);
		// RAW SQL: jsonb array EXISTS filter on genres
		if (filters.genre?.trim()) query.andWhere("EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(item.metadata -> 'genres') = 'array' THEN item.metadata -> 'genres' ELSE '[]'::jsonb END) g WHERE lower(g) = lower(:genre))", { genre: filters.genre.trim().slice(0, 60) });
		if (Number.isInteger(filters.yearFrom)) query.andWhere("item.year >= :yearFrom", { yearFrom: filters.yearFrom });
		if (Number.isInteger(filters.yearTo)) query.andWhere("item.year <= :yearTo", { yearTo: filters.yearTo });
		// RAW SQL: NOT EXISTS subselect on watch_progress
		if (filters.unwatched) query.andWhere("NOT EXISTS (SELECT 1 FROM watch_progress w WHERE w.user_id = :userId AND w.item_id = item.id AND w.completed = true)", { userId: policy.userId });
		if (sort === "title") {
			query.orderBy("COALESCE(item.sort_title, item.title)", "ASC");
		} else if (sort === "year") {
			query.orderBy("item.year", "DESC", "NULLS LAST").addOrderBy("item.title", "ASC");
		} else if (sort === "popular") {
			query
				.leftJoin(MediaPopularity, "pop", "pop.item_id = item.id")
				.setParameter("popUserId", policy.userId)
				.orderBy(popularityOrderSql("item", "pop", "popUserId"), "DESC")
				.addOrderBy("item.created_at", "DESC")
				.addOrderBy("item.title", "ASC");
		} else {
			query.orderBy("item.created_at", "DESC").addOrderBy("item.title", "ASC");
		}
		const [items, total] = await query.skip(offset).take(limit).getManyAndCount();
		const shapedLocal = await this.access.shape(
			policy,
			items.map((item) => this.toCard(item)),
		);
		if (offset === 0) {
			const remote = await loadRemoteItemsByTypes(this.dataSource, types, { limit: limit });
			const merged = mergeCardsWithRemoteItems(
				shapedLocal.map((c) => ({ ...c, imageVersion: c.updatedAt, genres: [] as string[], overview: null, runtimeMinutes: null, rating: null })),
				remote.items,
				remote.buddyMap,
			);
			const addedRemoteCount = Math.max(0, merged.length - shapedLocal.length);
			return {
				total: total + addedRemoteCount,
				items: merged.slice(0, limit),
			};
		}
		return {
			total,
			items: shapedLocal,
		};
	}

	async browseArtists(sort: string, offset: number, limit: number, policy: AccessPolicy) {
		const query = this.dataSource
			.getRepository(MediaCredit)
			.createQueryBuilder("credit")
			.innerJoin(MediaItem, "item", "item.id = credit.item_id AND item.is_placeholder = false AND item.type = 'album'")
			.where("credit.role IN (:...roles)", { roles: ["artist", "albumArtist"] })
			.select("credit.person_id", "id")
			.addSelect("MIN(credit.name)", "name")
			.addSelect("COUNT(DISTINCT item.id)", "albumCount")
			.addSelect("MAX(item.created_at)", "added")
			.addSelect("MAX(item.year)", "year")
			.groupBy("credit.person_id");
		this.access.restrict(query, "item", policy, { content: true });
		const count = await query.clone().select("COUNT(DISTINCT credit.person_id)", "total").groupBy().getRawOne<{ total: string }>();
		if (sort === "title") query.orderBy("MIN(credit.name)", "ASC");
		else if (sort === "year") query.orderBy("MAX(item.year)", "DESC", "NULLS LAST").addOrderBy("MIN(credit.name)", "ASC");
		else if (sort === "popular") {
			query
				.leftJoin(MediaPopularity, "pop", "pop.item_id = item.id")
				.setParameter("popUserId", policy.userId)
				.orderBy(`MAX(${popularityOrderSql("item", "pop", "popUserId")})`, "DESC")
				.addOrderBy("MIN(credit.name)", "ASC");
		} else query.orderBy("MAX(item.created_at)", "DESC").addOrderBy("MIN(credit.name)", "ASC");
		query.addOrderBy("credit.person_id", "ASC");
		const rows = await query.offset(offset).limit(limit).getRawMany<{ id: string; name: string; albumCount: string }>();
		const albums =
			rows.length > 0
				? await this.dataSource
						.getRepository(MediaCredit)
						.createQueryBuilder("credit")
						.innerJoinAndMapOne("credit.item", MediaItem, "item", "item.id = credit.item_id AND item.is_placeholder = false AND item.type = 'album'")
						.where("credit.person_id IN (:...ids)", { ids: rows.map((row) => row.id) })
						.andWhere("credit.role IN (:...roles)", { roles: ["artist", "albumArtist"] })
						.orderBy("item.year", "DESC", "NULLS LAST")
						.addOrderBy("item.title", "ASC")
						.getMany()
				: [];
		const covers = new Map<string, Array<{ itemId: string; index: number; version: Date }>>();
		for (const credit of albums) {
			const item = (credit as MediaCredit & { item: MediaItem }).item;
			const index = imageIndex(item.images, ["poster", "thumb", "backdrop"]);
			const images = covers.get(credit.personId) ?? [];
			if (index !== null && images.length < 4 && !images.some((image) => image.itemId === item.id)) {
				images.push({ itemId: item.id, index, version: item.updatedAt });
				covers.set(credit.personId, images);
			}
		}

		const artistMap = new Map<string, { id: string; name: string; albumCount: number; covers: Array<{ itemId: string; index: number; version: Date }> }>();
		for (const row of rows) {
			artistMap.set(row.id, { id: row.id, name: row.name, albumCount: Number(row.albumCount), covers: covers.get(row.id) ?? [] });
		}

		let addedRemoteArtists = 0;
		if (offset === 0) {
			const remoteAlbums = await loadRemoteItemsByTypes(this.dataSource, ["album"]);
			for (const r of remoteAlbums.items) {
				const artistName = textOf(r.metadata?.albumArtist ?? r.metadata?.artist);
				if (!artistName) continue;
				const pid = personIdOf(artistName);
				const idx = remoteImageIndex(r.images, ["poster", "thumb", "backdrop"]);
				const existing = artistMap.get(pid);
				if (existing) {
					existing.albumCount += 1;
					if (idx !== null && existing.covers.length < 4) {
						existing.covers.push({ itemId: r.id, index: idx, version: r.remoteUpdatedAt });
					}
				} else {
					addedRemoteArtists += 1;
					artistMap.set(pid, {
						id: pid,
						name: artistName,
						albumCount: 1,
						covers: idx !== null ? [{ itemId: r.id, index: idx, version: r.remoteUpdatedAt }] : [],
					});
				}
			}
		}

		const merged = [...artistMap.values()];
		if (sort === "title") merged.sort((a, b) => a.name.localeCompare(b.name));
		return { total: Number(count?.total ?? 0) + addedRemoteArtists, items: merged.slice(0, limit) };
	}

	/** Everything a person is credited on (albums, movies, shows), grouped by role, matched by name ignoring case. */
	async person(
		id: string,
		policy: AccessPolicy,
	): Promise<{
		id: string;
		name: string;
		hasImage: boolean;
		profile: PersonProfileView | null;
		groups: Array<{ role: string; items: Array<HomeCard & { detail: string | null }> }>;
	}> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		const creditQuery = this.dataSource.getRepository(MediaCredit).createQueryBuilder("credit").innerJoinAndMapOne("credit.item", MediaItem, "item", "item.id = credit.item_id AND item.is_placeholder = false").where("credit.person_id = :id", { id: id.toLowerCase() }).orderBy("item.year", "DESC", "NULLS LAST").addOrderBy("COALESCE(item.sort_title, item.title)", "ASC");
		this.access.restrict(creditQuery, "item", policy, { content: true });
		const credits = await creditQuery.getMany();
		const groups = new Map<string, Map<string, HomeCard & { detail: string | null }>>();
		for (const credit of credits) {
			const item = (credit as MediaCredit & { item: MediaItem }).item;
			const role = credit.role === "albumArtist" ? "artist" : credit.role;
			const cards = groups.get(role) ?? new Map<string, HomeCard & { detail: string | null }>();
			cards.set(item.id, { ...this.toCard(item), detail: credit.detail || null });
			groups.set(role, cards);
		}

		let personName: string | null = credits[0]?.name ?? null;
		let remoteHasImage = false;
		const remoteItems = await loadRemoteItemsByTypes(this.dataSource, TOP_LEVEL_TYPES);
		const targetPid = id.toLowerCase();
		for (const r of remoteItems.items) {
			const buddyName = remoteItems.buddyMap.get(r.buddyServerId)?.name ?? "Buddy Server";
			const toRemoteGroupCard = (detail: string | null): HomeCard & { detail: string | null } => ({
				id: r.id,
				type: r.type,
				title: r.title,
				year: r.year,
				poster: remoteImageIndex(r.images, ["poster"]),
				backdrop: remoteImageIndex(r.images, ["backdrop", "thumb"]),
				posterBlurhash: remoteImageBlurhash(r.images, ["poster"]),
				backdropBlurhash: remoteImageBlurhash(r.images, ["backdrop", "thumb"]),
				logo: remoteImageIndex(r.images, ["logo"]),
				updatedAt: r.remoteUpdatedAt,
				detail,
				sources: [{ kind: "buddy" as const, label: buddyName, itemId: r.id, buddyServerId: r.buddyServerId, remoteItemId: r.remoteItemId }],
			} as HomeCard & { detail: string | null });

			const artistName = textOf(r.metadata?.albumArtist ?? r.metadata?.artist);
			if (artistName && personIdOf(artistName) === targetPid) {
				personName ??= artistName;
				const cards = groups.get("artist") ?? new Map<string, HomeCard & { detail: string | null }>();
				cards.set(r.id, toRemoteGroupCard(null));
				groups.set("artist", cards);
			}

			for (const [groupRole, rawList] of [
				["actor", r.metadata?.cast],
				["crew", r.metadata?.crew],
			] as const) {
				if (!Array.isArray(rawList)) continue;
				for (const entry of rawList) {
					const obj = entry as { name?: unknown; role?: unknown; detail?: unknown; fallbackImage?: unknown } | null;
					if (typeof obj?.name !== "string" || personIdOf(obj.name) !== targetPid) continue;
					personName ??= obj.name;
					if (allowedPersonImage(obj.fallbackImage)) remoteHasImage = true;
					const roleKey = groupRole === "crew" && typeof obj.role === "string" && obj.role ? obj.role.toLowerCase() : groupRole;
					const cards = groups.get(roleKey) ?? new Map<string, HomeCard & { detail: string | null }>();
					const detailText = typeof obj.detail === "string" ? obj.detail : typeof obj.role === "string" && groupRole === "actor" ? obj.role : null;
					cards.set(r.id, toRemoteGroupCard(detailText));
					groups.set(roleKey, cards);
				}
			}
		}

		if (!personName || groups.size === 0) {
			throw new NotFound("Person not found.");
		}
		const rank = (role: string) => {
			const index = ROLE_ORDER.indexOf(role);
			return index === -1 ? ROLE_ORDER.length : index;
		};
		const kind = groups.has("artist") ? "artist" : "film";
		const stored = await this.profileOf(targetPid, personName, kind);
		return {
			id: targetPid,
			name: personName,
			hasImage: remoteHasImage || credits.some((credit) => allowedPersonImage(credit.image) !== null) || allowedPersonImage(stored?.image) !== null || stored?.image === `local:${targetPid}`,
			profile: stored ? toProfileView(stored) : null,
			groups: [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([role, cards]) => ({ role, items: [...cards.values()] })),
		};
	}

	/** The stored profile, fetched through the indexer the first time a person is viewed. Misses are retried after two weeks. */
	private profileOf(personId: string, name: string, kind: string): Promise<PersonProfile | null> {
		const pending = this.profileLookups.get(personId);
		if (pending) {
			return pending;
		}
		const lookup = this.loadProfile(personId, name, kind).finally(() => this.profileLookups.delete(personId));
		this.profileLookups.set(personId, lookup);
		return lookup;
	}

	private async loadProfile(personId: string, name: string, kind: string): Promise<PersonProfile | null> {
		const repository = this.dataSource.getRepository(PersonProfile);
		let stored = await repository.findOneBy({ personId });
		if (stored?.source === "Manual") {
			if (!stored.providerIds?.flixer) {
				stored = (await this.resolveOrContributePersonFlixerDb(personId, name, kind === "artist", { contributeMissing: true }).catch(() => null)) ?? stored;
			}
			return stored;
		}
		const age = stored ? Date.now() - stored.fetchedAt.getTime() : Infinity;
		if (!stored || age > (stored.biography ? PROFILE_REFRESH_MS : PROFILE_RETRY_MS)) {
			try {
				const bio = await this.indexer.fetchPersonBio(name, kind);
				const row = repository.create({
					personId,
					description: bio?.description || null,
					biography: bio?.biography || null,
					source: bio?.source || null,
					sourceUrl: bio?.url && PROFILE_LINK_PREFIXES.some((prefix) => bio.url.startsWith(prefix)) ? bio.url : null,
					image: allowedPersonImage(bio?.imageUrl),
					externalCredits: stored?.externalCredits ?? null,
					providerIds: stored?.providerIds ?? null,
					fetchedAt: new Date(),
				});
				stored = await repository.save(row);
			} catch {
				// The indexer or Wikipedia is unavailable; keep any older copy and try again on the next view.
			}
		}
		if (!stored?.providerIds?.flixer) {
			stored = (await this.resolveOrContributePersonFlixerDb(personId, name, kind === "artist", { contributeMissing: true }).catch(() => null)) ?? stored;
		}
		return stored;
	}

	async updatePersonProfile(
		id: string,
		body: { description?: string | null; biography?: string | null; image?: string | null; source?: string | null; sourceUrl?: string | null; providerIds?: Record<string, string> | null },
	): Promise<{ profile: PersonProfileView | null; hasImage: boolean }> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		const personId = id.toLowerCase();
		const repository = this.dataSource.getRepository(PersonProfile);
		const existing = await repository.findOneBy({ personId });
		const cleanText = (val: string | null | undefined): string | null => {
			if (val === undefined) return undefined as unknown as null;
			const trimmed = typeof val === "string" ? val.trim() : "";
			return trimmed || null;
		};
		const nextImage = body.image !== undefined ? allowedPersonImage(body.image) : existing?.image ?? null;
		const nextSourceUrl =
			body.sourceUrl !== undefined
				? (typeof body.sourceUrl === "string" && /^https?:\/\//i.test(body.sourceUrl.trim()) ? body.sourceUrl.trim() : null)
				: existing?.sourceUrl ?? null;
		const nextProviderIds =
			body.providerIds !== undefined
				? (body.providerIds && Object.keys(body.providerIds).length > 0 ? body.providerIds : null)
				: existing?.providerIds ?? null;
		const row = repository.create({
			personId,
			description: body.description !== undefined ? cleanText(body.description) : existing?.description ?? null,
			biography: body.biography !== undefined ? cleanText(body.biography) : existing?.biography ?? null,
			source: body.source !== undefined ? cleanText(body.source) ?? "Manual" : existing?.source ?? "Manual",
			sourceUrl: nextSourceUrl,
			image: nextImage,
			externalCredits: existing?.externalCredits ?? null,
			providerIds: nextProviderIds,
			fetchedAt: new Date(),
		});
		const saved = await repository.save(row);
		const credits = await this.dataSource.getRepository(MediaCredit).find({ where: { personId }, take: 5 });
		if (credits.length > 0) {
			const isArtist = credits.some((c) => c.role === "artist" || c.role === "albumArtist");
			void this.resolveOrContributePersonFlixerDb(personId, credits[0].name, isArtist, { contributeMissing: true }).catch(() => undefined);
		}
		const creditHasImage = await this.dataSource
			.getRepository(MediaCredit)
			.createQueryBuilder("credit")
			.where("credit.person_id = :personId AND credit.image IS NOT NULL", { personId })
			.getExists();
		return {
			profile: toProfileView(saved),
			hasImage: creditHasImage || allowedPersonImage(saved.image) !== null || saved.image === `local:${personId}`,
		};
	}

	async lookupPersonFlixerDb(
		id: string,
		options?: { flixerId?: string; name?: string },
	): Promise<{
		id?: string;
		shortId?: string;
		slug?: string;
		kind?: string;
		title?: string;
		overview?: string | null;
		description?: string | null;
		biography?: string | null;
		posterUrl?: string | null;
		credits?: PersonExternalCredit[];
	}> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		if (!this.cloudEntitlements) {
			throw new ServiceUnavailable("Flixer Cloud service is unavailable.");
		}
		const personId = id.toLowerCase();
		const credits = await this.dataSource.getRepository(MediaCredit).find({ where: { personId }, take: 20 });
		if (credits.length === 0) {
			throw new NotFound("Person not found.");
		}
		const personName = options?.name?.trim() || credits[0].name;
		const isArtist = credits.some((c) => c.role === "artist" || c.role === "albumArtist");
		const { apiUrl, token } = await this.cloudEntitlements.getFlixerDbCredentials();
		const base = apiUrl.replace(/\/+$/, "");

		const fetchEntry = async (targetUrl: string) => {
			const response = await fetch(targetUrl, {
				headers: { authorization: `Bearer ${token}`, accept: "application/json" },
				signal: AbortSignal.timeout(10_000),
			}).catch(() => {
				throw new ServiceUnavailable("Could not reach FlixerDB.");
			});
			return response;
		};

		type FlixerDbItemPayload = {
			id?: string;
			shortId?: string;
			slug?: string;
			kind?: string;
			title?: string;
			overview?: string;
			tagline?: string;
			extra?: { description?: string; biography?: string; imageUrl?: string; posterUrl?: string };
			images?: Array<{ kind?: string; url?: string; isPrimary?: boolean }>;
			children?: Array<{
				id?: string;
				shortId?: string;
				slug?: string;
				kind?: string;
				title?: string;
				year?: number;
				images?: Array<{ kind?: string; url?: string; isPrimary?: boolean }>;
			}>;
			appearances?: Array<{
				itemId?: string;
				mediaTitle?: string;
				mediaKind?: string;
				mediaYear?: number;
				mediaSlug?: string;
				mediaShortId?: string;
				mediaImageUrl?: string;
				role?: string;
				character?: string;
			}>;
		};

		let response: Response;
		let usedLookup = false;
		if (options?.flixerId?.trim()) {
			response = await fetchEntry(`${base}/v1/items/${encodeURIComponent(options.flixerId.trim())}`);
		} else {
			usedLookup = true;
			const primaryKind = isArtist ? "artist" : "person";
			const fallbackKind = isArtist ? "person" : "artist";
			const url1 = new URL(`${base}/v1/lookup`);
			url1.searchParams.set("kind", primaryKind);
			url1.searchParams.set("title", personName);
			response = await fetchEntry(url1.toString());
			if (response.status === 404) {
				const url2 = new URL(`${base}/v1/lookup`);
				url2.searchParams.set("kind", fallbackKind);
				url2.searchParams.set("title", personName);
				response = await fetchEntry(url2.toString());
			}
			// Fallback to /v1/browse?q=... if exact /v1/lookup misses.
			if (response.status === 404) {
				for (const kind of [primaryKind, fallbackKind]) {
					const browseUrl = new URL(`${base}/v1/browse`);
					browseUrl.searchParams.set("q", personName);
					browseUrl.searchParams.set("kind", kind);
					browseUrl.searchParams.set("limit", "5");
					const browseRes = await fetchEntry(browseUrl.toString());
					if (browseRes.ok) {
						const browseJson = (await browseRes.json()) as { items?: FlixerDbItemPayload[] };
						const items = browseJson.items ?? [];
						const exact = items.find((it) => it.title?.trim().toLowerCase() === personName.toLowerCase()) ?? items[0];
						const matchedKey = exact?.shortId || exact?.slug || exact?.id;
						if (matchedKey) {
							response = await fetchEntry(`${base}/v1/items/${encodeURIComponent(matchedKey)}`);
							usedLookup = false;
							break;
						}
					}
				}
			}
		}

		if (response.status === 404) {
			throw new NotFound("No matching entry found on FlixerDB.");
		}
		if (!response.ok) {
			throw new ServiceUnavailable(`FlixerDB returned HTTP ${response.status}.`);
		}
		let data = (await response.json()) as FlixerDbItemPayload;
		// /v1/lookup may return a lightweight summary without full images, children, or appearances.
		// Follow up with /v1/items/:id so we pull all artwork, albums, movies, and TV shows.
		const itemKey = data.shortId || data.slug || data.id;
		if (usedLookup && itemKey && (!data.images?.length || (!data.children && !data.appearances))) {
			const detailRes = await fetchEntry(`${base}/v1/items/${encodeURIComponent(itemKey)}`).catch(() => null);
			if (detailRes?.ok) {
				data = (await detailRes.json()) as FlixerDbItemPayload;
			}
		}

		const pickBestImage = (imgs?: Array<{ kind?: string; url?: string; isPrimary?: boolean }>) => {
			if (!imgs?.length) return null;
			return (
				imgs.find((i) => i.kind === "portrait" && i.isPrimary && i.url)?.url ||
				imgs.find((i) => i.kind === "portrait" && i.url)?.url ||
				imgs.find((i) => i.kind === "poster" && i.isPrimary && i.url)?.url ||
				imgs.find((i) => i.kind === "poster" && i.url)?.url ||
				imgs.find((i) => i.isPrimary && i.url)?.url ||
				imgs.find((i) => i.kind === "backdrop" && i.url)?.url ||
				imgs.find((i) => i.url)?.url ||
				null
			);
		};

		const normalizeFlixerDbImage = (raw?: string | null): string | null => {
			if (!raw) return null;
			const trimmed = raw.trim();
			if (!trimmed) return null;
			if (trimmed.startsWith("/")) {
				return allowedPersonImage(`https://db.flixer.dev${trimmed}`);
			}
			return allowedPersonImage(trimmed);
		};
		const rawPosterImg = pickBestImage(data.images) || data.extra?.posterUrl || data.extra?.imageUrl || null;
		const overview = data.overview?.trim() || null;
		const description = data.extra?.description?.trim() || data.tagline?.trim() || null;
		const biography = data.extra?.biography?.trim() || overview;

		const seenCreditKeys = new Set<string>();
		const externalCredits: PersonExternalCredit[] = [];
		for (const child of data.children ?? []) {
			const key = child.shortId || child.slug || child.id;
			if (!key || !child.title || seenCreditKeys.has(key)) continue;
			seenCreditKeys.add(key);
			externalCredits.push({
				id: child.id || key,
				shortId: child.shortId ?? null,
				slug: child.slug ?? null,
				title: child.title,
				kind: child.kind || "album",
				year: typeof child.year === "number" ? child.year : null,
				role: data.kind === "artist" ? "artist" : null,
				character: null,
				imageUrl: allowedPersonImage(pickBestImage(child.images)),
				url: `https://db.flixer.dev/title/${encodeURIComponent(child.shortId || child.slug || key)}`,
			});
		}
		for (const ap of data.appearances ?? []) {
			const key = ap.mediaShortId || ap.mediaSlug || ap.itemId;
			if (!key || !ap.mediaTitle || seenCreditKeys.has(key)) continue;
			seenCreditKeys.add(key);
			externalCredits.push({
				id: ap.itemId || key,
				shortId: ap.mediaShortId ?? null,
				slug: ap.mediaSlug ?? null,
				title: ap.mediaTitle,
				kind: ap.mediaKind || "movie",
				year: typeof ap.mediaYear === "number" ? ap.mediaYear : null,
				role: ap.role ?? null,
				character: ap.character ?? null,
				imageUrl: allowedPersonImage(ap.mediaImageUrl),
				url: `https://db.flixer.dev/title/${encodeURIComponent(ap.mediaShortId || ap.mediaSlug || key)}`,
			});
		}

		return {
			id: data.id,
			shortId: data.shortId,
			slug: data.slug,
			kind: data.kind,
			title: data.title,
			overview,
			description,
			biography,
			posterUrl: normalizeFlixerDbImage(rawPosterImg),
			credits: externalCredits,
		};
	}

	async applyPersonFlixerDb(
		id: string,
		options?: { flixerId?: string; name?: string },
	): Promise<{ profile: PersonProfileView | null; hasImage: boolean }> {
		const match = await this.lookupPersonFlixerDb(id, options);
		const personId = id.toLowerCase();
		const repository = this.dataSource.getRepository(PersonProfile);
		const existing = await repository.findOneBy({ personId });
		const refId = match.shortId || match.slug || match.id;
		const bio = match.biography || match.overview || existing?.biography || null;
		const existingDesc = existing?.description && !(bio && bio.startsWith(existing.description)) ? existing.description : null;
		let storedImage = existing?.image ?? null;
		if (match.posterUrl) {
			try {
				await this.indexer.fetchPersonImage(personId, match.posterUrl, true);
				storedImage = match.posterUrl;
			} catch {
				// Keep any existing image if flixer-indexer could not cache the FlixerDB image.
			}
		}
		const row = repository.create({
			personId,
			description: match.description || existingDesc,
			biography: bio,
			source: "FlixerDB",
			sourceUrl: refId ? `https://db.flixer.dev/title/${encodeURIComponent(refId)}` : existing?.sourceUrl ?? null,
			image: storedImage,
			externalCredits: match.credits?.length ? match.credits : existing?.externalCredits ?? null,
			providerIds: refId ? { ...(existing?.providerIds ?? {}), flixer: refId } : existing?.providerIds ?? null,
			fetchedAt: new Date(),
		});
		const saved = await repository.save(row);
		const creditHasImage = await this.dataSource
			.getRepository(MediaCredit)
			.createQueryBuilder("credit")
			.where("credit.person_id = :personId AND credit.image IS NOT NULL", { personId })
			.getExists();
		return {
			profile: toProfileView(saved),
			hasImage: creditHasImage || allowedPersonImage(saved.image) !== null || saved.image === `local:${personId}`,
		};
	}

	async refreshPersonProfile(id: string): Promise<{ profile: PersonProfileView | null; hasImage: boolean }> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		const personId = id.toLowerCase();
		const credits = await this.dataSource.getRepository(MediaCredit).find({ where: { personId }, take: 20 });
		if (credits.length === 0) {
			throw new NotFound("Person not found.");
		}
		const personName = credits[0].name;
		const kind = credits.some((c) => c.role === "artist" || c.role === "albumArtist") ? "artist" : "film";
		const bio = await this.indexer.fetchPersonBio(personName, kind);
		const repository = this.dataSource.getRepository(PersonProfile);
		const row = repository.create({
			personId,
			description: bio?.description || null,
			biography: bio?.biography || null,
			source: bio?.source || null,
			sourceUrl: bio?.url && PROFILE_LINK_PREFIXES.some((prefix) => bio.url.startsWith(prefix)) ? bio.url : null,
			image: allowedPersonImage(bio?.imageUrl),
			fetchedAt: new Date(),
		});
		const saved = await repository.save(row);
		return {
			profile: toProfileView(saved),
			hasImage: credits.some((c) => allowedPersonImage(c.image) !== null) || allowedPersonImage(saved.image) !== null,
		};
	}

	async uploadPersonImage(id: string, buffer: Buffer | undefined): Promise<{ profile: PersonProfileView | null; hasImage: boolean }> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		if (!buffer || buffer.length === 0) {
			throw new BadRequest("An image file is required.");
		}
		const personId = id.toLowerCase();
		await this.indexer.uploadPersonImage(personId, buffer);
		const repository = this.dataSource.getRepository(PersonProfile);
		const existing = await repository.findOneBy({ personId });
		const row = repository.create({
			personId,
			description: existing?.description ?? null,
			biography: existing?.biography ?? null,
			source: existing?.source ?? "Manual",
			sourceUrl: existing?.sourceUrl ?? null,
			image: `local:${personId}`,
			externalCredits: existing?.externalCredits ?? null,
			providerIds: existing?.providerIds ?? null,
			fetchedAt: new Date(),
		});
		const saved = await repository.save(row);
		const credits = await this.dataSource.getRepository(MediaCredit).find({ where: { personId }, take: 5 });
		if (credits.length > 0) {
			const isArtist = credits.some((c) => c.role === "artist" || c.role === "albumArtist");
			void this.resolveOrContributePersonFlixerDb(personId, credits[0].name, isArtist, { contributeMissing: true }).catch(() => undefined);
		}
		return { profile: toProfileView(saved), hasImage: true };
	}

	/**
	 * Resolves a person/artist against FlixerDB first (lookup + browse), attaches the FlixerDB ID locally,
	 * and optionally contributes ONLY fields missing on FlixerDB without ever overwriting existing data.
	 */
	async resolveOrContributePersonFlixerDb(
		personId: string,
		personName: string,
		isArtist: boolean,
		options?: { contributeMissing?: boolean },
	): Promise<PersonProfile | null> {
		if (!this.cloudEntitlements || !personName.trim()) {
			return null;
		}
		const { apiUrl, token } = await this.cloudEntitlements.getFlixerDbCredentials();
		const base = apiUrl.replace(/\/+$/, "");
		const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
		const repository = this.dataSource.getRepository(PersonProfile);
		const existing = await repository.findOneBy({ personId });

		type FlixerEntry = {
			id?: string;
			shortId?: string;
			slug?: string;
			kind?: string;
			title?: string;
			overview?: string;
			tagline?: string;
			externalIds?: Record<string, string>;
			images?: Array<{ kind?: string; url?: string }>;
		};

		const primaryKind = isArtist ? "artist" : "person";
		const fallbackKind = isArtist ? "person" : "artist";
		let matched: FlixerEntry | null = null;

		const existingFlixerId = existing?.providerIds?.flixer?.trim();
		if (existingFlixerId) {
			const res = await fetch(`${base}/v1/items/${encodeURIComponent(existingFlixerId)}`, {
				headers,
				signal: AbortSignal.timeout(8_000),
			}).catch(() => null);
			if (res?.ok) matched = (await res.json()) as FlixerEntry;
		}

		if (!matched) {
			for (const kind of [primaryKind, fallbackKind]) {
				const u = new URL(`${base}/v1/lookup`);
				u.searchParams.set("kind", kind);
				u.searchParams.set("title", personName.trim());
				const res = await fetch(u.toString(), { headers, signal: AbortSignal.timeout(8_000) }).catch(() => null);
				if (res?.ok) {
					matched = (await res.json()) as FlixerEntry;
					break;
				}
			}
		}

		if (!matched) {
			for (const kind of [primaryKind, fallbackKind]) {
				const bu = new URL(`${base}/v1/browse`);
				bu.searchParams.set("q", personName.trim());
				bu.searchParams.set("kind", kind);
				bu.searchParams.set("limit", "5");
				const bRes = await fetch(bu.toString(), { headers, signal: AbortSignal.timeout(8_000) }).catch(() => null);
				if (bRes?.ok) {
					const bJson = (await bRes.json()) as { items?: FlixerEntry[] };
					const items = bJson.items ?? [];
					const exact = items.find((it) => it.title?.trim().toLowerCase() === personName.trim().toLowerCase()) ?? items[0];
					const key = exact?.shortId || exact?.slug || exact?.id;
					if (key) {
						const itemRes = await fetch(`${base}/v1/items/${encodeURIComponent(key)}`, {
							headers,
							signal: AbortSignal.timeout(8_000),
						}).catch(() => null);
						if (itemRes?.ok) {
							matched = (await itemRes.json()) as FlixerEntry;
							break;
						}
					}
				}
			}
		}

		if (matched) {
			const refId = matched.shortId || matched.slug || matched.id;
			const mergedIds: Record<string, string> = {
				...(existing?.providerIds ?? {}),
				...(matched.externalIds ?? {}),
				...(refId ? { flixer: refId } : {}),
			};
			const row = repository.create({
				personId,
				description: existing?.description ?? null,
				biography: existing?.biography ?? null,
				source: existing?.source ?? (refId ? "FlixerDB" : null),
				sourceUrl: existing?.sourceUrl ?? (refId ? `https://db.flixer.dev/title/${encodeURIComponent(refId)}` : null),
				image: existing?.image ?? null,
				externalCredits: existing?.externalCredits ?? null,
				providerIds: Object.keys(mergedIds).length > 0 ? mergedIds : null,
				fetchedAt: existing?.fetchedAt ?? new Date(),
			});
			const saved = await repository.save(row);

			if (options?.contributeMissing && existing) {
				const missingOverview = !matched.overview?.trim() && Boolean(existing.biography?.trim());
				const missingTagline = !matched.tagline?.trim() && Boolean(existing.description?.trim());
				const missingImage = !(matched.images?.length) && Boolean(existing.image && allowedPersonImage(existing.image));
				if (missingOverview || missingTagline || missingImage) {
					await fetch(`${base}/v1/contribute/item`, {
						method: "POST",
						headers: { ...headers, "content-type": "application/json" },
						body: JSON.stringify({
							kind: matched.kind || primaryKind,
							title: matched.title || personName.trim(),
							externalIds: {
								...(matched.externalIds ?? {}),
								...(refId ? { flixer: refId } : {}),
								person_name: personName.trim().toLowerCase(),
							},
							...(missingOverview ? { overview: existing.biography!.trim() } : {}),
							...(missingTagline ? { tagline: existing.description!.trim() } : {}),
							...(missingImage ? { images: [{ kind: "portrait", url: existing.image }] } : {}),
						}),
						signal: AbortSignal.timeout(8_000),
					}).catch(() => undefined);
				}
			}
			return saved;
		}

		// No match on FlixerDB: contribute only when we have local data, and store the returned FlixerDB ID locally.
		if (options?.contributeMissing && existing && (existing.biography?.trim() || existing.description?.trim() || existing.image)) {
			const contributeRes = await fetch(`${base}/v1/contribute/item`, {
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify({
					kind: primaryKind,
					title: personName.trim(),
					externalIds: {
						...(existing.providerIds ?? {}),
						person_name: personName.trim().toLowerCase(),
					},
					...(existing.biography?.trim() ? { overview: existing.biography.trim() } : {}),
					...(existing.description?.trim() ? { tagline: existing.description.trim() } : {}),
					...(existing.image && allowedPersonImage(existing.image) ? { images: [{ kind: "portrait", url: existing.image }] } : {}),
				}),
				signal: AbortSignal.timeout(8_000),
			}).catch(() => null);
			if (contributeRes?.ok) {
				const created = (await contributeRes.json().catch(() => null)) as { shortId?: string; slug?: string; id?: string } | null;
				const newId = created?.shortId || created?.slug || created?.id;
				if (newId) {
					const mergedIds = { ...(existing.providerIds ?? {}), flixer: newId };
					const row = repository.create({
						...existing,
						providerIds: mergedIds,
						sourceUrl: existing.sourceUrl ?? `https://db.flixer.dev/title/${encodeURIComponent(newId)}`,
					});
					return await repository.save(row);
				}
			}
		}

		return existing;
	}

	async deletePersonImage(id: string): Promise<{ profile: PersonProfileView | null; hasImage: boolean }> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		const personId = id.toLowerCase();
		await this.indexer.deletePersonImage(personId).catch(() => undefined);
		const repository = this.dataSource.getRepository(PersonProfile);
		const existing = await repository.findOneBy({ personId });
		if (existing) {
			existing.image = null;
			existing.fetchedAt = new Date();
			await repository.update({ personId }, { image: null, fetchedAt: existing.fetchedAt });
		}
		const creditHasImage = await this.dataSource
			.getRepository(MediaCredit)
			.createQueryBuilder("credit")
			.where("credit.person_id = :personId AND credit.image IS NOT NULL", { personId })
			.getExists();
		return { profile: existing ? toProfileView(existing) : null, hasImage: creditHasImage };
	}

	async personTracks(
		id: string,
		policy: AccessPolicy,
	): Promise<Array<{ id: string; title: string; artist: string | null; albumId: string | null; albumTitle: string | null; year: number | null; durationSeconds: number | null; poster: number | null; updatedAt: string }>> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Person not found.");
		}
		const personId = id.toLowerCase();
		const albumQuery = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.innerJoin(MediaCredit, "credit", "credit.item_id = item.id AND credit.person_id = :personId", { personId })
			.where("item.is_placeholder = false")
			.andWhere("item.type = :albumType", { albumType: "album" });
		this.access.restrict(albumQuery, "item", policy, { content: true });
		const albums = await albumQuery.orderBy("item.year", "DESC", "NULLS LAST").addOrderBy("item.title", "ASC").getMany();
		const albumMap = new Map(albums.map((a) => [a.id, a]));
		const albumIds = albums.map((a) => a.id);
		const creditRows = await this.dataSource.getRepository(MediaCredit).find({ where: { personId }, select: { itemId: true } });
		const creditedIds = creditRows.map((c) => c.itemId);
		if (albumIds.length === 0 && creditedIds.length === 0) {
			return [];
		}

		const trackQuery = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("track")
			.where("track.is_placeholder = false")
			.andWhere("track.type = :trackType", { trackType: "track" });
		if (albumIds.length > 0 && creditedIds.length > 0) {
			trackQuery.andWhere("(track.parent_id IN (:...albumIds) OR track.id IN (:...creditedIds))", { albumIds, creditedIds });
		} else if (albumIds.length > 0) {
			trackQuery.andWhere("track.parent_id IN (:...albumIds)", { albumIds });
		} else {
			trackQuery.andWhere("track.id IN (:...creditedIds)", { creditedIds });
		}
		this.access.restrict(trackQuery, "track", policy, { content: true });
		const tracks = await trackQuery.orderBy("track.title", "ASC").getMany();

		const missingAlbumIds = Array.from(new Set(tracks.map((t) => t.parentId).filter((pid): pid is string => Boolean(pid) && !albumMap.has(pid))));
		if (missingAlbumIds.length > 0) {
			const extraAlbums = await this.dataSource.getRepository(MediaItem).findBy({ id: In(missingAlbumIds) });
			for (const a of extraAlbums) albumMap.set(a.id, a);
		}

		return tracks.map((t) => {
			const album = t.parentId ? albumMap.get(t.parentId) : undefined;
			const meta = (t.metadata ?? {}) as Record<string, unknown>;
			const tech = (t.technical ?? {}) as Record<string, unknown>;
			const artist = typeof meta.artist === "string" ? meta.artist : typeof meta.albumArtist === "string" ? meta.albumArtist : null;
			const durationSeconds = typeof tech.duration === "number" ? tech.duration : typeof meta.duration === "number" ? meta.duration : null;
			const albumPoster = album ? imageIndex(album.images, ["poster"]) : null;
			const trackPoster = imageIndex(t.images, ["poster"]);
			return {
				id: t.id,
				title: t.title,
				artist,
				albumId: album?.id ?? t.parentId ?? null,
				albumTitle: album?.title ?? (typeof meta.album === "string" ? meta.album : null),
				year: t.year ?? album?.year ?? null,
				durationSeconds,
				poster: trackPoster ?? albumPoster,
				updatedAt: (album?.updatedAt ?? t.updatedAt)?.toISOString?.() ?? new Date().toISOString(),
			};
		});
	}

	/** A person's photo, taken from the first credit that has one, scaled to the requested width. */
	async personImage(id: string, width?: number): Promise<{ data: Buffer; mime: string }> {
		if (!UUID_PATTERN.test(id)) {
			throw new NotFound("Image not found.");
		}
		const credits = await this.dataSource.getRepository(MediaCredit).createQueryBuilder("credit").where("credit.person_id = :id AND credit.image IS NOT NULL", { id: id.toLowerCase() }).orderBy("credit.position", "ASC").limit(10).getMany();
		const tried = new Set<string>();
		let lastError: unknown;
		const tryImage = async (value: unknown) => {
			const url = allowedPersonImage(value);
			if (!url || tried.has(url)) return null;
			tried.add(url);
			try {
				return await resizeImage(() => this.loadPersonPhoto(id.toLowerCase(), url), `person:${url}:${Math.floor(Date.now() / 86_400_000)}`, normalizeWidth(width));
			} catch (error) {
				lastError = error;
				return null;
			}
		};
		const profile = await this.dataSource.getRepository(PersonProfile).findOneBy({ personId: id.toLowerCase() });
		if (profile?.image === `local:${id.toLowerCase()}`) {
			const personId = id.toLowerCase();
			try {
				return await resizeImage(
					async () => (await readLocalPersonImage(personId)) ?? this.indexer.getCachedPersonImage(personId),
					`person:local:${personId}:${profile.fetchedAt.getTime()}`,
					normalizeWidth(width),
				);
			} catch (error) {
				lastError = error;
			}
		}
		const profileImage = await tryImage(profile?.image);
		if (profileImage) return profileImage;
		for (const credit of credits) {
			const image = await tryImage(credit.image);
			if (image) return image;
		}
		if (tried.size > 0) {
			const items = await this.dataSource.getRepository(MediaItem).createQueryBuilder("item").innerJoin(MediaCredit, "credit", "credit.item_id = item.id").select(["item.id", "item.metadata"]).where("credit.person_id = :id", { id: id.toLowerCase() }).limit(50).getMany();
			for (const item of items) {
				for (const list of [item.metadata?.cast, item.metadata?.crew]) {
					if (!Array.isArray(list)) continue;
					for (const entry of list) {
						const person = entry as { name?: unknown; fallbackImage?: unknown } | null;
						if (typeof person?.name !== "string" || personIdOf(person.name) !== id.toLowerCase()) continue;
						const image = await tryImage(person.fallbackImage);
						if (image) return image;
					}
				}
			}
		}
		if (tried.size === 0) {
			const artist = await this.dataSource
				.getRepository(MediaCredit)
				.createQueryBuilder("credit")
				.where("credit.person_id = :id AND credit.role IN (:...roles)", { id: id.toLowerCase(), roles: ["artist", "albumArtist"] })
				.getOne();
			if (artist) {
				const image = await tryImage((await this.profileOf(artist.personId, artist.name, "artist"))?.image);
				if (image) return image;
			}
		}
		if (lastError) throw lastError;
		throw new NotFound("Image not found.");
	}

	/** Prefers the indexer's on-disk cache, and goes straight to the provider only when the indexer is unreachable. */
	private async loadPersonPhoto(id: string, url: string): Promise<{ data: Buffer; mime: string }> {
		try {
			return await this.indexer.fetchPersonImage(id, url);
		} catch {
			return fetchPersonImage(url);
		}
	}

	private toCard(item: MediaItem): HomeCard {
		return {
			id: item.id,
			type: item.type,
			title: item.title,
			year: item.year,
			poster: imageIndex(item.images, ["poster"]),
			backdrop: imageIndex(item.images, ["backdrop", "thumb"]),
			posterBlurhash: imageBlurhash(item.images, ["poster"]),
			backdropBlurhash: imageBlurhash(item.images, ["backdrop", "thumb"]),
			logo: imageIndex(item.images, ["logo"]),
			...(item.type === "track" ? { lyricsStatus: lyricsStatusById.get(item.id) ?? "none" } : {}),
			updatedAt: item.updatedAt,
		};
	}

	private async popular(types: MediaItemType[], limit: number, policy: AccessPolicy, userId: string, extraWhere?: string): Promise<HomeCard[]> {
		const query = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.leftJoin(MediaPopularity, "pop", "pop.item_id = item.id")
			.select(["item.id", "item.type", "item.title", "item.year", "item.images", "item.updatedAt"])
			.where("item.is_placeholder = false")
			.andWhere("item.type IN (:...types)", { types })
			.setParameter("popUserId", userId)
			.orderBy(popularityOrderSql("item", "pop", "popUserId"), "DESC")
			.addOrderBy("item.created_at", "DESC")
			.addOrderBy("item.title", "ASC")
			.limit(limit);
		if (extraWhere) query.andWhere(extraWhere);
		const items = await this.access.restrict(query, "item", policy).getMany();
		return this.access.shape(
			policy,
			items.map((item) => this.toCard(item)),
		);
	}

	private async libraries(policy: AccessPolicy): Promise<HomeLibrary[]> {
		const all = await this.dataSource.getRepository(MediaLibrary).find({ order: { name: "ASC" } });
		const libraries = policy.enforced && policy.libraryIds ? all.filter((library) => policy.libraryIds?.includes(library.id)) : all;

		const countQuery = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").select("item.library_id", "libraryId").addSelect("COUNT(*)", "count").where("item.is_placeholder = false").andWhere("item.type IN (:...types)", { types: TOP_LEVEL_TYPES }).groupBy("item.library_id");
		const counts = libraries.length > 0 ? await this.access.restrict(countQuery, "item", policy).getRawMany<{ libraryId: string; count: string }>() : [];
		const countByLibrary = new Map(counts.map((row) => [row.libraryId, Number(row.count)]));

		const localHomeLibs: HomeLibrary[] = await Promise.all(
			libraries.map(async (library) => {
				const recentQuery = this.dataSource.getRepository(MediaItem).createQueryBuilder("item").select(["item.id", "item.images", "item.updatedAt"]).where("item.library_id = :libraryId", { libraryId: library.id }).andWhere("item.is_placeholder = false").andWhere("item.type IN (:...types)", { types: TOP_LEVEL_TYPES }).orderBy("item.created_at", "DESC").limit(12);
				const recent = await this.access.restrict(recentQuery, "item", policy, { content: true }).getMany();

				let cover: HomeLibrary["cover"] = null;
				for (const item of recent) {
					const index = imageIndex(item.images, ["backdrop", "thumb", "poster"]);
					if (index !== null) {
						cover = { itemId: item.id, index, blurhash: imageBlurhash(item.images, ["backdrop", "thumb", "poster"]), updatedAt: item.updatedAt };
						break;
					}
				}
				return {
					id: library.id,
					name: library.name,
					type: library.type,
					itemCount: countByLibrary.get(library.id) ?? 0,
					cover,
				};
			}),
		);

		const connectedBuddies = await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		if (connectedBuddies.length === 0) {
			return localHomeLibs;
		}
		const remoteLibs = await this.dataSource.getRepository(RemoteMediaLibrary).findBy({
			buddyServerId: In(connectedBuddies.map((b) => b.id)),
			available: true,
		});
		const seenKeys = new Set(localHomeLibs.map((l) => `${l.type}:${l.name.toLowerCase()}`));
		for (const rLib of remoteLibs) {
			const key = `${rLib.type}:${rLib.name.toLowerCase()}`;
			if (seenKeys.has(key)) continue;
			seenKeys.add(key);
			const itemCount = await this.dataSource.getRepository(RemoteMediaItem).count({
				where: { buddyServerId: rLib.buddyServerId, remoteLibraryId: rLib.remoteLibraryId, available: true },
			});
			const recentRemote = await this.dataSource.getRepository(RemoteMediaItem).find({
				where: { buddyServerId: rLib.buddyServerId, remoteLibraryId: rLib.remoteLibraryId, available: true, type: In(TOP_LEVEL_TYPES) },
				order: { remoteUpdatedAt: "DESC" },
				take: 10,
			});
			let cover: HomeLibrary["cover"] = null;
			for (const rItem of recentRemote) {
				const idx = remoteImageIndex(rItem.images, ["backdrop", "thumb", "poster"]);
				if (idx !== null) {
					cover = { itemId: rItem.id, index: idx, blurhash: remoteImageBlurhash(rItem.images, ["backdrop", "thumb", "poster"]), updatedAt: rItem.remoteUpdatedAt };
					break;
				}
			}
			localHomeLibs.push({
				id: rLib.id,
				name: rLib.name,
				type: rLib.type,
				itemCount,
				cover,
			});
		}
		return localHomeLibs;
	}

	/** Newest items first; with a user, titles they have marked (or finished) watching are left out. */
	private async latest(types: MediaItemType[], limit: number, policy: AccessPolicy, userId?: string) {
		const query = this.dataSource.getRepository(MediaItem).createQueryBuilder("item");
		if (types.includes("audiobook")) query.andWhere(AUDIOBOOK_WITHOUT_BOOK_SQL);
		this.access.restrict(query, "item", policy, { content: true });
		if (userId) {
			const hasMovieOrVideo = types.includes("movie") || types.includes("video");
			const hasSeries = types.includes("series");
			if (hasMovieOrVideo) {
				query.andWhere(
					// RAW SQL: exclude movies/videos marked completed in watch_progress for this user
					`(item.type NOT IN ('movie', 'video') OR NOT EXISTS (SELECT 1 FROM watch_progress w WHERE w.user_id = :userId AND w.item_id = item.id AND w.completed = true))`,
					{ userId },
				);
			}
			if (hasSeries) {
				query.andWhere(
					// RAW SQL: exclude series whose non-placeholder episodes are all completed in watch_progress, scoped to series with >= 1 completed episode
					`(item.type <> 'series' OR item.id NOT IN (
						SELECT s.parent_id
						FROM media_items s
						JOIN media_items e ON e.parent_id = s.id AND e.type = 'episode' AND e.is_placeholder = false
						LEFT JOIN watch_progress w ON w.user_id = :userId AND w.item_id = e.id AND w.completed = true
						WHERE s.parent_id IN (
							SELECT DISTINCT s2.parent_id
							FROM watch_progress w2
							JOIN media_items e2 ON e2.id = w2.item_id AND e2.type = 'episode' AND e2.is_placeholder = false
							JOIN media_items s2 ON s2.id = e2.parent_id
							WHERE w2.user_id = :userId AND w2.completed = true AND s2.parent_id IS NOT NULL
						)
						GROUP BY s.parent_id
						HAVING count(*) = count(w.item_id)
					))`,
					{ userId },
				);
			}
		}
		const { entities, raw } = await query.select(["item.id", "item.type", "item.title", "item.year", "item.images", "item.createdAt", "item.updatedAt"]).addSelect("item.metadata ->> 'tagline'", "tagline").addSelect("item.metadata ->> 'overview'", "overview").addSelect("item.metadata ->> 'contentRating'", "rating").addSelect("item.metadata ->> 'runtime'", "runtime").andWhere("item.is_placeholder = false").andWhere("item.type IN (:...types)", { types }).orderBy("item.created_at", "DESC").limit(limit).getRawAndEntities();

		return entities.map((item, index) => {
			const row = raw[index] as {
				tagline: string | null;
				overview: string | null;
				rating: string | null;
				runtime: string | null;
			};
			const runtime = Number.parseInt(row.runtime ?? "", 10);
			const card: HomeCard = {
				id: item.id,
				type: item.type,
				title: item.title,
				year: item.year,
				poster: imageIndex(item.images, ["poster"]),
				backdrop: imageIndex(item.images, ["backdrop", "thumb"]),
				posterBlurhash: imageBlurhash(item.images, ["poster"]),
				backdropBlurhash: imageBlurhash(item.images, ["backdrop", "thumb"]),
				logo: imageIndex(item.images, ["logo"]),
				updatedAt: item.updatedAt,
			};
			return {
				...card,
				createdAt: item.createdAt,
				raw: {
					tagline: row.tagline || null,
					overview: row.overview || null,
					rating: row.rating || null,
					runtimeMinutes: Number.isFinite(runtime) && runtime > 0 ? runtime : null,
				},
			};
		});
	}
}
