import { Controller } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import { HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Get, Post, Security } from "@tsed/schema";
import { AuthService } from "../auth/authService.js";
import { BuddyPlaybackService } from "./buddyPlaybackService.js";
import { BuddySyncService } from "./buddySyncService.js";

/** User-facing discovery and playback endpoints for permitted remote Buddy media. */
@Controller("/buddies")
@Security("BearerAuth")
export class BuddyCatalogueController {

	constructor(
		private readonly authService: AuthService,
		private readonly syncService: BuddySyncService,
		private readonly playbackService: BuddyPlaybackService,
	) {}

	@Get("/libraries")
	async listRemoteLibraries(@HeaderParams("authorization") authorization?: string) {
		await this.authService.getAuthenticatedUser(authorization);
		return this.syncService.listRemoteLibrariesForUser();
	}

	@Get("/items")
	async listRemoteItems(
		@QueryParams("buddyServerId") buddyServerId?: string,
		@QueryParams("libraryId") libraryId?: string,
		@QueryParams("query") query?: string,
		@QueryParams("limit") limit?: number,
		@QueryParams("offset") offset?: number,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.getAuthenticatedUser(authorization);
		return this.syncService.listRemoteItemsForUser({ buddyServerId, libraryId, query, limit, offset });
	}

	@Post("/:buddyId/items/:remoteItemId/playback-info")
	async requestRemotePlayback(@PathParams("buddyId") buddyId: string, @PathParams("remoteItemId") remoteItemId: string, @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		if (!AuthService.isUuid(buddyId) || !AuthService.isUuid(remoteItemId)) {
			throw new NotFound("Remote media item not found.");
		}
		return this.playbackService.requestRemotePlayback(user.id, buddyId.toLowerCase(), remoteItemId.toLowerCase());
	}
}
