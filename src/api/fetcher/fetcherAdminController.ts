import { access, constants } from "node:fs/promises";
import { Controller } from "@tsed/di";
import { BadRequest } from "@tsed/exceptions";
import { BodyParams, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Patch, Post, Security } from "@tsed/schema";
import { AuthService } from "../auth/authService.js";
import { CompanionStatusService } from "../companions/companionStatusService.js";
import { MediaLibrariesService } from "../mediaLibraries/mediaLibrariesService.js";
import { NetworkSharesService } from "../networkShares/networkSharesService.js";
import { FetcherProxyService } from "./fetcherProxyService.js";

@Controller("/admin/fetcher")
@Security("BearerAuth")
export class FetcherAdminController {
	constructor(
		private readonly authService: AuthService,
		private readonly fetcher: FetcherProxyService,
		private readonly companions: CompanionStatusService,
		private readonly libraries: MediaLibrariesService,
		private readonly shares: NetworkSharesService,
	) {}

	private async listLibrariesWithAccess() {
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

	@Get("/status")
	async status(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		const availability = await this.companions.getAvailability(true);
		return { available: availability.fetcher };
	}

	@Get("/libraries")
	async listFlixerLibraries(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.listLibrariesWithAccess();
	}

	@Get("/media")
	async listMedia(@QueryParams("mediaType") mediaType?: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		const qs = mediaType ? `?mediaType=${encodeURIComponent(mediaType)}` : "";
		return this.fetcher.request("GET", `/api/v1/media${qs}`);
	}

	@Post("/media")
	async addMedia(
		@BodyParams() body: { mediaType: string; title: string; year?: number | null; libraryId?: string | null },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		let rootFolderId: string | null = null;
		const libs = await this.listLibrariesWithAccess();
		const typeMap: Record<string, string[]> = {
			movie: ["movies", "mixed"],
			series: ["tvshows", "mixed"],
			music: ["music", "mixed"],
			book: ["books", "mixed"],
		};
		const matchingLibs = libs.filter((l) => (typeMap[body.mediaType] ?? []).includes(l.type));
		const chosen = body.libraryId ? libs.find((l) => l.id === body.libraryId) : (matchingLibs.find((l) => l.writable) ?? matchingLibs[0]);

		if (chosen?.readOnly) {
			throw new BadRequest(`Library '${chosen.name}' is read-only and cannot receive fetched media. Select a writable library or enable write access in Libraries.`);
		}
		if (!chosen && matchingLibs.length > 0) {
			throw new BadRequest(`All matching libraries for '${body.mediaType}' are read-only and cannot receive fetched media.`);
		}

		const folderLocation = chosen?.folders.find((f) => f.writable)?.location;
		if (folderLocation) {
			const existingRoots = await this.fetcher.request<Array<{ id: string; path: string }>>("GET", "/api/v1/settings/root-folders");
			const match = existingRoots.find((r) => r.path === folderLocation);
			if (match) {
				rootFolderId = match.id;
			} else {
				const created = await this.fetcher.request<{ id: string }>("POST", "/api/v1/settings/root-folders", {
					mediaType: body.mediaType,
					path: folderLocation,
				});
				rootFolderId = created.id;
			}
		}
		return this.fetcher.request("POST", "/api/v1/media", { ...body, rootFolderId });
	}

	@Delete("/media/:id")
	async removeMedia(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("DELETE", `/api/v1/media/${encodeURIComponent(id)}`);
	}

	@Post("/media/:id/search")
	async searchMedia(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("POST", `/api/v1/media/${encodeURIComponent(id)}/search`);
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

	@Get("/settings/blocklist")
	async listBlocklist(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.fetcher.request("GET", "/api/v1/settings/blocklist");
	}
}
