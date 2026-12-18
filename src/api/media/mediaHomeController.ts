import { Controller, Inject } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { MulterOptions, MultipartFile, type PlatformMulterFile } from "@tsed/platform-multer";
import { Context, BodyParams, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { CollectionOf, Delete, Get, Nullable, Post, Property, Put, Required, Returns, Security } from "@tsed/schema";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";
import { MediaAccessService } from "../access/mediaAccessService.js";
import { AuthService } from "../auth/authService.js";
import { BuddyHttpClient } from "../buddies/buddyHttpClient.js";
import { WatchedRequest, WatchProgressRequest } from "./adminMediaRequests.js";
import { AdminMediaService } from "./adminMediaService.js";
import { MediaHomeService } from "./mediaHomeService.js";
import { MediaTrailerService } from "./mediaTrailerService.js";
import { imageCacheResponse } from "./imageCacheResponse.js";

class TrailerView {

	@Nullable(String)
	@Required()
	key!: string | null;

	@Property()
	@Required()
	name!: string;

	@Property()
	streamUrl?: string;
}

class TrailerResponse {

	@Nullable(TrailerView)
	@Required()
	trailer!: TrailerView | null;
}

class ArtistCover {

	@Property() @Required() itemId!: string;
	@Property() @Required() index!: number;
	@Property() @Required() version!: Date;
}

class ArtistBrowseItem {

	@Property() @Required() id!: string;
	@Property() @Required() name!: string;
	@Property() @Required() albumCount!: number;
	@CollectionOf(ArtistCover) @Required() covers!: ArtistCover[];
}

class ArtistBrowseResponse {

	@Property() @Required() total!: number;
	@CollectionOf(ArtistBrowseItem) @Required() items!: ArtistBrowseItem[];
}

/** What every signed-in user sees of the media library: the home page content and artwork. */
@Controller("/media")
@Security("BearerAuth")
export class MediaHomeController {

	constructor(
		private readonly authService: AuthService,
		private readonly access: MediaAccessService,
		private readonly home: MediaHomeService,
		private readonly media: AdminMediaService,
		private readonly trailers: MediaTrailerService,
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly buddyHttp: BuddyHttpClient,
	) {}

	@Get("/home")
	async getHome(@HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		return this.home.home(policy.userId, policy);
	}

	@Get("/items/:id/progress")
	async getProgress(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		const isLocal = await this.requireVisible(authorization, id);
		if (!isLocal) {
			return { positionSeconds: 0, durationSeconds: 0, completed: false };
		}
		return this.home.getProgress(user.id, id.toLowerCase());
	}

	@Put("/items/:id/progress")
	@Returns(204)
	async saveProgress(@PathParams("id") id: string, @BodyParams() request: WatchProgressRequest, @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		const isLocal = await this.requireVisible(authorization, id);
		if (!isLocal) return;
		await this.home.saveProgress(user.id, id.toLowerCase(), request.positionSeconds, request.durationSeconds, request.locator);
	}

	@Put("/items/:id/watched")
	@Returns(204)
	async setWatched(@PathParams("id") id: string, @BodyParams() request: WatchedRequest, @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		const isLocal = await this.requireVisible(authorization, id);
		if (!isLocal) return;
		await this.home.setWatched(user.id, id.toLowerCase(), request.watched);
	}

	@Get("/search/genres")
	async genres(@Context() ctx: PlatformContext, @HeaderParams("authorization") authorization?: string) {
		ctx.response.setHeader("Cache-Control", "private, max-age=300");
		return this.home.genres(await this.access.resolve(authorization));
	}

	@Get("/search")
	async search(
		@QueryParams("q", String) q: string | undefined,
		@QueryParams("type", String) type: string | undefined,
		@QueryParams("genre", String) genre: string | undefined,
		@QueryParams("yearFrom", Number) yearFrom: number | undefined,
		@QueryParams("yearTo", Number) yearTo: number | undefined,
		@QueryParams("sort", String) sort: string | undefined,
		@QueryParams("unwatched", String) unwatched: string | undefined,
		@QueryParams("includeChildren", Boolean) includeChildren: boolean | undefined,
		@Context() ctx: PlatformContext,
		@HeaderParams("authorization") authorization?: string,
		@QueryParams("cast", String) cast?: string,
		@QueryParams("studio", String) studio?: string,
		@QueryParams("runtimeFrom", Number) runtimeFrom?: number,
		@QueryParams("runtimeTo", Number) runtimeTo?: number,
		@QueryParams("hdr", String) hdr?: string,
		@QueryParams("resolution", Number) resolution?: number,
		@QueryParams("audioLanguage", String) audioLanguage?: string,
		@QueryParams("limit", Number) limit?: number,
		@QueryParams("offset", Number) offset?: number,
	) {
		const policy = await this.access.resolve(authorization);
		const result = await this.home.search(
			policy.userId,
			typeof q === "string" ? q : "",
			{
				type: typeof type === "string" ? type : undefined,
				genre: typeof genre === "string" ? genre : undefined,
				yearFrom: Number.isInteger(yearFrom) ? yearFrom : undefined,
				yearTo: Number.isInteger(yearTo) ? yearTo : undefined,
				sort: typeof sort === "string" ? sort : undefined,
				unwatched: unwatched === "true",
				includeChildren: includeChildren === true,
				cast,
				studio,
				runtimeFrom,
				runtimeTo,
				hdr,
				resolution,
				audioLanguage,
			},
			policy,
		);
		ctx.response.setHeader("X-Flixer-Search-Engine", result.engine);
		const start = typeof offset === "number" && Number.isInteger(offset) && offset >= 0 ? offset : 0;
		const max = typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : undefined;
		return max !== undefined ? result.items.slice(start, start + max) : result.items;
	}

	@Get("/people/:id/image")
	async personImage(@PathParams("id") id: string, @QueryParams("w", Number) width: number | undefined, @Context() ctx: PlatformContext, @HeaderParams("authorization") authorization?: string, @HeaderParams("x-flixer-app-image-cache") appCache?: string, @HeaderParams("if-none-match") validator?: string) {
		await this.authService.getAuthenticatedUser(authorization);
		const image = await this.home.personImage(id, width);
		return imageCacheResponse(ctx, image, "private, max-age=86400", appCache, validator);
	}

	@Get("/people/:id")
	async person(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		return this.home.person(id, await this.access.resolve(authorization));
	}

	@Put("/people/:id")
	async updatePerson(
		@PathParams("id") id: string,
		@BodyParams() body: { description?: string | null; biography?: string | null; image?: string | null; source?: string | null; sourceUrl?: string | null },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.home.updatePersonProfile(id, body ?? {});
	}

	@Post("/people/:id/refresh")
	async refreshPerson(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.home.refreshPersonProfile(id);
	}

	@Post("/people/:id/flixerdb/lookup")
	async lookupPersonFlixerDb(
		@PathParams("id") id: string,
		@BodyParams() body: { flixerId?: string; name?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.home.lookupPersonFlixerDb(id, body ?? {});
	}

	@Post("/people/:id/flixerdb/apply")
	async applyPersonFlixerDb(
		@PathParams("id") id: string,
		@BodyParams() body: { flixerId?: string; name?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.home.applyPersonFlixerDb(id, body ?? {});
	}

	@Post("/people/:id/image")
	@MulterOptions({ limits: { fileSize: 10 * 1024 * 1024, files: 1 } })
	async uploadPersonImage(
		@PathParams("id") id: string,
		@MultipartFile("image") file: PlatformMulterFile,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.home.uploadPersonImage(id, file?.buffer);
	}

	@Delete("/people/:id/image")
	async deletePersonImage(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.home.deletePersonImage(id);
	}

	@Get("/people/:id/tracks")
	async personTracks(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		return this.home.personTracks(id, await this.access.resolve(authorization));
	}

	@Get("/browse-artists")
	@Returns(200, ArtistBrowseResponse)
	async browseArtists(@QueryParams("sort", String) sort: string | undefined, @QueryParams("offset", Number) offset: number | undefined, @QueryParams("limit", Number) limit: number | undefined, @HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		const safeOffset = Number.isInteger(offset) && (offset as number) > 0 ? (offset as number) : 0;
		const safeLimit = Number.isInteger(limit) && (limit as number) > 0 ? Math.min(limit as number, 100) : 48;
		return this.home.browseArtists(typeof sort === "string" ? sort : "added", safeOffset, safeLimit, policy);
	}

	@Get("/browse/:kind")
	async browse(@PathParams("kind") kind: string, @QueryParams("sort", String) sort: string | undefined, @QueryParams("offset", Number) offset: number | undefined, @QueryParams("limit", Number) limit: number | undefined, @HeaderParams("authorization") authorization?: string, @QueryParams("genre", String) genre?: string, @QueryParams("yearFrom", Number) yearFrom?: number, @QueryParams("yearTo", Number) yearTo?: number, @QueryParams("unwatched", String) unwatched?: string, @QueryParams("cast", String) cast?: string, @QueryParams("studio", String) studio?: string, @QueryParams("runtimeFrom", Number) runtimeFrom?: number, @QueryParams("runtimeTo", Number) runtimeTo?: number, @QueryParams("hdr", String) hdr?: string, @QueryParams("resolution", Number) resolution?: number, @QueryParams("audioLanguage", String) audioLanguage?: string) {
		const policy = await this.access.resolve(authorization);
		const safeOffset = Number.isInteger(offset) && (offset as number) > 0 ? (offset as number) : 0;
		const safeLimit = Number.isInteger(limit) && (limit as number) > 0 ? Math.min(limit as number, 100) : 48;
		return this.home.browse(kind, typeof sort === "string" ? sort : "added", safeOffset, safeLimit, policy, {
			genre,
			yearFrom,
			yearTo,
			unwatched: unwatched === "true",
			cast,
			studio,
			runtimeFrom,
			runtimeTo,
			hdr,
			resolution,
			audioLanguage,
		});
	}

	@Get("/items/:id")
	async item(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		return this.home.detail(id.toLowerCase(), policy.userId, policy);
	}

	@Get("/items/:id/trailer")
	@Returns(200, TrailerResponse)
	async trailer(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		await this.requireVisible(authorization, id);
		return { trailer: await this.trailers.trailer(id.toLowerCase(), authorization) };
	}

	@Post("/items/:id/trailer/cache")
	@Returns(204)
	async cacheTrailer(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) throw new NotFound("Media item not found.");
		await this.trailers.cacheTrailer(id.toLowerCase(), authorization);
	}

	@Delete("/items/:id/trailer/cache")
	@Returns(204)
	async removeTrailer(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) throw new NotFound("Media item not found.");
		await this.trailers.removeTrailer(id.toLowerCase(), authorization);
	}

	@Get("/trailers/cache")
	async listCachedTrailers(@HeaderParams("authorization") authorization?: string) {
		return this.trailers.listCached(authorization);
	}

	/** An image's bytes. Authenticated, so the web app fetches it with its token rather than using a plain img src. */
	@Get("/items/:id/images/:index")
	async image(@PathParams("id") id: string, @PathParams("index", Number) index: number, @QueryParams("w", Number) width: number | undefined, @Context() ctx: PlatformContext, @HeaderParams("authorization") authorization?: string, @HeaderParams("x-flixer-app-image-cache") appCache?: string, @HeaderParams("if-none-match") validator?: string) {
		const policy = await this.access.resolve(authorization);
		if (!AuthService.isUuid(id) || !Number.isInteger(index) || index < 0) {
			throw new NotFound("Image not found.");
		}
		const targetId = id.toLowerCase();
		const blocked = await this.access.blockReason(policy, targetId);
		if (blocked && (blocked === "library" || policy.displayMode === "hidden")) {
			throw new NotFound("Image not found.");
		}
		try {
			const image = await this.media.image(targetId, index, width);
			return imageCacheResponse(ctx, image, "private, no-store", appCache, validator);
		} catch (error) {
			if (!(error instanceof NotFound)) throw error;
			const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id: targetId, available: true });
			if (!remote) throw error;
			const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: remote.buddyServerId, status: "connected" });
			if (!buddy) throw error;
			const qs = width ? `?w=${width}` : "";
			const res = await this.buddyHttp.getBuffer(buddy.advertisedEndpoint, `/api/v1/federation/items/${remote.remoteItemId}/images/${index}${qs}`, { signed: true });
			if (res.status < 200 || res.status >= 300) {
				throw new NotFound("Image not found.");
			}
			return imageCacheResponse(ctx, { data: res.data, mime: res.contentType }, "private, no-store", appCache, validator);
		}
	}

	/** Hides blocked items from watch-state routes the same way the item endpoints do. */
	private async requireVisible(authorization: string | undefined, id: string): Promise<boolean> {
		if (await this.access.isVisible(await this.access.resolve(authorization), id.toLowerCase())) {
			return true;
		}
		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id: id.toLowerCase(), available: true });
		if (remote) {
			return false;
		}
		throw new NotFound("Media item not found.");
	}
}
