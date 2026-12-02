import { Controller } from "@tsed/di";
import { BodyParams, HeaderParams, PathParams } from "@tsed/platform-params";
import { Delete, Get, Post, Returns, Security } from "@tsed/schema";
import { StreamsService, type TranscodingTestInput } from "./streamsService.js";
import { LiveService } from "../../live/liveService.js";

/** Admin view of the sessions flixer-streamer is currently remuxing or transcoding. */
@Controller("/admin/streams")
@Security("BearerAuth")
export class StreamsController {

	constructor(
		private readonly streamsService: StreamsService,
		private readonly live: LiveService,
	) {}

	@Get("/")
	listSessions(@HeaderParams("authorization") authorization?: string) {
		return this.streamsService.listSessions(authorization);
	}

	@Get("/transcoding/capabilities")
	transcodingCapabilities(@HeaderParams("authorization") authorization?: string) {
		return this.streamsService.getTranscodingCapabilities(authorization);
	}

	@Post("/transcoding/test")
	testTranscoding(@BodyParams() body: TranscodingTestInput, @HeaderParams("authorization") authorization?: string) {
		return this.streamsService.testTranscoding(body ?? {}, authorization);
	}

	@Delete("/:sessionId")
	@Returns(204)
	async cancelSession(@PathParams("sessionId") sessionId: string, @HeaderParams("authorization") authorization?: string) {
		await this.streamsService.cancelSession(sessionId, authorization);
		this.live.invalidate("streams", "overview");
	}
}
