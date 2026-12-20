import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import type { RequestMediaType } from "../../entities/mediaRequest.entity.js";
import { Setting } from "../../entities/setting.entity.js";
import { discogsImagePath, tmdbImagePath } from "./tmdbImageCache.js";
import { INDEXER_LANGUAGE_KEY, INDEXER_PROVIDERS_KEY } from "../indexer/indexerSettingsService.js";
import { type DiscoverSection, type ExternalCardType, type ExternalMediaCard, type ExternalMediaDetail, cleanDiscogsArtist, normalizeTitle, splitDiscogsTitle, yearOf } from "./externalMetadata.js";

const TMDB_API = "https://api.themoviedb.org/3";
const DISCOGS_API = "https://api.discogs.com";
const TIMEOUT_MS = 10_000;
const USER_AGENT = "Flixer/1.0 (+https://flixer.dev)";

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function asList(value: unknown): Json[] {
	return Array.isArray(value) ? value.map(asRecord) : [];
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function image(path: unknown, size: string): string | null {
	return typeof path === "string" && path.startsWith("/") ? tmdbImagePath(size, path.slice(1)) : null;
}

/** Looks titles up on TMDB (movies and shows) and Discogs (albums) for things that are not in the library yet. */
@Injectable()
export class ExternalMetadataService {
	private readonly movieCollectionCache = new Map<string, { id: string; name: string; poster: string | null } | null>();

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	private async providerConfig(): Promise<{ tmdbKey: string; discogsToken: string; language: string }> {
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

	async isConfigured(): Promise<{ tmdb: boolean; discogs: boolean }> {
		const { tmdbKey, discogsToken } = await this.providerConfig();
		return { tmdb: tmdbKey !== "", discogs: discogsToken !== "" };
	}

	private async get(url: URL, headers: Record<string, string> = {}): Promise<Json> {
		let response: Response;
		try {
			response = await fetch(url, {
				headers: { accept: "application/json", "user-agent": USER_AGENT, ...headers },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch {
			throw new BadRequest("The metadata provider could not be reached.");
		}
		if (response.status === 404) {
			throw new NotFound("Not found at the metadata provider.");
		}
		if (!response.ok) {
			throw new BadRequest(`The metadata provider answered with HTTP ${response.status}. Check its API key under Providers.`);
		}
		return asRecord(await response.json());
	}

	private async tmdb(path: string, params: Record<string, string> = {}): Promise<Json> {
		const { tmdbKey, language } = await this.providerConfig();
		if (!tmdbKey) {
			throw new BadRequest("TMDB is not configured. Add a TMDB API key under Providers.");
		}
		const url = new URL(`${TMDB_API}${path}`);
		url.searchParams.set("api_key", tmdbKey);
		url.searchParams.set("language", language);
		for (const [name, value] of Object.entries(params)) {
			url.searchParams.set(name, value);
		}
		return this.get(url);
	}

	/** Returns an embeddable YouTube trailer, preferring official releases. */
	async trailer(type: "movie" | "tv", id: string): Promise<{ key: string; name: string } | null> {
		if (!/^[1-9]\d*$/.test(id)) {
			throw new BadRequest("Invalid TMDB ID.");
		}
		const select = (body: Json) =>
			asList(body.results)
				.filter((video) => video.site === "YouTube" && video.type === "Trailer" && typeof video.key === "string" && /^[A-Za-z0-9_-]{11}$/.test(video.key))
				.sort((a, b) => Number(b.official === true) - Number(a.official === true) || String(b.published_at ?? "").localeCompare(String(a.published_at ?? "")))
				.map((video) => ({ key: video.key as string, name: text(video.name) ?? "Trailer" }))[0] ?? null;
		const path = `/${type}/${id}/videos`;
		const result = select(await this.tmdb(path));
		if (result) return result;
		const { language } = await this.providerConfig();
		return language.toLowerCase().startsWith("en") ? null : select(await this.tmdb(path, { language: "en-US" }));
	}

	private async discogs(path: string, params: Record<string, string> = {}): Promise<Json> {
		const { discogsToken } = await this.providerConfig();
		if (!discogsToken) {
			throw new BadRequest("Discogs is not configured. Add a Discogs token under Providers.");
		}
		const url = new URL(`${DISCOGS_API}${path}`);
		for (const [name, value] of Object.entries(params)) {
			url.searchParams.set(name, value);
		}
		return this.get(url, { authorization: `Discogs token=${discogsToken}` });
	}

	private tmdbCard(entry: Json, type: "movie" | "tv"): ExternalMediaCard | null {
		const id = entry.id;
		const title = text(type === "movie" ? entry.title : entry.name);
		if (typeof id !== "number" || !title) {
			return null;
		}
		return {
			source: "tmdb",
			type,
			id: String(id),
			title,
			year: yearOf(type === "movie" ? entry.release_date : entry.first_air_date),
			poster: image(entry.poster_path, "w342"),
			overview: text(entry.overview),
			status: "none",
			requestId: null,
		};
	}

	private discogsCard(entry: Json): ExternalMediaCard | null {
		const id = entry.master_id && entry.master_id !== 0 ? entry.master_id : entry.id;
		const label = text(entry.title);
		if ((typeof id !== "number" && typeof id !== "string") || !label) {
			return null;
		}
		const { artist, title } = splitDiscogsTitle(label);
		const cover = text(entry.cover_image) ?? text(entry.thumb);
		return {
			source: "discogs",
			type: "music",
			id: String(id),
			title,
			year: yearOf(entry.year),
			poster: cover && !cover.includes("spacer.gif") ? discogsImagePath(cover) : null,
			overview: artist,
			status: "none",
			requestId: null,
		};
	}

	private async movieCollection(movieId: string): Promise<{ id: string; name: string; poster: string | null } | null> {
		if (this.movieCollectionCache.has(movieId)) {
			return this.movieCollectionCache.get(movieId) ?? null;
		}
		try {
			const body = await this.tmdb(`/movie/${movieId}`);
			const col = asRecord(body.belongs_to_collection);
			const id = col.id;
			const name = text(col.name);
			const result = typeof id === "number" && name ? { id: String(id), name, poster: image(col.poster_path, "w342") } : null;
			if (this.movieCollectionCache.size >= 500) this.movieCollectionCache.clear();
			this.movieCollectionCache.set(movieId, result);
			return result;
		} catch {
			return null;
		}
	}

	private discogsArtistCard(entry: Json): ExternalMediaCard | null {
		const id = entry.id;
		const label = text(entry.title);
		if ((typeof id !== "number" && typeof id !== "string") || !label) {
			return null;
		}
		const name = cleanDiscogsArtist(label);
		if (!name) return null;
		const cover = text(entry.cover_image) ?? text(entry.thumb);
		return {
			source: "discogs",
			type: "artist",
			id: String(id),
			title: name,
			year: null,
			poster: cover && !cover.includes("spacer.gif") ? discogsImagePath(cover) : null,
			overview: null,
			status: "none",
			requestId: null,
		};
	}

	async search(
		query: string,
		type?: RequestMediaType,
		enabled: Record<"movie" | "tv" | "music" | "book" | "audiobook", boolean> = { movie: true, tv: true, music: true, book: true, audiobook: true },
	): Promise<ExternalMediaCard[]> {
		const config = await this.isConfigured();
		const wanted = (kind: "movie" | "tv" | "music" | "book" | "audiobook") => (!type || type === kind) && enabled[kind];
		const jobs: Array<Promise<ExternalMediaCard[]>> = [];

		if (config.tmdb && (wanted("movie") || wanted("tv"))) {
			jobs.push(
				this.tmdb("/search/multi", { query, include_adult: "false" }).then(async (body) => {
					const raw = asList(body.results)
						.filter((entry) => (entry.media_type === "movie" && wanted("movie")) || (entry.media_type === "tv" && wanted("tv")))
						.map((entry) => this.tmdbCard(entry, entry.media_type as "movie" | "tv"))
						.filter((card): card is ExternalMediaCard => card !== null)
						.slice(0, 24);
					const collections = await Promise.all(raw.map((card) => (card.type === "movie" ? this.movieCollection(card.id) : Promise.resolve(null))));
					const seenCollections = new Set<string>();
					const unified: ExternalMediaCard[] = [];
					for (let i = 0; i < raw.length; i++) {
						const card = raw[i];
						const col = collections[i];
						if (!col) {
							unified.push(card);
							continue;
						}
						if (seenCollections.has(col.id)) continue;
						seenCollections.add(col.id);
						unified.push({
							source: "tmdb",
							type: "collection",
							id: col.id,
							title: col.name,
							year: null,
							poster: col.poster ?? card.poster,
							overview: null,
							status: "none",
							requestId: null,
						});
					}
					return unified;
				}),
			);
		}
		if (wanted("book")) {
			jobs.push(this.searchOpenLibrary(query, "book"));
		} else if (wanted("audiobook")) {
			jobs.push(this.searchOpenLibrary(query, "audiobook"));
		}
		if (config.discogs && wanted("music")) {
			jobs.push(
				Promise.all([
					this.discogs("/database/search", { q: query, type: "artist", per_page: "12" }).catch(() => ({ results: [] })),
					this.discogs("/database/search", { q: query, type: "master", per_page: "24" }).catch(() => ({ results: [] })),
				]).then(([artistBody, masterBody]) => {
					const seenArtists = new Set<string>();
					const unified: ExternalMediaCard[] = [];
					for (const entry of asList(artistBody.results)) {
						const card = this.discogsArtistCard(entry);
						if (!card) continue;
						const key = normalizeTitle(card.title);
						if (!key || seenArtists.has(key)) continue;
						seenArtists.add(key);
						unified.push(card);
					}
					for (const entry of asList(masterBody.results)) {
						const card = this.discogsCard(entry);
						if (!card) continue;
						const artist = card.overview;
						if (!artist) {
							unified.push(card);
							continue;
						}
						const key = normalizeTitle(artist);
						if (!key || seenArtists.has(key)) continue;
						seenArtists.add(key);
						unified.push({
							source: "discogs",
							type: "artist",
							id: `name:${encodeURIComponent(artist)}`,
							title: artist,
							year: null,
							poster: card.poster,
							overview: null,
							status: "none",
							requestId: null,
						});
					}
					return unified;
				}),
			);
		}

		const settled = await Promise.allSettled(jobs);
		if (settled.length > 0 && settled.every((result) => result.status === "rejected")) {
			throw (settled[0] as PromiseRejectedResult).reason;
		}
		return settled.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
	}

	async discover(section: DiscoverSection): Promise<ExternalMediaCard[]> {
		const mapMovies = (body: Json) => asList(body.results).map((entry) => this.tmdbCard(entry, "movie"));
		const mapTv = (body: Json) => asList(body.results).map((entry) => this.tmdbCard(entry, "tv"));
		let cards: Array<ExternalMediaCard | null>;
		switch (section) {
			case "trending":
				cards = asList((await this.tmdb("/trending/all/week")).results)
					.filter((entry) => entry.media_type === "movie" || entry.media_type === "tv")
					.map((entry) => this.tmdbCard(entry, entry.media_type as "movie" | "tv"));
				break;
			case "movies":
				cards = mapMovies(await this.tmdb("/movie/popular"));
				break;
			case "tv":
				cards = mapTv(await this.tmdb("/tv/popular"));
				break;
			case "upcoming":
				cards = mapMovies(await this.tmdb("/movie/upcoming"));
				break;
			case "music": {
				const year = new Date().getFullYear();
				const body = await this.discogs("/database/search", {
					type: "master",
					sort: "have",
					sort_order: "desc",
					year: String(year - 1),
					per_page: "24",
				});
				cards = asList(body.results).map((entry) => this.discogsCard(entry));
				break;
			}
		}
		return cards.filter((card): card is ExternalMediaCard => card !== null);
	}

	async details(type: ExternalCardType, id: string): Promise<ExternalMediaDetail> {
		if (type === "artist") {
			return this.artistDetails(id);
		}
		if (type === "book" || type === "audiobook") {
			return this.openLibraryDetails(id, type);
		}
		if (!/^\d{1,12}$/.test(id)) {
			throw new BadRequest("Invalid id.");
		}
		if (type === "collection") {
			return this.collectionDetails(id);
		}
		return type === "music" ? this.albumDetails(id) : this.screenDetails(type, id);
	}

	private async collectionDetails(id: string): Promise<ExternalMediaDetail> {
		const body = await this.tmdb(`/collection/${id}`);
		const name = text(body.name);
		if (!name) {
			throw new NotFound("Collection not found at TMDB.");
		}
		const items = asList(body.parts)
			.map((part) => this.tmdbCard(part, "movie"))
			.filter((card): card is ExternalMediaCard => card !== null)
			.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999));
		return {
			source: "tmdb",
			type: "collection",
			id,
			title: name,
			year: null,
			poster: image(body.poster_path, "w342") ?? items[0]?.poster ?? null,
			overview: text(body.overview),
			status: "none",
			requestId: null,
			backdrop: image(body.backdrop_path, "w1280"),
			tagline: null,
			genres: [],
			runtimeMinutes: null,
			rating: null,
			cast: [],
			artist: null,
			seasons: null,
			tracklist: null,
			items,
		};
	}

	private async artistDetails(id: string): Promise<ExternalMediaDetail> {
		let artistId = id;
		if (id.startsWith("name:")) {
			let artistName = "";
			try {
				artistName = decodeURIComponent(id.slice(5)).trim();
			} catch {
				throw new BadRequest("Invalid artist name.");
			}
			if (!artistName) throw new BadRequest("Invalid artist name.");
			const search = await this.discogs("/database/search", { q: artistName, type: "artist", per_page: "1" });
			const first = asList(search.results)[0];
			if (!first || (typeof first.id !== "number" && typeof first.id !== "string")) {
				throw new NotFound("Artist not found at Discogs.");
			}
			artistId = String(first.id);
		} else if (!/^\d{1,12}$/.test(id)) {
			throw new BadRequest("Invalid id.");
		}
		const [artistBody, releasesBody] = await Promise.all([
			this.discogs(`/artists/${artistId}`),
			this.discogs(`/artists/${artistId}/releases`, { sort: "year", sort_order: "desc", per_page: "50" }),
		]);
		const rawName = text(artistBody.name);
		if (!rawName) {
			throw new NotFound("Artist not found at Discogs.");
		}
		const artistName = cleanDiscogsArtist(rawName);
		const images = asList(artistBody.images);
		const cover = text(images[0]?.uri) ?? text(images[0]?.resource_url);
		const seen = new Set<string>();
		const items: ExternalMediaCard[] = [];
		for (const release of asList(releasesBody.releases)) {
			if (release.type !== "master") continue;
			const releaseId = release.id;
			const title = text(release.title);
			if ((typeof releaseId !== "number" && typeof releaseId !== "string") || !title) continue;
			const key = String(releaseId);
			if (seen.has(key)) continue;
			seen.add(key);
			const thumb = text(release.thumb);
			items.push({
				source: "discogs",
				type: "music",
				id: key,
				title,
				year: yearOf(release.year),
				poster: thumb && !thumb.includes("spacer.gif") ? discogsImagePath(thumb) : null,
				overview: artistName,
				status: "none",
				requestId: null,
			});
		}
		return {
			source: "discogs",
			type: "artist",
			id: artistId,
			title: artistName,
			year: null,
			poster: cover && !cover.includes("spacer.gif") ? discogsImagePath(cover) : null,
			overview: text(artistBody.profile),
			status: "none",
			requestId: null,
			backdrop: null,
			tagline: null,
			genres: [],
			runtimeMinutes: null,
			rating: null,
			cast: [],
			artist: artistName,
			seasons: null,
			tracklist: null,
			items,
		};
	}

	private async screenDetails(type: "movie" | "tv", id: string): Promise<ExternalMediaDetail> {
		const body = await this.tmdb(`/${type}/${id}`, { append_to_response: "credits" });
		const card = this.tmdbCard(body, type);
		if (!card) {
			throw new NotFound("Not found at TMDB.");
		}
		const runtimes = Array.isArray(body.episode_run_time) ? body.episode_run_time : [];
		const runtime = typeof body.runtime === "number" ? body.runtime : typeof runtimes[0] === "number" ? runtimes[0] : null;
		const cast = asList(asRecord(body.credits).cast)
			.map((person) => text(person.name))
			.filter((name): name is string => name !== null)
			.slice(0, 12);
		return {
			...card,
			backdrop: image(body.backdrop_path, "w1280"),
			tagline: text(body.tagline),
			genres: asList(body.genres)
				.map((genre) => text(genre.name))
				.filter((name): name is string => name !== null),
			runtimeMinutes: runtime && runtime > 0 ? runtime : null,
			rating: typeof body.vote_average === "number" && body.vote_average > 0 ? Math.round(body.vote_average * 10) / 10 : null,
			cast,
			artist: null,
			seasons:
				type === "tv"
					? asList(body.seasons)
							.filter((season) => typeof season.season_number === "number" && season.season_number > 0)
							.map((season) => ({
								number: season.season_number as number,
								name: text(season.name) ?? `Season ${season.season_number}`,
								episodeCount: typeof season.episode_count === "number" ? season.episode_count : 0,
								status: "none" as const,
							}))
					: null,
			tracklist: null,
		};
	}

	private async albumDetails(id: string): Promise<ExternalMediaDetail> {
		const body = await this.discogs(`/masters/${id}`);
		const label = text(body.title);
		if (!label) {
			throw new NotFound("Not found at Discogs.");
		}
		const artists = asList(body.artists)
			.map((artist) => text(artist.name)?.replace(/\s*\(\d+\)$/, "") ?? null)
			.filter((name): name is string => name !== null);
		const images = asList(body.images);
		const cover = text(images[0]?.uri) ?? text(images[0]?.resource_url);
		return {
			source: "discogs",
			type: "music",
			id,
			title: label,
			year: yearOf(body.year),
			poster: discogsImagePath(cover),
			overview: text(body.notes),
			status: "none",
			requestId: null,
			backdrop: null,
			tagline: null,
			genres: [...(Array.isArray(body.genres) ? body.genres : []), ...(Array.isArray(body.styles) ? body.styles : [])].filter((entry): entry is string => typeof entry === "string"),
			runtimeMinutes: null,
			rating: null,
			cast: [],
			artist: artists.join(", ") || null,
			seasons: null,
			tracklist: asList(body.tracklist)
				.map((track) => text(track.title))
				.filter((title): title is string => title !== null),
		};
	}

	/** The TVDB id Sonarr needs for a TMDB show. */
	async tvdbIdOfShow(tmdbId: string): Promise<number | null> {
		const body = await this.tmdb(`/tv/${tmdbId}/external_ids`);
		return typeof body.tvdb_id === "number" ? body.tvdb_id : null;
	}

	async tvSeasonEpisodes(
		tmdbId: string,
		seasonNumber: number,
	): Promise<Array<{ seasonNumber: number; episodeNumber: number; title: string; airDate: string | null }>> {
		const body = await this.tmdb(`/tv/${tmdbId}/season/${seasonNumber}`).catch(() => null);
		if (!body) return [];
		return asList(body.episodes)
			.filter((ep) => typeof ep.episode_number === "number")
			.map((ep) => ({
				seasonNumber,
				episodeNumber: ep.episode_number as number,
				title: text(ep.name) ?? `Episode ${ep.episode_number}`,
				airDate: text(ep.air_date),
			}));
	}

	private async searchOpenLibrary(query: string, type: "book" | "audiobook"): Promise<ExternalMediaCard[]> {
		const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=12`;
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
			if (!res.ok) return [];
			const data = (await res.json()) as { docs?: Array<Record<string, unknown>> };
			return (data.docs ?? [])
				.map((doc): ExternalMediaCard | null => {
					const rawKey = text(doc.key);
					const id = rawKey?.replace(/^\/works\//, "").trim();
					const title = text(doc.title);
					if (!id || !title) return null;
					const authors = Array.isArray(doc.author_name) ? doc.author_name.filter((a): a is string => typeof a === "string") : [];
					const coverId = typeof doc.cover_i === "number" ? doc.cover_i : null;
					return {
						source: "openlibrary",
						type,
						id,
						title,
						year: typeof doc.first_publish_year === "number" ? doc.first_publish_year : null,
						poster: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-M.jpg` : null,
						overview: authors.length ? `By ${authors.join(", ")}` : null,
						status: "none",
						requestId: null,
					};
				})
				.filter((card): card is ExternalMediaCard => card !== null);
		} catch {
			return [];
		}
	}

	private async openLibraryDetails(id: string, type: "book" | "audiobook"): Promise<ExternalMediaDetail> {
		if (!/^OL\d+W$/i.test(id)) {
			throw new BadRequest("Invalid OpenLibrary work id.");
		}
		const res = await fetch(`https://openlibrary.org/works/${encodeURIComponent(id)}.json`, { signal: AbortSignal.timeout(8_000) });
		if (!res.ok) throw new NotFound("Book not found at OpenLibrary.");
		const body = (await res.json()) as Record<string, unknown>;
		const title = text(body.title);
		if (!title) throw new NotFound("Book not found at OpenLibrary.");
		const covers = Array.isArray(body.covers) ? body.covers.filter((c): c is number => typeof c === "number" && c > 0) : [];
		const desc = typeof body.description === "string" ? body.description : text((body.description as Record<string, unknown> | undefined)?.value);
		let authorName: string | null = null;
		const firstAuthorKey = text((asList(body.authors)[0]?.author as Record<string, unknown> | undefined)?.key);
		if (firstAuthorKey) {
			const aRes = await fetch(`https://openlibrary.org${firstAuthorKey}.json`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
			if (aRes?.ok) {
				const aBody = (await aRes.json().catch(() => null)) as Record<string, unknown> | null;
				authorName = text(aBody?.name);
			}
		}
		return {
			source: "openlibrary",
			type,
			id,
			title,
			year: yearOf(body.first_publish_date),
			poster: covers[0] ? `https://covers.openlibrary.org/b/id/${covers[0]}-L.jpg` : null,
			overview: desc,
			status: "none",
			requestId: null,
			backdrop: null,
			tagline: null,
			genres: Array.isArray(body.subjects) ? body.subjects.filter((s): s is string => typeof s === "string").slice(0, 6) : [],
			runtimeMinutes: null,
			rating: null,
			cast: [],
			artist: authorName,
			seasons: null,
			tracklist: null,
		};
	}
}
