import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { appConfig } from "../../config/store/appConfig.js";
import { CLOSE_UNAUTHORIZED, closeCodeFor } from "../../utils/socketCloseCodes.js";
import { MediaAccessService, type AccessPolicy } from "../access/mediaAccessService.js";
import { AuthService } from "../auth/authService.js";
import { WsTunnelServer } from "../../ws/wsTunnelServer.js";

export const KARAOKE_WS_PATH = "/api/music/karaoke/live";

const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_CLIENTS = 100;
const MAX_CLIENT_MESSAGE_BYTES = 4_096;

interface ClientConnection {
	authenticated: boolean;
	policy?: AccessPolicy;
	upstream?: WebSocket;
	subscribedItemId?: string;
	alive: boolean;
}

/**
 * Streams real-time Karaoke vocal separation progress from flixer-ai to authenticated Flixer Audio Player clients.
 *
 * Protocol:
 * 1. Client connects to `/api/music/karaoke/live` and sends `{"type":"auth","token":"<accessToken>"}`.
 * 2. Server replies `{"type":"ready"}`.
 * 3. Client sends `{"type":"subscribe","itemId":"<uuid>"}` (or `{"type":"unsubscribe"}`).
 * 4. Server forwards `{"type":"status","itemId":...,"status":...,"progress":...,"error":...}` updates.
 */
@Injectable()
export class KaraokeSocketServer {

	private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
	private readonly connections = new Map<WebSocket, ClientConnection>();
	private server?: Server;
	private heartbeat?: NodeJS.Timeout;
	private readonly onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => this.handleUpgrade(request, socket, head);

	constructor(
		private readonly access: MediaAccessService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("karaoke:*", async (channel, identity, send) => {
			const rawItemId = channel.slice("karaoke:".length);
			if (!AuthService.isUuid(rawItemId)) {
				send({ type: "status", itemId: rawItemId, status: "failed", progress: 0, error: "Invalid track identifier." });
				return { unsubscribe: () => undefined };
			}
			const itemId = rawItemId.toLowerCase();
			try {
				const policy = await this.access.forUser(identity.userId);
				await this.access.assertPlayable(policy, itemId);
			} catch {
				send({ type: "status", itemId, status: "failed", progress: 0, error: "Track unavailable." });
				return { unsubscribe: () => undefined };
			}
			const aiUrl = appConfig().get("aiUrl") || "http://ai:8094";
			const secret = appConfig().get("appSecret");
			if (!secret || Buffer.byteLength(secret) < 32) {
				send({ type: "status", itemId, status: "failed", progress: 0, error: "AI service authentication is not configured." });
				return { unsubscribe: () => undefined };
			}
			const wsUrl = new URL(`/api/v1/karaoke/ws/${encodeURIComponent(itemId)}`, `${aiUrl.replace(/\/+$/, "")}/`);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
			const upstream = new WebSocket(wsUrl.toString(), { headers: { "x-flixer-internal-token": secret } });
			upstream.on("message", (data) => {
				try {
					const payload = JSON.parse(String(data)) as Record<string, unknown>;
					send({ type: typeof payload.type === "string" ? payload.type : "status", ...payload });
				} catch {
					// Ignore malformed upstream frames.
				}
			});
			upstream.on("error", () => {
				send({ type: "status", itemId, status: "failed", progress: 0, error: "Lost connection to AI service." });
			});
			return {
				unsubscribe: () => upstream.close(),
				onMessage: (payload) => {
					const msg = payload as { type?: string; seconds?: number } | undefined;
					if (msg?.type === "seek" && typeof msg.seconds === "number" && Number.isFinite(msg.seconds) && upstream.readyState === WebSocket.OPEN) {
						upstream.send(JSON.stringify({ type: "seek", seconds: Math.max(0, msg.seconds) }));
					}
				},
			};
		});
	}

	$onDestroy(): void {
		clearInterval(this.heartbeat);
		this.server?.off("upgrade", this.onUpgrade);
		for (const [ws, conn] of this.connections) {
			conn.upstream?.close();
			ws.close(1001, "Server shutting down");
		}
		this.connections.clear();
		this.wss.close();
	}

	private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
		if (pathname !== KARAOKE_WS_PATH) {
			return;
		}
		if (this.connections.size >= MAX_CLIENTS) {
			socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		this.wss.handleUpgrade(request, socket, head, (ws) => this.onConnection(ws));
	}

