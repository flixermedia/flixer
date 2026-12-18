import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { Server } from "node:http";
import { AuthService } from "../api/auth/authService.js";
import { LIVE_LOG_PATH, LiveLogSocketServer } from "./liveLogSocketServer.js";
import { liveLogHub } from "./liveLogHub.js";
import { WsTunnelServer } from "../ws/wsTunnelServer.js";

/** Attaches the live log WebSocket to flixer's HTTP server once it is listening. */
@Injectable()
export class LiveLogService {

	private socketServer?: LiveLogSocketServer;

	constructor(
		private readonly authService: AuthService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("logs", (_channel, identity, send) => {
			if (!identity.isAdmin) throw new Error("Admin access required");
			send({ type: "snapshot", entries: liveLogHub.snapshot() });
			const unsub = liveLogHub.subscribe((entry) => send({ type: "log", entry }));
			return { unsubscribe: unsub };
		});
	}

	$onDestroy(): void {
		this.socketServer?.close();
		this.socketServer = undefined;
	}
}
