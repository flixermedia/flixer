import { relative, resolve } from "node:path";
import { Controller, Inject } from "@tsed/di";
import { BadRequest } from "@tsed/exceptions";
import { BodyParams, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Patch, Post, Security } from "@tsed/schema";
import { ILike, In, type DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { AuthService } from "../auth/authService.js";
import { CompanionStatusService } from "../companions/companionStatusService.js";
import { MediaRootsService } from "../mediaLibraries/mediaRootsService.js";
import { NetworkSharesService } from "../networkShares/networkSharesService.js";
import { ExternalMetadataService } from "../requests/externalMetadataService.js";
import { FetcherProxyService } from "./fetcherProxyService.js";

@Controller("/admin/fetcher")
@Security("BearerAuth")
export class FetcherAdminController {
	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly authService: AuthService,
		private readonly fetcher: FetcherProxyService,
		private readonly companions: CompanionStatusService,
		private readonly roots: MediaRootsService,
		private readonly shares: NetworkSharesService,
		private readonly metadata: ExternalMetadataService,
	) {}

	@Get("/status")
	async status(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		const availability = await this.companions.getAvailability(true);
		return { available: availability.fetcher };
	}

	@Get("/libraries")
	async listFlixerLibraries(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.listLibrariesWithAccess();
	}

	@Get("/media")
	async listMedia(@QueryParams("mediaType") mediaType?: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.listEnrichedMedia(mediaType);
	}

	@Post("/media")
	async addMedia(
		@BodyParams() body: { mediaType: string; title: string; year?: number | null; libraryId?: string | null },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const rootFolderId = await this.fetcher.resolveRootFolderId(body.mediaType, body.libraryId);
		return this.fetcher.request("POST", "/api/v1/media", { ...body, rootFolderId });
	}

	@Delete("/media/:id")
	async removeMedia(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/media/${encodeURIComponent(id)}`);
	}

	@Get("/media/:id")
	async getMediaDetail(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", `/api/v1/media/${encodeURIComponent(id)}`);
	}

	@Patch("/media/:id")
	async updateMedia(
		@PathParams("id") id: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/media/${encodeURIComponent(id)}`, body);
	}

	@Patch("/media/:id/episodes/:episodeId")
	async updateEpisode(
		@PathParams("id") id: string,
		@PathParams("episodeId") episodeId: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/media/${encodeURIComponent(id)}/episodes/${encodeURIComponent(episodeId)}`, body);
	}

	@Patch("/media/:id/seasons/:seasonNumber")
	async updateSeason(
		@PathParams("id") id: string,
		@PathParams("seasonNumber") seasonNumber: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/media/${encodeURIComponent(id)}/seasons/${encodeURIComponent(seasonNumber)}`, body);
	}

	@Patch("/media/:id/albums/:albumId")
	async updateAlbum(
		@PathParams("id") id: string,
		@PathParams("albumId") albumId: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/media/${encodeURIComponent(id)}/albums/${encodeURIComponent(albumId)}`, body);
	}

	@Patch("/media/:id/tracks/:trackId")
	async updateTrack(
		@PathParams("id") id: string,
		@PathParams("trackId") trackId: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/media/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}`, body);
	}

	@Post("/media/:id/search")
	async searchMedia(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/media/${encodeURIComponent(id)}/search`);
	}

	@Post("/media/:id/episodes/:episodeId/search")
	async searchEpisode(
		@PathParams("id") id: string,
		@PathParams("episodeId") episodeId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/media/${encodeURIComponent(id)}/episodes/${encodeURIComponent(episodeId)}/search`);
	}

	@Post("/media/:id/tracks/:trackId/search")
	async searchTrack(
		@PathParams("id") id: string,
		@PathParams("trackId") trackId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/media/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}/search`);
	}

	@Get("/indexers")
	async listIndexers(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/indexers");
	}

	@Get("/indexers/definitions")
	async listDefinitions(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/indexers/definitions");
	}

	@Post("/indexers")
	async createIndexer(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/indexers", body);
	}

	@Patch("/indexers/:id")
	async updateIndexer(@PathParams("id") id: string, @BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/indexers/${encodeURIComponent(id)}`, body);
	}

	@Delete("/indexers/:id")
	async deleteIndexer(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/indexers/${encodeURIComponent(id)}`);
	}

	@Post("/indexers/:id/test")
	async testIndexer(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/indexers/${encodeURIComponent(id)}/test`);
	}

	@Get("/indexers/search")
	async searchIndexers(
		@QueryParams("q") q = "",
		@QueryParams("mediaType") mediaType = "movie",
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request(
			"GET",
			`/api/v1/indexers/search?q=${encodeURIComponent(q)}&mediaType=${encodeURIComponent(mediaType)}`,
		);
	}

	@Get("/downloads")
	async listDownloads(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/downloads");
	}

	@Post("/downloads/grab")
	async grabRelease(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/downloads/grab", body);
	}

	@Post("/downloads/custom")
	async grabCustomLink(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/downloads/custom", body);
	}

	@Get("/downloads/:id/files")
	async inspectDownloadFiles(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", `/api/v1/downloads/${encodeURIComponent(id)}/files`);
	}

	@Post("/downloads/:id/manual-import")
	async manualImportDownload(
		@PathParams("id") id: string,
		@BodyParams()
		body: {
			mappings: Array<{
				sourcePath: string;
				mediaId: string;
				mediaType?: string;
				libraryId?: string | null;
				episodeId?: string | null;
				trackId?: string | null;
				albumId?: string | null;
				bookId?: string | null;
				rootFolderId?: string | null;
				quality?: string | null;
				mode?: "auto" | "move";
			}>;
		},
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const resolvedMappings = await this.resolveMappingsRootFolders(body?.mappings ?? []);
		return this.fetcher.request("POST", `/api/v1/downloads/${encodeURIComponent(id)}/manual-import`, {
			mappings: resolvedMappings,
		});
	}

	@Post("/importer/inspect")
	async inspectFolder(@BodyParams() body: { path: string }, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		const allowed = await this.listAllowedDownloadRoots();
		const target = resolve(String(body?.path ?? "").trim());
		const isInside = allowed.some((r) => {
			const rel = relative(r.path, target);
			return rel === "" || (!rel.startsWith("..") && rel !== "..");
		});
		if (!isInside) {
			throw new BadRequest("Folder must be inside the Default Download Folder or a connected writable share.");
		}
		return this.fetcher.request("POST", "/api/v1/downloads/inspect-folder", { path: target });
	}

	@Post("/importer/manual")
	async manualImport(
		@BodyParams()
		body: {
			mappings: Array<{
				sourcePath: string;
				mediaId: string;
				mediaType?: string;
				libraryId?: string | null;
				episodeId?: string | null;
				trackId?: string | null;
				albumId?: string | null;
				bookId?: string | null;
				rootFolderId?: string | null;
				quality?: string | null;
				mode?: "auto" | "move";
			}>;
		},
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const allowed = await this.listAllowedDownloadRoots();
		for (const m of body?.mappings ?? []) {
			const target = resolve(String(m.sourcePath ?? "").trim());
			const isInside = allowed.some((r) => {
				const rel = relative(r.path, target);
				return rel === "" || (!rel.startsWith("..") && rel !== "..");
			});
			if (!isInside) {
				throw new BadRequest("Mapped file must be inside the Default Download Folder or a connected writable share.");
			}
		}
		const resolvedMappings = await this.resolveMappingsRootFolders(body?.mappings ?? []);
		return this.fetcher.request("POST", "/api/v1/downloads/manual-import", { mappings: resolvedMappings });
	}

	private async resolveMappingsRootFolders(
		mappings: Array<{
			sourcePath: string;
			mediaId: string;
			mediaType?: string;
			libraryId?: string | null;
			episodeId?: string | null;
			trackId?: string | null;
			albumId?: string | null;
			bookId?: string | null;
			rootFolderId?: string | null;
			quality?: string | null;
			mode?: "auto" | "move";
		}>,
	) {
		const cache = new Map<string, string | null>();
		const out = [];
		for (const m of mappings) {
			let rootFolderId = m.rootFolderId ?? null;
			if (!rootFolderId && m.libraryId && m.mediaType) {
				const key = `${m.mediaType}:${m.libraryId}`;
				if (!cache.has(key)) {
					cache.set(key, await this.fetcher.resolveRootFolderId(m.mediaType, m.libraryId));
				}
				rootFolderId = cache.get(key) ?? null;
			}
			out.push({
				sourcePath: m.sourcePath,
				mediaId: m.mediaId,
				episodeId: m.episodeId ?? null,
				trackId: m.trackId ?? null,
				albumId: m.albumId ?? null,
				bookId: m.bookId ?? null,
				rootFolderId,
				quality: m.quality ?? null,
				mode: m.mode ?? "auto",
			});
		}
		return out;
	}

	@Get("/targets/search")
	async searchTargets(
		@QueryParams("q", String) q?: string,
		@QueryParams("mediaType", String) mediaType?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const query = (q ?? "").trim();
		const [tracked, libItems, extCards] = await Promise.all([
			this.fetcher.request<Array<{ id: string; mediaType: string; title: string; year: number | null; externalIds?: Record<string, unknown> }>>("GET", "/api/v1/media").catch(() => []),
			query
				? runWithoutRls(() =>
						this.dataSource.getRepository(MediaItem).find({
							where: {
								title: ILike(`%${query}%`),
								type: In(["movie", "series", "album", "book", "audiobook"]),
							},
							take: 12,
						}),
					).catch(() => [])
				: Promise.resolve([]),
			query
				? this.metadata
						.search(
							query,
							mediaType === "series" ? "tv" : mediaType === "movie" ? "movie" : mediaType === "music" ? "music" : mediaType === "book" ? "book" : undefined,
						)
						.catch(() => [])
				: Promise.resolve([]),
		]);

		const lowerQ = query.toLowerCase();
		const trackedResults = tracked
			.filter((t) => (!mediaType || t.mediaType === mediaType) && (!lowerQ || t.title.toLowerCase().includes(lowerQ)))
			.slice(0, 12)
			.map((t) => ({
				source: "tracked" as const,
				mediaId: t.id,
				mediaType: t.mediaType as "movie" | "series" | "music" | "book",
				title: t.title,
				year: t.year ?? null,
				externalIds: t.externalIds ?? {},
			}));

		const libraryResults = libItems.slice(0, 10).map((m) => {
			const domain = m.type === "series" ? "series" : m.type === "album" ? "music" : m.type === "book" || m.type === "audiobook" ? "book" : "movie";
			const pids = m.providerIds ?? {};
			return {
				source: "library" as const,
				flixerId: m.id,
				mediaType: domain as "movie" | "series" | "music" | "book",
				title: m.title,
				year: m.year ?? null,
				externalIds: {
					...(pids.tmdb ? { tmdbId: Number(pids.tmdb) || pids.tmdb } : {}),
					...(pids.tvdb ? { tvdbId: Number(pids.tvdb) || pids.tvdb } : {}),
					...(pids.imdb ? { imdbId: pids.imdb } : {}),
					...(pids.musicbrainz ? { musicbrainzId: pids.musicbrainz } : {}),
				},
			};
		});

		const externalResults = extCards.slice(0, 10).map((c) => {
			const domain = c.type === "tv" ? "series" : c.type === "music" || c.type === "artist" ? "music" : c.type === "book" || c.type === "audiobook" ? "book" : "movie";
			const externalIds: Record<string, unknown> = {};
			if (domain === "movie" || domain === "series") externalIds.tmdbId = Number(c.externalId) || c.externalId;
			else if (domain === "music") externalIds.musicbrainzId = c.externalId;
			else externalIds.openlibraryId = c.externalId;
			return {
				source: "external" as const,
				externalId: c.externalId,
				mediaType: domain as "movie" | "series" | "music" | "book",
				title: c.title,
				year: c.year ?? null,
				externalIds,
			};
		});

		return [...trackedResults, ...libraryResults, ...externalResults];
	}

	@Post("/targets/ensure")
	async ensureTarget(
		@BodyParams()
		body: {
			mediaId?: string;
			mediaType: "movie" | "series" | "music" | "book";
			title: string;
			year?: number | null;
			externalIds?: Record<string, unknown>;
			libraryId?: string | null;
		},
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		if (body.mediaId) {
			return this.fetcher.request("GET", `/api/v1/media/${encodeURIComponent(body.mediaId)}`);
		}
		const rootFolderId = await this.fetcher.resolveRootFolderId(body.mediaType, body.libraryId);
		const created = await this.fetcher.request<{ id: string }>("POST", "/api/v1/media", {
			mediaType: body.mediaType,
			title: body.title,
			year: body.year ?? null,
			externalIds: body.externalIds ?? {},
			rootFolderId,
			monitored: true,
		});
		return this.fetcher.request("GET", `/api/v1/media/${encodeURIComponent(created.id)}`);
	}

	@Post("/downloads/:id/pause")
	async pauseDownload(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/downloads/${encodeURIComponent(id)}/pause`);
	}

	@Post("/downloads/:id/resume")
	async resumeDownload(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/downloads/${encodeURIComponent(id)}/resume`);
	}

	@Delete("/downloads/:id")
	async removeDownload(
		@PathParams("id") id: string,
		@QueryParams("deleteFiles") deleteFiles?: string,
		@QueryParams("blocklist") blocklist?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const qs = `?deleteFiles=${encodeURIComponent(deleteFiles ?? "false")}&blocklist=${encodeURIComponent(blocklist ?? "false")}`;
		return this.fetcher.request("DELETE", `/api/v1/downloads/${encodeURIComponent(id)}${qs}`);
	}

	@Get("/profiles")
	async listProfiles(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/profiles");
	}

	@Post("/profiles")
	async createProfile(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/profiles", body);
	}

	@Patch("/profiles/:id")
	async updateProfile(
		@PathParams("id") id: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/profiles/${encodeURIComponent(id)}`, body);
	}

	@Delete("/profiles/:id")
	async deleteProfile(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/profiles/${encodeURIComponent(id)}`);
	}

	@Get("/profiles/custom-formats")
	async listCustomFormats(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/profiles/custom-formats");
	}

	@Post("/profiles/custom-formats")
	async createCustomFormat(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/profiles/custom-formats", body);
	}

	@Post("/profiles/custom-formats/import-trash")
	async importTrashCustomFormat(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/profiles/custom-formats/import-trash", body);
	}

	@Delete("/profiles/custom-formats/:id")
	async deleteCustomFormat(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/profiles/custom-formats/${encodeURIComponent(id)}`);
	}

	@Get("/profiles/release-profiles")
	async listReleaseProfiles(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/profiles/release-profiles");
	}

	@Post("/profiles/release-profiles")
	async createReleaseProfile(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/profiles/release-profiles", body);
	}

	@Patch("/profiles/release-profiles/:id")
	async updateReleaseProfile(
		@PathParams("id") id: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/profiles/release-profiles/${encodeURIComponent(id)}`, body);
	}

	@Delete("/profiles/release-profiles/:id")
	async deleteReleaseProfile(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/profiles/release-profiles/${encodeURIComponent(id)}`);
	}

	@Get("/hunting/configs")
	async listHuntConfigs(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/hunting/configs");
	}

	@Patch("/hunting/configs/:mediaType")
	async updateHuntConfig(
		@PathParams("mediaType") mediaType: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/hunting/configs/${encodeURIComponent(mediaType)}`, body);
	}

	@Post("/hunting/run")
	async runHunt(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/hunting/run", body);
	}

	@Get("/hunting/missing")
	async listMissing(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/hunting/missing");
	}

	@Get("/hunting/calendar")
	async getCalendar(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/hunting/calendar");
	}

	@Get("/settings/root-folders")
	async listRootFolders(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/root-folders");
	}

	@Post("/settings/root-folders")
	async createRootFolder(@BodyParams() body: unknown, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/settings/root-folders", body);
	}

	@Delete("/settings/root-folders/:id")
	async deleteRootFolder(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/settings/root-folders/${encodeURIComponent(id)}`);
	}

	@Get("/settings/history")
	async listHistory(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/history");
	}

	@Get("/settings/health")
	async getHealth(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/health");
	}

	@Get("/settings/blocklist")
	async listBlocklist(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/blocklist");
	}

	@Delete("/settings/blocklist/:id")
	async deleteBlocklistItem(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/settings/blocklist/${encodeURIComponent(id)}`);
	}

	@Get("/settings/cleanup")
	async getCleanupSettings(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/cleanup");
	}

	@Patch("/settings/cleanup")
	async updateCleanupSettings(
		@BodyParams() body: { downloadCleanupMinutes: number },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", "/api/v1/settings/cleanup", body);
	}

	@Get("/settings/stall")
	async getStallSettings(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/stall");
	}

	@Patch("/settings/stall")
	async updateStallSettings(
		@BodyParams() body: { stallTimeoutMinutes?: number; stallRetryEnabled?: boolean },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", "/api/v1/settings/stall", body);
	}

	@Get("/settings/flaresolverr")
	async getFlaresolverrSettings(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/flaresolverr");
	}

	@Patch("/settings/flaresolverr")
	async updateFlaresolverrSettings(
		@BodyParams() body: { enabled?: boolean; url?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", "/api/v1/settings/flaresolverr", body);
	}

	@Post("/settings/flaresolverr/test")
	async testFlaresolverr(
		@BodyParams() body: { url?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/settings/flaresolverr/test", body);
	}

	@Get("/settings/proxy")
	async getProxySettings(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/proxy");
	}

	@Patch("/settings/proxy")
	async updateProxySettings(
		@BodyParams() body: { enabled?: boolean; url?: string; kind?: "tailscale" | "vpn" | "custom" },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", "/api/v1/settings/proxy", body);
	}

	@Post("/settings/proxy/test")
	async testProxy(
		@BodyParams() body: { url?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/settings/proxy/test", body);
	}

	@Get("/settings/tailscale/status")
	async getTailscaleStatus(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/tailscale/status");
	}

	@Post("/settings/tailscale/login")
	async loginTailscale(
		@BodyParams() body: { authKey?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/settings/tailscale/login", body);
	}

	@Post("/settings/tailscale/exit-node")
	async setTailscaleExitNode(
		@BodyParams() body: { exitNodeId?: string | null },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/settings/tailscale/exit-node", body);
	}

	@Post("/settings/tailscale/logout")
	async logoutTailscale(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", "/api/v1/settings/tailscale/logout");
	}

	@Get("/settings/naming")
	async listNaming(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/naming");
	}

	@Patch("/settings/naming/:mediaType")
	async updateNaming(
		@PathParams("mediaType") mediaType: string,
		@BodyParams() body: unknown,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("PATCH", `/api/v1/settings/naming/${encodeURIComponent(mediaType)}`, body);
	}

	private async listAllowedDownloadRoots() {
		const [dlInfo, mediaRoots, networkShares] = await Promise.all([
			this.fetcher.request<{ downloadDir: string; defaultDownloadDir?: string }>("GET", "/api/v1/settings/download-dir"),
			Promise.resolve(this.roots.list()),
			Promise.resolve()
				.then(() => this.shares.list())
				.catch(() => []),
		]);
		const readOnlyRoots = new Set(networkShares.filter((s) => s.readOnly).map((s) => s.rootId));
		const defaultPath = resolve((dlInfo.defaultDownloadDir || dlInfo.downloadDir).trim());
		const writableRoots = mediaRoots
			.filter((r) => !readOnlyRoots.has(r.id))
			.map((r) => ({ id: r.id, name: r.name, path: resolve(r.path) }));
		return [{ id: "default-downloads", name: "Default Download Folder", path: defaultPath }, ...writableRoots];
	}

	@Get("/settings/download-dir")
	async getDownloadDir(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/download-dir");
	}

	@Patch("/settings/download-dir")
	async updateDownloadDir(
		@BodyParams() body: { downloadDir: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const allowed = await this.listAllowedDownloadRoots();
		const target = resolve(String(body?.downloadDir ?? "").trim());
		const isInside = allowed.some((r) => {
			const rel = relative(r.path, target);
			return rel === "" || (!rel.startsWith("..") && rel !== "..");
		});
		if (!isInside) {
			throw new BadRequest("Download folder must be inside the Default Download Folder or a connected writable share.");
		}
		return this.fetcher.request("PATCH", "/api/v1/settings/download-dir", { downloadDir: target });
	}

	@Get("/settings/download-roots")
	async listDownloadRoots(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.listAllowedDownloadRoots();
	}

	@Get("/settings/folders")
	async browseFolders(
		@QueryParams("rootId", String) rootId?: string,
		@QueryParams("path", String) path?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		const selectedRoot = rootId?.trim() || "default-downloads";
		const rel = (path ?? "").trim().replace(/^\/+|\/+$/g, "");
		if (selectedRoot === "default-downloads") {
			const qs = rel ? `?path=${encodeURIComponent(rel)}` : "";
			return this.fetcher.request("GET", `/api/v1/settings/folders${qs}`);
		}
		const allowed = await this.listAllowedDownloadRoots();
		const match = allowed.find((r) => r.id === selectedRoot);
		if (!match) {
			throw new BadRequest("Selected root is not available or is read-only.");
		}
		const result = await this.roots.browse(selectedRoot, rel);
		const full = resolve(match.path, result.path);
		const parentRel = result.path ? result.path.split("/").slice(0, -1).join("/") : null;
		return {
			path: result.path,
			fullPath: full,
			parent: parentRel,
			directories: result.directories,
		};
	}

	@Post("/libraries/sync")
	async syncLibraries(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.syncAllowedLibraries();
	}
}