	private onConnection(ws: WebSocket): void {
		const conn: ClientConnection = { authenticated: false, alive: true };
		this.connections.set(ws, conn);

		const authTimer = setTimeout(() => {
			if (!conn.authenticated) {
				ws.close(CLOSE_UNAUTHORIZED, "Authentication timed out");
			}
		}, AUTH_TIMEOUT_MS);

		ws.on("pong", () => {
			conn.alive = true;
		});
		ws.on("message", (raw) => void this.onMessage(ws, conn, raw));
		ws.on("error", () => ws.terminate());
		ws.on("close", () => {
			clearTimeout(authTimer);
			conn.upstream?.close();
			conn.upstream = undefined;
			this.connections.delete(ws);
		});
	}

	private async onMessage(ws: WebSocket, conn: ClientConnection, raw: RawData): Promise<void> {
		let msg: { type?: string; token?: string; itemId?: string; seconds?: number };
		try {
			msg = JSON.parse(String(raw)) as { type?: string; token?: string; itemId?: string; seconds?: number };
		} catch {
			return;
		}

		if (!conn.authenticated) {
			if (msg.type !== "auth" || typeof msg.token !== "string" || !msg.token) {
				ws.close(CLOSE_UNAUTHORIZED, "Authentication required");
				return;
			}
			try {
				conn.policy = await this.access.resolve(`Bearer ${msg.token}`);
				conn.authenticated = true;
				this.send(ws, { type: "ready" });
			} catch (error) {
				ws.close(closeCodeFor(error), "Authentication failed");
			}
			return;
		}

		if (msg.type === "unsubscribe") {
			conn.upstream?.close();
			conn.upstream = undefined;
			conn.subscribedItemId = undefined;
			return;
		}

		if (msg.type === "seek" && typeof msg.seconds === "number" && Number.isFinite(msg.seconds)) {
			if (conn.upstream?.readyState === WebSocket.OPEN) {
				conn.upstream.send(JSON.stringify({ type: "seek", seconds: Math.max(0, msg.seconds) }));
			}
			return;
		}

		if (msg.type === "subscribe" && typeof msg.itemId === "string") {
			if (!AuthService.isUuid(msg.itemId)) {
				this.send(ws, { type: "status", itemId: msg.itemId, status: "failed", progress: 0, error: "Invalid track identifier." });
				return;
			}
			const itemId = msg.itemId.toLowerCase();
			try {
				await this.access.assertPlayable(conn.policy!, itemId);
			} catch {
				this.send(ws, { type: "status", itemId, status: "failed", progress: 0, error: "Track unavailable." });
				return;
			}

			conn.upstream?.close();
			conn.subscribedItemId = itemId;

			const aiUrl = appConfig().get("aiUrl") || "http://ai:8094";
			const secret = appConfig().get("appSecret");
			if (!secret || Buffer.byteLength(secret) < 32) {
				this.send(ws, { type: "status", itemId, status: "failed", progress: 0, error: "AI service authentication is not configured." });
				return;
			}
			const wsUrl = new URL(`/api/v1/karaoke/ws/${encodeURIComponent(itemId)}`, `${aiUrl.replace(/\/+$/, "")}/`);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

			const upstream = new WebSocket(wsUrl.toString(), {
				headers: { "x-flixer-internal-token": secret },
			});
			conn.upstream = upstream;

			upstream.on("message", (data) => {
				if (conn.upstream !== upstream || conn.subscribedItemId !== itemId) return;
				try {
					const payload = JSON.parse(String(data)) as Record<string, unknown>;
					this.send(ws, { type: typeof payload.type === "string" ? payload.type : "status", ...payload });
				} catch {
					// Ignore malformed upstream frames.
				}
			});
			upstream.on("error", () => {
				if (conn.upstream === upstream) {
					this.send(ws, { type: "status", itemId, status: "failed", progress: 0, error: "Lost connection to AI service." });
				}
			});
		}
	}

	private pingClients(): void {
		for (const [ws, conn] of this.connections) {
			if (!conn.alive) {
				ws.terminate();
				continue;
			}
			conn.alive = false;
			ws.ping();
		}
	}

	private send(ws: WebSocket, message: unknown): void {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(message));
		}
	}
}
