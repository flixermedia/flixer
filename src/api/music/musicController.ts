import { Readable } from "node:stream";
import { Controller } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { BodyParams, Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Patch, Post, Put, Security } from "@tsed/schema";
import { MediaAccessService } from "../access/mediaAccessService.js";
import { AuthService } from "../auth/authService.js";
import { MusicKaraokeService } from "./musicKaraokeService.js";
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
		private readonly karaoke: MusicKaraokeService,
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

	@Post("/karaoke/:itemId/prepare")
	async prepareKaraoke(
		@PathParams("itemId") itemId: string,
		@BodyParams() body?: { startSeconds?: number },
		@HeaderParams("authorization") authorization?: string,
	) {
		const id = uuid(itemId, "Track");
		const policy = await this.access.resolve(authorization);
		await this.access.assertPlayable(policy, id);
		const startSeconds = typeof body?.startSeconds === "number" && Number.isFinite(body.startSeconds) ? Math.max(0, body.startSeconds) : 0;
		return this.karaoke.prepare(id, startSeconds);
	}

	@Get("/karaoke/:itemId/status")
	async karaokeStatus(@PathParams("itemId") itemId: string, @HeaderParams("authorization") authorization?: string) {
		const id = uuid(itemId, "Track");
		const policy = await this.access.resolve(authorization);
		await this.access.assertPlayable(policy, id);
		return this.karaoke.status(id);
	}

	@Get("/karaoke/:itemId/stems/:stem")
	async karaokeStem(
		@PathParams("itemId") itemId: string,
		@PathParams("stem") stem: string,
		@Context() ctx: PlatformContext,
		@QueryParams("token") token?: string,
		@HeaderParams("authorization") authorization?: string,
		@HeaderParams("range") range?: string,
	) {
		const id = uuid(itemId, "Track");
		const authHeader = token ? `Bearer ${token}` : authorization;
		const policy = await this.access.resolve(authHeader);
		await this.access.assertPlayable(policy, id);
		const upstream = await this.karaoke.openStemStream(id, stem, range);
		const rawReply = ctx.response.raw as {
			code?: (s: number) => void;
			header?: (k: string, v: string) => void;
			send?: (body: unknown) => void;
		};
		rawReply.code?.(upstream.status);
		for (const header of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control"]) {
			const val = upstream.headers.get(header);
			if (val) rawReply.header?.(header, val);
		}
		rawReply.header?.("access-control-allow-origin", "*");
		rawReply.header?.("access-control-expose-headers", "Accept-Ranges, Content-Length, Content-Range");
		if (!upstream.body) {
			return rawReply.send ? rawReply.send(Buffer.alloc(0)) : Buffer.alloc(0);
		}
		const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
		return rawReply.send ? rawReply.send(nodeStream) : nodeStream;
	}

	@Get("/karaoke/:itemId/chunks/:chunkIndex/:stem")
	async karaokeChunk(
		@PathParams("itemId") itemId: string,
		@PathParams("chunkIndex") chunkIndex: number,
		@PathParams("stem") stem: string,
		@Context() ctx: PlatformContext,
		@QueryParams("token") token?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const id = uuid(itemId, "Track");
		const authHeader = token ? `Bearer ${token}` : authorization;
		const policy = await this.access.resolve(authHeader);
		await this.access.assertPlayable(policy, id);
		const upstream = await this.karaoke.openChunkStream(id, Number(chunkIndex), stem);
		const rawReply = ctx.response.raw as {
			code?: (s: number) => void;
			header?: (k: string, v: string) => void;
			send?: (body: unknown) => void;
		};
		rawReply.code?.(upstream.status);
		for (const header of ["content-type", "content-length", "cache-control"]) {
			const val = upstream.headers.get(header);
			if (val) rawReply.header?.(header, val);
		}
		rawReply.header?.("access-control-allow-origin", "*");
		if (!upstream.body) {
			return rawReply.send ? rawReply.send(Buffer.alloc(0)) : Buffer.alloc(0);
		}
		const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
		return rawReply.send ? rawReply.send(nodeStream) : nodeStream;
	}
}
