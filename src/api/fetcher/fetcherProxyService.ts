import { access, constants } from "node:fs/promises";
import { Inject, Injectable } from "@tsed/di";
import { BadGateway, BadRequest, ServiceUnavailable } from "@tsed/exceptions";
import type { DataSource } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { MediaRequest } from "../../entities/mediaRequest.entity.js";
import { RequestService } from "../../entities/requestService.entity.js";
import { User } from "../../entities/user.entity.js";
import { MediaLibrariesService } from "../mediaLibraries/mediaLibrariesService.js";
import { NetworkSharesService } from "../networkShares/networkSharesService.js";
import { ExternalMetadataService } from "../requests/externalMetadataService.js";

@Injectable()
export class FetcherProxyService {
	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly libraries: MediaLibrariesService,
		private readonly shares: NetworkSharesService,
		private readonly metadata: ExternalMetadataService,
	) {}

	$onReady(): void {
		setTimeout(() => {
			void this.syncAllowedLibraries().catch(() => {});
		}, 5_000);
	}

	async listLibrariesWithAccess() {
		const [libs, shares] = await Promise.all([this.libraries.list(), this.shares.list()]);
		const shareReadOnly = new Map(shares.map((s) => [s.rootId, s.readOnly]));

		return Promise.all(
			libs.map(async (lib) => {
				const folders = await Promise.all(
					lib.folders.map(async (folder) => {
						let writable = false;
						let readOnly = shareReadOnly.get(folder.rootId) === true;
						if (!readOnly && folder.available) {
							try {
								await access(folder.location, constants.W_OK);
								writable = true;
							} catch {
								readOnly = true;
							}
						}
						return { ...folder, writable, readOnly };
					}),
				);
				const readOnly = folders.length === 0 || !folders.some((f) => f.writable);
				return { ...lib, folders, readOnly, writable: !readOnly };
			}),
		);
	}

	async resolveRootFolderId(mediaType: string, libraryId?: string | null): Promise<string | null> {
		const [libs, fetcherService] = await Promise.all([
			this.listLibrariesWithAccess(),
			this.dataSource
				.getRepository(RequestService)
				.findOne({ where: { kind: "fetcher", enabled: true }, order: { isDefault: "DESC", createdAt: "ASC" } })
				.catch(() => null),
		]);
		const allowedIds = Array.isArray(fetcherService?.allowedLibraryIds) && fetcherService.allowedLibraryIds.length > 0 ? new Set(fetcherService.allowedLibraryIds) : null;
		const typeMap: Record<string, string[]> = {
			movie: ["movies", "mixed"],
			series: ["tvshows", "mixed"],
			music: ["music", "mixed"],
			book: ["books", "mixed"],
		};
		const permittedLibs = allowedIds ? libs.filter((l) => allowedIds.has(l.id)) : libs;
		if (libraryId && allowedIds && !allowedIds.has(libraryId)) {
			throw new BadRequest("The selected library is not allowed in Flixer Fetcher's service configuration.");
		}
		const matchingLibs = permittedLibs.filter((l) => (typeMap[mediaType] ?? []).includes(l.type));
		const chosen = libraryId ? permittedLibs.find((l) => l.id === libraryId) : (matchingLibs.find((l) => l.writable) ?? matchingLibs[0]);

		if (chosen?.readOnly) {
			throw new BadRequest(`Library '${chosen.name}' is read-only and cannot receive fetched media. Select a writable library or enable write access in Libraries.`);
		}
		if (!chosen && matchingLibs.length > 0) {
			throw new BadRequest(`All matching libraries for '${mediaType}' are read-only and cannot receive fetched media.`);
		}
		if (!chosen && allowedIds) {
			throw new BadRequest(`No allowed library is configured in Flixer Fetcher for '${mediaType}'.`);
		}

		const folderLocation = chosen?.folders.find((f) => f.writable)?.location;
		if (!folderLocation) return null;

		const existingRoots = await this.request<Array<{ id: string; path: string }>>("GET", "/api/v1/settings/root-folders");
		const match = existingRoots.find((r) => r.path === folderLocation);
		if (match) return match.id;

		const created = await this.request<{ id: string }>("POST", "/api/v1/settings/root-folders", {
			mediaType,
			path: folderLocation,
		});
		return created.id;
	}

	async listEnrichedMedia(mediaType?: string): Promise<Array<Record<string, unknown>>> {
		const qs = mediaType ? `?mediaType=${encodeURIComponent(mediaType)}` : "";
		const [tracked, downloads] = await Promise.all([
			this.request<Array<Record<string, unknown>>>("GET", `/api/v1/media${qs}`),
			this.request<Array<{ mediaId?: string | null; status: string; progress: number }>>("GET", "/api/v1/downloads").catch(() => []),
		]);
		if (tracked.length === 0) return [];

		const [mediaItems, requests, users] = await runWithoutRls(() =>
			Promise.all([
				this.dataSource.getRepository(MediaItem).find({
					select: { id: true, title: true, year: true, type: true, providerIds: true },
					where: [{ type: "movie" }, { type: "series" }, { type: "album" }, { type: "book" }],
				}),
				this.dataSource.getRepository(MediaRequest).find({ order: { createdAt: "DESC" } }),
				this.dataSource.getRepository(User).find({ select: { id: true, username: true, displayName: true } }),
			]),
		);

		const userMap = new Map(users.map((u) => [u.id, u]));
		const activeDownloadByMedia = new Map<string, { status: string; progress: number }>();
		for (const dl of downloads) {
			if (dl.mediaId && !activeDownloadByMedia.has(dl.mediaId)) {
				activeDownloadByMedia.set(dl.mediaId, { status: dl.status, progress: dl.progress });
			}
		}

		return tracked.map((item) => {
			const ext = (item.externalIds ?? {}) as { tmdbId?: string | number; tvdbId?: string | number; musicbrainzId?: string };
			const tmdb = ext.tmdbId ? String(ext.tmdbId) : "";
			const tvdb = ext.tvdbId ? String(ext.tvdbId) : "";
			const mbid = ext.musicbrainzId ? String(ext.musicbrainzId) : "";
			const itemTitle = String(item.title ?? "").trim().toLowerCase();
			const itemYear = typeof item.year === "number" ? item.year : null;
			const itemType = String(item.mediaType ?? "movie");
			const expectedFlixerType = itemType === "series" ? "series" : itemType === "music" ? "album" : itemType === "book" ? "book" : "movie";

			const libMatch = mediaItems.find((m) => {
				if (m.type !== expectedFlixerType) return false;
				const pids = m.providerIds ?? {};
				if (tmdb && pids.tmdb === tmdb) return true;
				if (tvdb && pids.tvdb === tvdb) return true;
				if (mbid && pids.musicbrainz === mbid) return true;
				return m.title.trim().toLowerCase() === itemTitle && (itemYear === null || m.year === null || m.year === itemYear);
			});

			const reqId = typeof item.requestId === "string" ? item.requestId : null;
			const reqMatch = requests.find(
				(r) =>
					(reqId && r.id === reqId) ||
					(tmdb && r.externalId === tmdb) ||
					(mbid && r.externalId === mbid) ||
					(r.title.trim().toLowerCase() === itemTitle && (itemYear === null || r.year === null || r.year === itemYear)),
			);
			const reqUser = reqMatch ? userMap.get(reqMatch.userId) : item.requestedByUserId ? userMap.get(String(item.requestedByUserId)) : undefined;
			const activeDl = activeDownloadByMedia.get(String(item.id ?? ""));

			const reqRouteType =
				reqMatch?.type === "tv"
					? "tv"
					: reqMatch?.type === "music"
						? "music"
						: reqMatch?.type === "book"
							? "book"
							: reqMatch?.type === "audiobook"
								? "audiobook"
								: itemType === "series"
									? "tv"
									: itemType === "music"
										? "music"
										: itemType === "book"
											? "book"
											: "movie";
			const reqExternalId = reqMatch?.externalId || tmdb || mbid || (typeof ext.openlibraryId === "string" ? ext.openlibraryId : "") || "";

			return {
				...item,
				availableInFlixer: Boolean(libMatch),
				flixerMediaId: libMatch?.id ?? null,
				flixerWatchPath: libMatch ? `/media/${libMatch.id}` : null,
				requestId: reqMatch?.id ?? reqId,
				requestStatus: reqMatch?.status ?? null,
				requestedBy: reqUser
					? { id: reqUser.id, username: reqUser.username, displayName: reqUser.displayName }
					: item.requestedByName
						? { id: String(item.requestedByUserId ?? ""), username: String(item.requestedByName), displayName: String(item.requestedByName) }
						: null,
				requestRoute: reqExternalId ? `/request/${reqRouteType}/${encodeURIComponent(reqExternalId)}` : reqMatch ? "/requests" : null,
				downloadStatus: activeDl?.status ?? null,
				downloadProgress: activeDl?.progress ?? null,
			};
		});
	}

	private async resolveConnection(): Promise<{ baseUrl: string; secret: string }> {
		const rows = await this.dataSource
			.getRepository(RequestService)
			.find({ where: { kind: "fetcher" }, order: { isDefault: "DESC", createdAt: "ASC" } })
			.catch(() => [] as RequestService[]);

		if (rows.length > 0) {
			const active = rows.find((row) => row.enabled);
			if (!active) {
				throw new ServiceUnavailable("Flixer Fetcher is disabled.");
			}
			const baseUrl = (active.url || appConfig().get("fetcherUrl") || "").replace(/\/+$/, "");
			if (!baseUrl) {
				throw new ServiceUnavailable("flixer-fetcher is not configured.");
			}
			const secret = active.apiKey || appConfig().get("fetcherSecret") || appConfig().get("appSecret") || "";
			return { baseUrl, secret };
		}

		const url = appConfig().get("fetcherUrl");
		if (!url) {
			throw new ServiceUnavailable("flixer-fetcher is not configured.");
		}
		const secret = appConfig().get("fetcherSecret") || appConfig().get("appSecret") || "";
		return { baseUrl: url.replace(/\/+$/, ""), secret };
	}

	private getHeaders(secret: string, hasBody: boolean): Record<string, string> {
		const headers: Record<string, string> = {};
		if (hasBody) {
			headers["Content-Type"] = "application/json";
		}
		if (secret) {
			headers["X-Flixer-Secret"] = secret;
		}
		return headers;
	}

	async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
		const { baseUrl, secret } = await this.resolveConnection();
		const target = `${baseUrl}${path}`;
		const hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
		let response: Response;
		const timeoutMs = path.includes("/search") || path.includes("/test") ? 30_000 : 15_000;
		try {
			response = await fetch(target, {
				method,
				headers: this.getHeaders(secret, hasBody),
				body: hasBody ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (err) {
			throw new ServiceUnavailable(`flixer-fetcher is unavailable: ${err instanceof Error ? err.message : String(err)}`);
		}

		const text = await response.text();
		let parsed: unknown = null;
		if (text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = text;
			}
		}
		if (!response.ok) {
			const msg =
				typeof parsed === "object" && parsed && "message" in parsed
					? String((parsed as { message: unknown }).message)
					: `flixer-fetcher returned HTTP ${response.status}`;
			throw new BadGateway(msg);
		}
		return parsed as T;
	}

	async syncAllowedLibraries(): Promise<{
		librariesSynced: number;
		itemsSynced: number;
		created: number;
		updated: number;
	}> {
		const [fetcherService, libs] = await Promise.all([
			runWithoutRls(() =>
				this.dataSource.getRepository(RequestService).findOne({
					where: { kind: "fetcher" },
					order: { isDefault: "DESC", createdAt: "ASC" },
				}),
			),
			this.listLibrariesWithAccess(),
		]);

		const allowedIds =
			fetcherService?.allowedLibraryIds && fetcherService.allowedLibraryIds.length > 0
				? new Set(fetcherService.allowedLibraryIds)
				: null;

		const targetLibs = libs.filter((l) => l.writable && (!allowedIds || allowedIds.has(l.id)));

		const extractExternalIds = (providerIds: Record<string, string> | null | undefined) => {
			const ext: Record<string, string | number> = {};
			if (!providerIds) return ext;
			if (providerIds.tmdb) ext.tmdbId = Number(providerIds.tmdb) || providerIds.tmdb;
			if (providerIds.tvdb) ext.tvdbId = Number(providerIds.tvdb) || providerIds.tvdb;
			if (providerIds.imdb) ext.imdbId = providerIds.imdb;
			if (providerIds.musicbrainz || providerIds.musicbrainzReleaseGroup) {
				ext.musicbrainzId = providerIds.musicbrainz || providerIds.musicbrainzReleaseGroup;
			}
			if (providerIds.openlibrary) ext.openlibraryId = providerIds.openlibrary;
			return ext;
		};

		let librariesSynced = 0;
		let itemsSynced = 0;
		let created = 0;
		let updated = 0;

		for (const lib of targetLibs) {
			const rootFolderPath = lib.folders.find((f) => f.writable)?.location;
			if (!rootFolderPath) continue;
			librariesSynced += 1;

			const rows = await runWithoutRls(() =>
				this.dataSource.getRepository(MediaItem).find({
					where: { libraryId: lib.id },
					select: {
						id: true,
						parentId: true,
						type: true,
						path: true,
						title: true,
						sortTitle: true,
						year: true,
						seasonNumber: true,
						episodeNumber: true,
						providerIds: true,
					},
				}),
			);

			const movies = rows
				.filter((r) => r.type === "movie")
				.map((r) => ({
					title: r.title,
					sortTitle: r.sortTitle ?? null,
					year: r.year ?? null,
					externalIds: extractExternalIds(r.providerIds),
					hasFile: Boolean(r.path),
				}));

			const seasonById = new Map(rows.filter((r) => r.type === "season").map((s) => [s.id, s]));
			const episodesBySeries = new Map<string, MediaItem[]>();
			for (const r of rows) {
				if (r.type !== "episode") continue;
				const seriesId = seasonById.get(r.parentId ?? "")?.parentId ?? r.parentId;
				if (!seriesId) continue;
				const list = episodesBySeries.get(seriesId) ?? [];
				list.push(r);
				episodesBySeries.set(seriesId, list);
			}

			const series = await Promise.all(
				rows
					.filter((r) => r.type === "series")
					.map(async (s) => {
						const eps = (episodesBySeries.get(s.id) ?? []).filter(
							(e) => e.seasonNumber != null && e.episodeNumber != null,
						);
						const diskMap = new Map<string, MediaItem>();
						for (const e of eps) {
							diskMap.set(`${e.seasonNumber}:${e.episodeNumber}`, e);
						}

						let tmdbId = s.providerIds?.tmdb ? String(s.providerIds.tmdb) : null;
						if (!tmdbId) {
							const hits = await this.metadata.search("tv", s.title, s.year ?? undefined).catch(() => []);
							if (hits[0]?.externalId) tmdbId = hits[0].externalId;
						}

						const mergedEpisodes: Array<{
							seasonNumber: number;
							episodeNumber: number;
							title: string;
							path: string | null;
							hasFile: boolean;
						}> = [];
						const seenKeys = new Set<string>();

						if (tmdbId) {
							const tvDetail = await this.metadata.details("tv", tmdbId).catch(() => null);
							const seasonNums = (tvDetail?.seasons ?? []).map((sn) => sn.number).filter((n) => n > 0);
							const epLists = await Promise.all(
								seasonNums.map((sn) => this.metadata.tvSeasonEpisodes(tmdbId!, sn).catch(() => [])),
							);
							for (const ep of epLists.flat()) {
								const key = `${ep.seasonNumber}:${ep.episodeNumber}`;
								seenKeys.add(key);
								const disk = diskMap.get(key);
								mergedEpisodes.push({
									seasonNumber: ep.seasonNumber,
									episodeNumber: ep.episodeNumber,
									title: disk?.title || ep.title,
									path: disk?.path ?? null,
									hasFile: Boolean(disk?.path),
								});
							}
						}

						for (const e of eps) {
							const key = `${e.seasonNumber}:${e.episodeNumber}`;
							if (seenKeys.has(key)) continue;
							mergedEpisodes.push({
								seasonNumber: e.seasonNumber!,
								episodeNumber: e.episodeNumber!,
								title: e.title,
								path: e.path ?? null,
								hasFile: Boolean(e.path),
							});
						}

						const externalIds = extractExternalIds(s.providerIds);
						if (tmdbId && !externalIds.tmdbId) {
							externalIds.tmdbId = Number(tmdbId) || tmdbId;
						}

						return {
							title: s.title,
							sortTitle: s.sortTitle ?? null,
							year: s.year ?? null,
							externalIds,
							hasFile: mergedEpisodes.length > 0 ? mergedEpisodes.every((e) => e.hasFile) : eps.some((e) => Boolean(e.path)),
							episodes: mergedEpisodes,
						};
					}),
			);

			const tracksByAlbum = new Map<string, MediaItem[]>();
			for (const r of rows) {
				if (r.type !== "track" || !r.parentId) continue;
				const list = tracksByAlbum.get(r.parentId) ?? [];
				list.push(r);
				tracksByAlbum.set(r.parentId, list);
			}

			const music = await Promise.all(
				rows
					.filter((r) => r.type === "album")
					.map(async (a) => {
						const tracks = tracksByAlbum.get(a.id) ?? [];
						let musicExternalId = a.providerIds?.discogs ? String(a.providerIds.discogs) : null;
						if (!musicExternalId) {
							const hits = await this.metadata.search("music", a.title, a.year ?? undefined).catch(() => []);
							if (hits[0]?.externalId) musicExternalId = hits[0].externalId;
						}
						const albumDetail = musicExternalId
							? await this.metadata.details("music", musicExternalId).catch(() => null)
							: null;

						const matchedDiskIds = new Set<string>();
						const mergedTracks: Array<{ trackNumber: number; title: string; path: string | null; hasFile: boolean }> = [];
						if (albumDetail?.tracklist?.length) {
							albumDetail.tracklist.forEach((trackTitle, idx) => {
								const trackNumber = idx + 1;
								const norm = trackTitle.trim().toLowerCase();
								const disk =
									tracks.find((t) => !matchedDiskIds.has(t.id) && t.episodeNumber === trackNumber) ??
									tracks.find((t) => !matchedDiskIds.has(t.id) && t.title.trim().toLowerCase() === norm);
								if (disk) matchedDiskIds.add(disk.id);
								mergedTracks.push({
									trackNumber,
									title: disk?.title || trackTitle,
									path: disk?.path ?? null,
									hasFile: Boolean(disk?.path),
								});
							});
						}
						for (const [idx, t] of tracks.entries()) {
							if (matchedDiskIds.has(t.id)) continue;
							mergedTracks.push({
								trackNumber: t.episodeNumber ?? idx + 1,
								title: t.title,
								path: t.path ?? null,
								hasFile: Boolean(t.path),
							});
						}

						const hasFile =
							mergedTracks.length > 0
								? mergedTracks.every((t) => t.hasFile)
								: Boolean(a.path) || tracks.some((t) => Boolean(t.path));

						return {
							title: albumDetail?.artist || a.title,
							sortTitle: a.sortTitle ?? null,
							year: a.year ?? null,
							externalIds: extractExternalIds(a.providerIds),
							hasFile,
							albums: [
								{
									title: a.title,
									releaseDate: a.year ? String(a.year) : null,
									hasFile,
									tracks: mergedTracks,
								},
							],
						};
					}),
			);

			const books = rows
				.filter((r) => r.type === "book" || r.type === "audiobook")
				.map((r) => ({
					title: r.title,
					sortTitle: r.sortTitle ?? null,
					year: r.year ?? null,
					externalIds: extractExternalIds(r.providerIds),
					hasFile: Boolean(r.path),
				}));

			const batches: Array<{ mediaType: "movie" | "series" | "music" | "book"; items: unknown[] }> = [
				{ mediaType: "movie", items: movies },
				{ mediaType: "series", items: series },
				{ mediaType: "music", items: music },
				{ mediaType: "book", items: books },
			];

			for (const batch of batches) {
				if (batch.items.length === 0) continue;
				const res = await this.request<{ created: number; updated: number; total: number }>(
					"POST",
					"/api/v1/media/sync-library",
					{
						mediaType: batch.mediaType,
						rootFolderPath,
						items: batch.items,
					},
				);
				created += res.created;
				updated += res.updated;
				itemsSynced += batch.items.length;
			}
		}

		return { librariesSynced, itemsSynced, created, updated };
	}
}
