import { Inject, Injectable, logger } from "@tsed/di";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { MediaPopularity } from "../../entities/mediaPopularity.entity.js";
import { Setting } from "../../entities/setting.entity.js";
import { INDEXER_LANGUAGE_KEY, INDEXER_PROVIDERS_KEY } from "../indexer/indexerSettingsService.js";
import { normalizeTitle } from "../requests/externalMetadata.js";

const TMDB_API = "https://api.themoviedb.org/3";
const DISCOGS_API = "https://api.discogs.com";
const OPENLIBRARY_API = "https://openlibrary.org";
const USER_AGENT = "Flixer/1.0 (+https://flixer.dev)";
const FETCH_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

type Json = Record<string, unknown>;

export interface PopularitySignal {
	rankScore: number;
}

export function normalizeExternalRankScore(rankIndex: number, totalCount: number): number {
	if (totalCount <= 1) return 100;
	const ratio = Math.max(0, Math.min(1, rankIndex / (totalCount - 1)));
	return Math.round((100 - ratio * 60) * 100) / 100;
}

export function fallbackRatingScore(metadata: Record<string, unknown> | null | undefined): number {
	const ratings = metadata?.ratings;
	if (!ratings || typeof ratings !== "object" || Array.isArray(ratings)) return 0;
	const values = Object.values(ratings as Record<string, unknown>).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
	if (values.length === 0) return 0;
	const best = Math.max(...values);
	// Normalize 0–10 rating into a 0–35 baseline so active trending/popular matches always rank above unranked items.
	const normalized = best <= 10 ? best * 3.5 : Math.min(35, best * 0.35);
	return Math.round(normalized * 100) / 100;
}

export function computeCombinedPopularityScore(options: {
	globalScore: number;
	watcherUserIds: string[];
	currentUserId: string;
	seenByUser: boolean;
}): number {
	const otherWatchers = options.watcherUserIds.filter((id) => id !== options.currentUserId).length;
	const localScore = Math.min(100, otherWatchers * 25) * 1.5;
	const unseenBoost = options.seenByUser ? 0 : 1000;
	return unseenBoost + localScore + options.globalScore;
}

export function popularityOrderSql(itemAlias: string, popAlias: string, userIdParam: string): string {
	return (
		`(CASE WHEN :${userIdParam}::uuid = ANY(COALESCE(${popAlias}.watcher_user_ids, '{}'::uuid[])) ` +
		`OR EXISTS (SELECT 1 FROM watch_progress wp WHERE wp.user_id = :${userIdParam} AND wp.item_id = ${itemAlias}.id AND wp.completed = true) ` +
		`THEN 0 ELSE 1000 END) ` +
		`+ (LEAST(100, cardinality(array_remove(COALESCE(${popAlias}.watcher_user_ids, '{}'::uuid[]), :${userIdParam}::uuid)) * 25) * 1.5) ` +
		`+ COALESCE(${popAlias}.global_score, 0)`
	);
}

