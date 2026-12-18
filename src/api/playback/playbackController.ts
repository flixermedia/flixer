import { Controller } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Get, Post, Security } from "@tsed/schema";
import { AuthService } from "../auth/authService.js";
import { PlaybackService } from "./playbackService.js";

@Controller("/playback")
export class PlaybackController {

	constructor(private readonly playbackService: PlaybackService) {}

	@Get("/samples")
	@Security("BearerAuth")
	listSamples(@HeaderParams("authorization") authorization?: string) {
		return this.playbackService.listSamples(authorization);
	}

	@Post("/items/:id/playback-info")
	@Security("BearerAuth")
	itemPlaybackInfo(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		return this.playbackService.createItemPlaybackInfo(id.toLowerCase(), authorization);
	}

	@Post("/items/:id/download-info")
	@Security("BearerAuth")
	itemDownloadInfo(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Media item not found.");
		}
		return this.playbackService.createItemDownloadInfo(id.toLowerCase(), authorization);
	}

	@Post("/items/:id/book-info")
	@Security("BearerAuth")
	itemBookInfo(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Book not found.");
		}
		return this.playbackService.createBookDeliveryInfo(id.toLowerCase(), authorization);
	}

	@Post("/guide-channels/:id/playback-info")
	@Security("BearerAuth")
	channelPlaybackInfo(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Guide channel not found.");
		}
		return this.playbackService.createGuideChannelPlaybackInfo(id.toLowerCase(), authorization);
	}

	@Post("/samples/:id/playback-info")
	@Security("BearerAuth")
	playbackInfo(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		return this.playbackService.createPlaybackInfo(id, authorization);
	}

	private extraQueryParams(rawUrl: string | undefined): string {
		const qIndex = (rawUrl ?? "").indexOf("?");
		const params = new URLSearchParams(qIndex >= 0 ? (rawUrl ?? "").slice(qIndex + 1) : "");
		params.delete("t");
		return params.toString();
	}

	@Get("/remote-stream-info")
	async remoteStreamInfo(@QueryParams("t") token: string, @Context() ctx: PlatformContext) {
		return this.playbackService.openRemoteStreamInfo(token ?? "", this.extraQueryParams(ctx.request.url));
	}

	@Get("/remote-stream-lyrics")
	async remoteStreamLyrics(@QueryParams("t") token: string, @Context() ctx: PlatformContext) {
		ctx.response.contentType("text/plain; charset=utf-8");
		return this.playbackService.openRemoteStreamLyrics(token ?? "");
	}

	@Get("/remote-stream")
	async remoteStream(
		@QueryParams("t") token: string,
		@HeaderParams("range") range: string | undefined,
		@Context() ctx: PlatformContext,
	) {
		const upstream = await this.playbackService.openRemoteStream(token ?? "", range, this.extraQueryParams(ctx.request.url));
		const rawReply = ctx.response.raw as {
			code?: (s: number) => void;
			header?: (k: string, v: string) => void;
			send?: (body: unknown) => void;
		};
		const status = upstream.statusCode ?? 200;
		rawReply.code?.(status);
		for (const header of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control"]) {
			const val = upstream.headers[header];
			if (typeof val === "string") {
				rawReply.header?.(header, val);
			}
		}
		rawReply.header?.("access-control-allow-origin", "*");
		rawReply.header?.("access-control-expose-headers", "Accept-Ranges, Content-Length, Content-Range");
		return rawReply.send ? rawReply.send(upstream) : upstream;
	}
}
