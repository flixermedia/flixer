import { Controller } from "@tsed/di";
import { BodyParams, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Patch, Post, Security } from "@tsed/schema";
import { AuthService } from "../auth/authService.js";
import { CompanionStatusService } from "../companions/companionStatusService.js";
import { MediaLibrariesService } from "../mediaLibraries/mediaLibrariesService.js";
import { FetcherProxyService } from "./fetcherProxyService.js";

@Controller("/admin/fetcher")
@Security("BearerAuth")
export class FetcherAdminController {
	constructor(
		private readonly authService: AuthService,
		private readonly fetcher: FetcherProxyService,
		private readonly companions: CompanionStatusService,
		private readonly libraries: MediaLibrariesService,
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
		return this.libraries.list();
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
		const libs = await this.libraries.list();
		const typeMap: Record<string, string[]> = {
			movie: ["movies", "mixed"],
			series: ["tvshows", "mixed"],
			music: ["music", "mixed"],
			book: ["books", "mixed"],
		};
		const chosen = body.libraryId
			? libs.find((l) => l.id === body.libraryId)
			: libs.find((l) => (typeMap[body.mediaType] ?? []).includes(l.type));
		const folderLocation = chosen?.folders.find((f) => f.available)?.location ?? chosen?.folders[0]?.location;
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