function asRecord(value: unknown): Json {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function asList(value: unknown): Json[] {
	return Array.isArray(value) ? value.map(asRecord) : [];
}

function normalizeWorkKey(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const match = /\/works\/(OL\w+)/i.exec(trimmed);
	return (match ? match[1] : trimmed).toUpperCase();
}

@Injectable()
export class PopularMediaService {
	private refreshInFlight: Promise<void> | null = null;

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	async ensureFreshCache(): Promise<void> {
		if (this.refreshInFlight) return;
		try {
			const latest = await runWithoutRls(() =>
				this.dataSource
					.getRepository(MediaPopularity)
					.createQueryBuilder("p")
					.select("MAX(p.updatedAt)", "latest")
					.getRawOne<{ latest: Date | string | null }>(),
			);
			const updatedAt = latest?.latest ? new Date(latest.latest).getTime() : 0;
			if (!updatedAt || Date.now() - updatedAt > CACHE_TTL_MS) {
				void this.refreshDailyCache().catch((error) => {
					logger().warn("[popular] background cache refresh failed", error);
				});
			}
		} catch (error) {
			logger().warn("[popular] could not check cache freshness", error);
		}
	}

	async refreshDailyCache(): Promise<{ updated: number }> {
		if (this.refreshInFlight) {
			await this.refreshInFlight;
			return { updated: 0 };
		}
		let updatedCount = 0;
		const run = (async () => {
			await runWithoutRls(async () => {
				const config = await this.loadProviderConfig();
				const [tmdbMovies, tmdbShows, discogsAlbums, openLibraryWorks, items, watcherMap] = await Promise.all([
					this.fetchTmdbPopular("movie", config.tmdbKey, config.language),
					this.fetchTmdbPopular("tv", config.tmdbKey, config.language),
					this.fetchDiscogsPopular(config.discogsToken),
					this.fetchOpenLibraryTrending(),
					this.dataSource
						.getRepository(MediaItem)
						.createQueryBuilder("item")
						.select(["item.id", "item.type", "item.title", "item.providerIds", "item.metadata"])
						.where("item.isPlaceholder = false")
						.andWhere("item.type IN (:...types)", { types: ["movie", "video", "series", "album", "book", "audiobook"] })
						.getMany(),
					this.loadServerWatcherMap(),
				]);

				const rows = items.map((item) => {
					const providerIds = (item.providerIds ?? {}) as Record<string, unknown>;
					let globalScore = 0;

					if (item.type === "movie" || item.type === "video") {
						const tmdbId = typeof providerIds.tmdb === "string" ? providerIds.tmdb : typeof providerIds.tmdb === "number" ? String(providerIds.tmdb) : null;
						globalScore = (tmdbId ? tmdbMovies.get(tmdbId) : undefined) ?? fallbackRatingScore(item.metadata);
					} else if (item.type === "series") {
						const tmdbId = typeof providerIds.tmdb === "string" ? providerIds.tmdb : typeof providerIds.tmdb === "number" ? String(providerIds.tmdb) : null;
						globalScore = (tmdbId ? tmdbShows.get(tmdbId) : undefined) ?? fallbackRatingScore(item.metadata);
					} else if (item.type === "album") {
						const discogsId = typeof providerIds.discogs === "string" ? providerIds.discogs : typeof providerIds.discogs === "number" ? String(providerIds.discogs) : null;
						const titleKey = normalizeTitle(item.title);
						globalScore = (discogsId ? discogsAlbums.byId.get(discogsId) : undefined) ?? discogsAlbums.byTitle.get(titleKey) ?? fallbackRatingScore(item.metadata);
					} else if (item.type === "book" || item.type === "audiobook") {
						const olKey = normalizeWorkKey(providerIds.openlibrary);
						const titleKey = normalizeTitle(item.title);
						globalScore = (olKey ? openLibraryWorks.byKey.get(olKey) : undefined) ?? openLibraryWorks.byTitle.get(titleKey) ?? fallbackRatingScore(item.metadata);
					}

					const watcherUserIds = [...(watcherMap.get(item.id) ?? new Set<string>())];
					return {
						itemId: item.id,
						globalScore,
						watcherUserIds,
						updatedAt: new Date(),
					};
				});

				if (rows.length === 0) return;

				await this.dataSource.transaction(async (manager) => {
					const chunkSize = 500;
					for (let i = 0; i < rows.length; i += chunkSize) {
						await manager
							.createQueryBuilder()
							.insert()
							.into(MediaPopularity)
							.values(rows.slice(i, i + chunkSize))
							.orUpdate(["global_score", "watcher_user_ids", "updated_at"], ["item_id"])
							.execute();
					}
				});
				updatedCount = rows.length;
			});
		})();

		this.refreshInFlight = run;
		try {
			await run;
			return { updated: updatedCount };
		} finally {
			this.refreshInFlight = null;
		}
	}

	private async loadProviderConfig(): Promise<{ tmdbKey: string; discogsToken: string; language: string }> {
		const rows = await this.dataSource.getRepository(Setting).find();
		const value = (key: string) => rows.find((row) => row.key === key)?.value;
		const providers = asRecord(value(INDEXER_PROVIDERS_KEY));
		const key = (name: string) => {
			const provider = asRecord(providers[name]);
			return provider.enabled !== false && typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
		};
		const language = value(INDEXER_LANGUAGE_KEY);
		return {
			tmdbKey: key("tmdb"),
			discogsToken: key("discogs"),
			language: typeof language === "string" ? language : "en",
		};
	}

	private async fetchJson(url: URL, headers: Record<string, string> = {}): Promise<Json | null> {
		try {
			const response = await fetch(url, {
				headers: { accept: "application/json", "user-agent": USER_AGENT, ...headers },
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			if (!response.ok) return null;
			return asRecord(await response.json());
		} catch {
			return null;
		}
	}

	private async fetchTmdbPopular(kind: "movie" | "tv", apiKey: string, language: string): Promise<Map<string, number>> {
		const scores = new Map<string, number>();
		if (!apiKey) return scores;

		const orderedIds: string[] = [];
		const endpoints = [
			`/${kind === "movie" ? "trending/movie/week" : "trending/tv/week"}`,
			`/${kind}/popular`,
		];
		for (const endpoint of endpoints) {
			for (const page of ["1", "2"]) {
				const url = new URL(`${TMDB_API}${endpoint}`);
				url.searchParams.set("api_key", apiKey);
				url.searchParams.set("language", language);
				url.searchParams.set("page", page);
				const body = await this.fetchJson(url);
				for (const entry of asList(body?.results)) {
					const id = entry.id;
					if (typeof id === "number" || typeof id === "string") {
						const key = String(id);
						if (!orderedIds.includes(key)) orderedIds.push(key);
					}
				}
			}
		}

		orderedIds.forEach((id, index) => {
			scores.set(id, normalizeExternalRankScore(index, orderedIds.length));
		});
		return scores;
	}

	private async fetchDiscogsPopular(token: string): Promise<{ byId: Map<string, number>; byTitle: Map<string, number> }> {
		const byId = new Map<string, number>();
		const byTitle = new Map<string, number>();
		if (!token) return { byId, byTitle };

		const url = new URL(`${DISCOGS_API}/database/search`);
		url.searchParams.set("type", "master");
		url.searchParams.set("sort", "have");
		url.searchParams.set("sort_order", "desc");
		url.searchParams.set("per_page", "50");
		const body = await this.fetchJson(url, { authorization: `Discogs token=${token}` });
		const results = asList(body?.results);
		results.forEach((entry, index) => {
			const score = normalizeExternalRankScore(index, results.length);
			const id = entry.id;
			if ((typeof id === "number" || typeof id === "string") && !byId.has(String(id))) {
				byId.set(String(id), score);
			}
			const rawTitle = typeof entry.title === "string" ? entry.title : "";
			const albumTitle = rawTitle.includes(" - ") ? rawTitle.split(" - ").slice(1).join(" - ") : rawTitle;
			const normalized = normalizeTitle(albumTitle);
			if (normalized && !byTitle.has(normalized)) byTitle.set(normalized, score);
		});
		return { byId, byTitle };
	}

	private async fetchOpenLibraryTrending(): Promise<{ byKey: Map<string, number>; byTitle: Map<string, number> }> {
		const byKey = new Map<string, number>();
		const byTitle = new Map<string, number>();
		const works: Json[] = [];
		for (const window of ["daily", "weekly"]) {
			const url = new URL(`${OPENLIBRARY_API}/trending/${window}.json`);
			url.searchParams.set("limit", "100");
			const body = await this.fetchJson(url);
			for (const entry of asList(body?.works)) {
				works.push(entry);
			}
		}
		works.forEach((entry, index) => {
			const score = normalizeExternalRankScore(index, works.length);
			const key = normalizeWorkKey(entry.key);
			if (key && !byKey.has(key)) byKey.set(key, score);
			const title = typeof entry.title === "string" ? normalizeTitle(entry.title) : "";
			if (title && !byTitle.has(title)) byTitle.set(title, score);
		});
		return { byKey, byTitle };
	}

	private async loadServerWatcherMap(): Promise<Map<string, Set<string>>> {
		const watchers = new Map<string, Set<string>>();
		const add = (itemId: string | null | undefined, userId: string | null | undefined) => {
			if (!itemId || !userId) return;
			let set = watchers.get(itemId);
			if (!set) {
				set = new Set<string>();
				watchers.set(itemId, set);
			}
			set.add(userId);
		};

		// RAW SQL: aggregates distinct watchers/listeners across direct items, series episodes, and album tracks.
		const rows = await this.dataSource.query<Array<{ item_id: string; user_id: string }>>(`
			SELECT wp.item_id, wp.user_id FROM watch_progress wp
			UNION
			SELECT ph.item_id, ph.user_id FROM playback_history ph WHERE ph.item_id IS NOT NULL
			UNION
			SELECT COALESCE(season.parent_id, ep.parent_id) AS item_id, wp.user_id
			FROM watch_progress wp
			JOIN media_items ep ON ep.id = wp.item_id AND ep.type = 'episode'
			LEFT JOIN media_items season ON season.id = ep.parent_id AND season.type = 'season'
			WHERE COALESCE(season.parent_id, ep.parent_id) IS NOT NULL
			UNION
			SELECT COALESCE(season.parent_id, ep.parent_id) AS item_id, ph.user_id
			FROM playback_history ph
			JOIN media_items ep ON ep.id = ph.item_id AND ep.type = 'episode'
			LEFT JOIN media_items season ON season.id = ep.parent_id AND season.type = 'season'
			WHERE COALESCE(season.parent_id, ep.parent_id) IS NOT NULL
			UNION
			SELECT COALESCE(track.parent_id, track.id) AS item_id, le.user_id
			FROM listening_events le
			JOIN media_items track ON track.id = le.item_id
		`);

		for (const row of rows) {
			add(row.item_id, row.user_id);
		}
		return watchers;
	}
}
