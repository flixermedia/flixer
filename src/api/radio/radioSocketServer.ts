import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { AuthService } from "../auth/authService.js";
import { CLOSE_UNAUTHORIZED } from "../../utils/socketCloseCodes.js";
import { RadioBroadcastService, type RadioNowPlaying } from "./radioBroadcastService.js";

export const RADIO_WS_PATH = "/api/radio/ws";
const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 30_000;

interface RadioClientState {
	authenticated: boolean;
	alive: boolean;
}

/** WebSocket server pushing synchronized multi-station Flixer Radio state to listeners. */
export class RadioSocketServer {

	private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
	private readonly clients = new Map<WebSocket, RadioClientState>();
	private server?: Server;
	private heartbeat?: NodeJS.Timeout;
	private unsubscribeBroadcast?: () => void;
	private readonly onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => this.handleUpgrade(request, socket, head);

	constructor(
		private readonly authenticate: (token: string) => Promise<void>,
		private readonly broadcast: RadioBroadcastService,
	) {}

	attach(server: Server): void {
		this.server = server;
		server.on("upgrade", this.onUpgrade);
		this.unsubscribeBroadcast = this.broadcast.onStateChange((state) => this.broadcastState(state));
		this.heartbeat = setInterval(() => {
			for (const [ws, client] of this.clients) {
				if (!client.alive) {
					ws.terminate();
					continue;
				}
				client.alive = false;
				ws.ping();
			}
		}, HEARTBEAT_INTERVAL_MS);
	}

	close(): void {
		if (this.heartbeat) clearInterval(this.heartbeat);
		this.unsubscribeBroadcast?.();
		this.server?.off("upgrade", this.onUpgrade);
		for (const ws of this.clients.keys()) {
			ws.close(1001, "Server shutting down");
		}
		this.clients.clear();
		this.wss.close();
	}

	private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		const path = (request.url ?? "").split("?")[0];
		if (path !== RADIO_WS_PATH) return;

		this.wss.handleUpgrade(request, socket, head, (ws) => {
			this.onConnection(ws);
		});
	}

	private onConnection(ws: WebSocket): void {
		const state: RadioClientState = { authenticated: false, alive: true };
		this.clients.set(ws, state);

		const authTimer = setTimeout(() => {
			if (!state.authenticated) {
				ws.close(CLOSE_UNAUTHORIZED, "Authentication timeout");
			}
		}, AUTH_TIMEOUT_MS);

		ws.on("pong", () => {
			state.alive = true;
		});

		ws.on("message", (raw: RawData) => {
			if (state.authenticated) return;
			try {
				const parsed = JSON.parse(raw.toString("utf8")) as { type?: string; token?: string };
				if (parsed.type !== "auth" || typeof parsed.token !== "string" || !parsed.token) {
					ws.close(CLOSE_UNAUTHORIZED, "Expected auth message");
					return;
				}
				void this.authenticate(parsed.token)
					.then(() => {
						clearTimeout(authTimer);
						state.authenticated = true;
						this.broadcast.incrementWsListeners();
						this.send(ws, { type: "stations_state", data: this.broadcast.getAllNowPlaying() });
					})
					.catch(() => {
						clearTimeout(authTimer);
						ws.close(CLOSE_UNAUTHORIZED, "Invalid token");
					});
			} catch {
				ws.close(CLOSE_UNAUTHORIZED, "Malformed message");
			}
		});

		ws.on("close", () => {
			clearTimeout(authTimer);
			const wasAuthed = state.authenticated;
			this.clients.delete(ws);
			if (wasAuthed) {
				this.broadcast.decrementWsListeners();
			}
		});
	}

	private broadcastState(nowPlaying: RadioNowPlaying): void {
		for (const [ws, client] of this.clients) {
			if (client.authenticated && ws.readyState === WebSocket.OPEN) {
				this.send(ws, { type: "now_playing", data: nowPlaying });
			}
		}
	}

	private send(ws: WebSocket, payload: unknown): void {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(payload));
		}
	}
}

/** Owns the Flixer Radio WebSocket and permanent station startup lifecycle. */
@Injectable()
export class RadioGateway {

	private socketServer?: RadioSocketServer;

	constructor(
		private readonly authService: AuthService,
		private readonly broadcast: RadioBroadcastService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
	) {}

	$onReady(): void {
		const server = this.platformApp.getApp().server;
		if (!server) {
			logger().warn("Flixer Radio WebSocket unavailable: HTTP server not found.");
			return;
		}
		this.socketServer = new RadioSocketServer(async (token) => {
			await this.authService.getAuthenticatedUser(`Bearer ${token}`);
		}, this.broadcast);
		this.socketServer.attach(server);
		void this.broadcast.syncPermanentStations();
		logger().info(`Flixer Radio WebSocket available on ${RADIO_WS_PATH}.`);
	}

	$onDestroy(): void {
		this.broadcast.stopAll();
		this.socketServer?.close();
		this.socketServer = undefined;
	}
}
