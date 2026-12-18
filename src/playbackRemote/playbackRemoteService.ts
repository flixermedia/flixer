import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { Server } from "node:http";
import { AuthService } from "../api/auth/authService.js";
import { PLAYBACK_REMOTE_PATH, PlaybackRemoteSocketServer } from "./playbackRemoteSocketServer.js";
import { WsTunnelServer } from "../ws/wsTunnelServer.js";

@Injectable()
export class PlaybackRemoteService {

	private socketServer?: PlaybackRemoteSocketServer;

	constructor(
		private readonly authService: AuthService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		const devices = new Map<string, { userId: string; clientId: string; deviceName: string; player?: unknown; updatedAt: number; send: (data: unknown) => void }>();
		const broadcast = (userId: string) => {
			const list = [...devices.values()]
				.filter((d) => d.userId === userId && Date.now() - d.updatedAt < 10_000)
				.map(({ clientId, deviceName, player, updatedAt }) => ({ clientId, deviceName, ...(player ? { player } : {}), updatedAt }));
			for (const d of devices.values()) {
				if (d.userId === userId) d.send({ type: "devices", devices: list });
			}
		};
		this.wsTunnel?.registerChannel("playback-remote", (_channel, identity, send) => {
			let myClientId: string | undefined;
			const list = [...devices.values()]
				.filter((d) => d.userId === identity.userId && Date.now() - d.updatedAt < 10_000)
				.map(({ clientId, deviceName, player, updatedAt }) => ({ clientId, deviceName, ...(player ? { player } : {}), updatedAt }));
			send({ type: "devices", devices: list });
			return {
				unsubscribe: () => {
					if (myClientId) {
						devices.delete(myClientId);
						broadcast(identity.userId);
					}
				},
				onMessage: (payload) => {
					const msg = payload as Record<string, unknown> | undefined;
					if (!msg || typeof msg !== "object") return;
					if (msg.type === "state" && typeof msg.clientId === "string" && typeof msg.deviceName === "string") {
						myClientId = msg.clientId;
						devices.set(msg.clientId, {
							userId: identity.userId,
							clientId: msg.clientId,
							deviceName: msg.deviceName.slice(0, 64),
							player: msg.player,
							updatedAt: Date.now(),
							send,
						});
						broadcast(identity.userId);
					} else if (msg.type === "command" && typeof msg.targetClientId === "string" && typeof msg.requestId === "string") {
						const target = devices.get(msg.targetClientId);
						if (!target || target.userId !== identity.userId) {
							send({ type: "command-result", requestId: msg.requestId, ok: false, reason: "offline" });
							return;
						}
						target.send({ type: "command", requestId: msg.requestId, command: msg.command });
						send({ type: "command-result", requestId: msg.requestId, ok: true });
					}
				},
			};
		});
	}

	$onDestroy(): void {
		this.socketServer?.close();
		this.socketServer = undefined;
	}
}
