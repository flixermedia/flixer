import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { Server } from "node:http";
import { AdminIndexerService } from "../api/indexer/adminIndexerService.js";
import { AuthService } from "../api/auth/authService.js";
import { DevicesService } from "../api/devices/devicesService.js";
import { NetworkSharesService } from "../api/networkShares/networkSharesService.js";
import { OverviewService } from "../api/overview/overviewService.js";
import { StreamsService } from "../api/streams/streamsService.js";
import { isInvitesOnlyMode } from "../config/runtimeMode.js";
import { isLiveTopic, LiveHub, type LiveTopic } from "./liveHub.js";
import { LIVE_PATH, LiveSocketServer } from "./liveSocketServer.js";
import { WsTunnelServer } from "../ws/wsTunnelServer.js";

/** Owns the live admin socket and the hub that feeds it. Controllers call invalidate() after changing something. */
@Injectable()
export class LiveService {

	private readonly hub = new LiveHub();
	private socketServer?: LiveSocketServer;

	constructor(
		private readonly authService: AuthService,
		private readonly overview: OverviewService,
		private readonly streams: StreamsService,
		private readonly devices: DevicesService,
		private readonly indexer: AdminIndexerService,
		private readonly shares: NetworkSharesService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {
		this.hub.define("overview", { intervalMs: 10_000, load: () => this.overview.get() });
		if (!isInvitesOnlyMode()) {
			this.hub.define("streams", { intervalMs: 2_000, load: () => this.streams.fetchSessions() });
			this.hub.define("devices", { intervalMs: 15_000, perSession: true, load: ({ sessionId }) => this.devices.list(sessionId) });
			this.hub.define("indexer", { intervalMs: 2_000, load: () => this.indexer.status() });
			this.hub.define("shares", { intervalMs: 3_000, load: async () => this.shares.list() });
		}
	}

	/** Pushes fresh data for a topic to its subscribers right away. */
	invalidate(...topics: LiveTopic[]): void {
		for (const topic of topics) {
			this.hub.invalidate(topic);
		}
	}

	$onReady(): void {
		this.wsTunnel?.registerChannel("live:*", (channel, identity, send) => {
			if (!identity.isAdmin) throw new Error("Admin access required");
			const topic = channel.slice("live:".length);
			if (!isLiveTopic(topic)) throw new Error(`Unknown live topic: ${topic}`);
			const unsub = this.hub.subscribe(topic, { sessionId: identity.userId }, (t, data) => {
				send({ topic: t, data });
			});
			return { unsubscribe: unsub };
		});
	}

	$onDestroy(): void {
		this.socketServer?.close();
		this.socketServer = undefined;
	}
}
