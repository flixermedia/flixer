import { Controller } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import { BodyParams, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Patch, Post, Put, Security } from "@tsed/schema";
import { MediaAccessService } from "../access/mediaAccessService.js";
import { AuthService } from "../auth/authService.js";
import { MusicQueueService } from "./musicQueueService.js";
import { MusicRadioService } from "./musicRadioService.js";
import { AddMusicQueueItemsRequest, MusicRadioQuery, ReorderMusicQueueRequest, ReplaceMusicQueueRequest, SaveQueueAsPlaylistRequest, UpdateMusicQueueStateRequest } from "./musicRequests.js";

function uuid(value: string, label = "Item"): string {

	if (!AuthService.isUuid(value)) throw new NotFound(`${label} not found.`);
	return value.toLowerCase();

}

@Controller("/music")
@Security("BearerAuth")
export class MusicController {

	constructor(
		private readonly auth: AuthService,
		private readonly access: MediaAccessService,
		private readonly queue: MusicQueueService,
		private readonly radio: MusicRadioService,
	) {}

	@Get("/queue")
	async getQueue(@HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		const response = await this.queue.getQueue(policy.userId);
		const visible = await this.access.visibleIds(
			policy,
			response.items.map((item) => item.id),
		);
		return { ...response, items: response.items.filter((item) => visible.has(item.id)) };
	}

	@Put("/queue")
	async replaceQueue(@BodyParams() request: ReplaceMusicQueueRequest, @HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		const itemIds = request.items.map((entry) => uuid(entry.itemId, "Track"));
		const visible = await this.access.visibleIds(policy, itemIds);
		const entries = request.items.map((entry, idx) => ({ itemId: itemIds[idx], sourceContext: entry.sourceContext ?? null })).filter((entry) => visible.has(entry.itemId));
		return this.queue.replaceQueue(policy.userId, entries, {
			currentIndex: request.currentIndex,
			positionSeconds: request.positionSeconds,
			shuffle: request.shuffle,
			repeatMode: request.repeatMode,
		});
	}

	@Post("/queue/items")
	async addQueueItems(@BodyParams() request: AddMusicQueueItemsRequest, @HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		const itemIds = request.itemIds.map((id) => uuid(id, "Track"));
		const visible = await this.access.visibleIds(policy, itemIds);
		return this.queue.addItems(
			policy.userId,
			itemIds.filter((id) => visible.has(id)),
			request.mode ?? "end",
			request.sourceContext ?? null,
		);
	}

	@Delete("/queue/items/:entryId")
	async removeQueueEntry(@PathParams("entryId") entryId: string, @HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		return this.queue.removeEntry(user.id, uuid(entryId, "Queue entry"));
	}

	@Put("/queue/order")
	async reorderQueue(@BodyParams() request: ReorderMusicQueueRequest, @HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		return this.queue.reorderQueue(
			user.id,
			request.entryIds.map((id) => uuid(id, "Queue entry")),
		);
	}

	@Patch("/queue/state")
	async updateQueueState(@BodyParams() request: UpdateMusicQueueStateRequest, @HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		return this.queue.updateState(user.id, request);
	}

	@Post("/queue/save-playlist")
	async saveQueueAsPlaylist(@BodyParams() request: SaveQueueAsPlaylistRequest, @HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		return this.queue.saveAsPlaylist(user.id, request.name, request.isPublic ?? false);
	}

	@Get("/radio")
	async getRadio(@QueryParams() query: MusicRadioQuery, @HeaderParams("authorization") authorization?: string) {
		const policy = await this.access.resolve(authorization);
		const tracks = await this.radio.generateRadio(policy, {
			seedTrackId: query.seedTrackId,
			seedAlbumId: query.seedAlbumId,
			seedArtistId: query.seedArtistId,
			genre: query.genre,
			limit: query.limit,
			excludeIds: query.excludeIds,
		});
		return { tracks };
	}
}
