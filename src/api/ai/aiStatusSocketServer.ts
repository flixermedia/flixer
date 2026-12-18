import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { appConfig } from "../../config/store/appConfig.js";
import { CLOSE_UNAUTHORIZED, closeCodeFor } from "../../utils/socketCloseCodes.js";
import { AuthService } from "../auth/authService.js";
import { AiAdminService } from "./aiAdminService.js";
import { WsTunnelServer } from "../../ws/wsTunnelServer.js";

export const AI_ADMIN_WS_PATH = "/api/admin/ai/live";

const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_CLIENTS = 25;
const MAX_CLIENT_MESSAGE_BYTES = 4_096;

interface ClientConnection {
	authenticated: boolean;
	upstream?: WebSocket;
	alive: boolean;
}

/**
 * Streams real-time AI service status and activity events from flixer-ai to authenticated admin clients.
 */
@Injectable()
export class AiStatusSocketServer {
	private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
	private readonly connections = new Map<WebSocket, ClientConnection>();
	private server?: Server;
	private heartbeat?: NodeJS.Timeout;
	private readonly onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => this.handleUpgrade(request, socket, head);

	constructor(
		private readonly authService: AuthService,
		private readonly aiAdminService: AiAdminService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("ai:status", (_channel, identity, send) => {
			if (!identity.isAdmin) throw new Error("Admin access required");
			const aiUrl = appConfig().get("aiUrl") || "http://ai:8094";
			const secret = appConfig().get("appSecret");
			if (!secret || Buffer.byteLength(secret) < 32) {
				void this.aiAdminService.configuration().then((configuration) => {
					send({
						type: "snapshot",
						status: { available: false, configuration, service: null, events: [], error: "AI service authentication is not configured." },
					});
				});
				return { unsubscribe: () => undefined };
			}
			const wsUrl = new URL("/api/v1/admin/ws", `${aiUrl.replace(/\/+$/, "")}/`);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
			const upstream = new WebSocket(wsUrl.toString(), { headers: { "x-flixer-internal-token": secret } });
			upstream.on("message", (data) => {
				void (async () => {
					try {
						const payload = JSON.parse(String(data)) as { type?: string; service?: unknown; events?: unknown };
						if (payload.type !== "snapshot") return;
						const configuration = await this.aiAdminService.configuration();
						send({
							type: "snapshot",
							status: { available: true, configuration, service: payload.service ?? null, events: Array.isArray(payload.events) ? payload.events : [] },
						});
					} catch {
						// Ignore malformed upstream frames.
					}
				})();
			});
			upstream.on("error", () => {
				void this.aiAdminService.configuration().then((configuration) => {
					send({
						type: "snapshot",
						status: { available: false, configuration, service: null, events: [], error: "Lost connection to AI service." },
					});
				});
			});
			return { unsubscribe: () => upstream.close() };
		});
	}

	$onDestroy(): void {
		this.server?.off("upgrade", this.onUpgrade);
		if (this.heartbeat) clearInterval(this.heartbeat);
		for (const [ws, conn] of this.connections) {
			conn.upstream?.close();
			ws.close();
		}
		this.connections.clear();
		this.wss.close();
	}

	private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
		if (pathname !== AI_ADMIN_WS_PATH) return;
		if (this.connections.size >= MAX_CLIENTS) {
			socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		this.wss.handleUpgrade(request, socket, head, (ws) => this.attachClient(ws));
	}

	private attachClient(ws: WebSocket): void {
		const conn: ClientConnection = { authenticated: false, alive: true };
		this.connections.set(ws, conn);

		const authTimer = setTimeout(() => {
			if (!conn.authenticated) ws.close(CLOSE_UNAUTHORIZED, "Authentication required");
		}, AUTH_TIMEOUT_MS);
		authTimer.unref();

		ws.on("pong", () => {
			conn.alive = true;
		});
		ws.on("message", (raw) => void this.handleMessage(ws, conn, raw));
		ws.on("close", () => {
			clearTimeout(authTimer);
			conn.upstream?.close();
			this.connections.delete(ws);
		});
	}

	private async handleMessage(ws: WebSocket, conn: ClientConnection, raw: RawData): Promise<void> {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(String(raw)) as Record<string, unknown>;
		} catch {
			return;
		}

		if (!conn.authenticated) {
			if (msg.type !== "auth" || typeof msg.token !== "string" || !msg.token) {
				ws.close(CLOSE_UNAUTHORIZED, "Authentication required");
				return;
			}
			try {
				await this.authService.requireAdmin(`Bearer ${msg.token}`);
			} catch (error) {
				ws.close(closeCodeFor(error, CLOSE_UNAUTHORIZED), "Unauthorized");
				return;
			}
			conn.authenticated = true;
			this.send(ws, { type: "ready" });
			this.connectUpstream(ws, conn);
		}
	}

	private connectUpstream(ws: WebSocket, conn: ClientConnection): void {
		const aiUrl = appConfig().get("aiUrl") || "http://ai:8094";
		const secret = appConfig().get("appSecret");
		if (!secret || Buffer.byteLength(secret) < 32) {
			void this.sendUnavailable(ws, "AI service authentication is not configured.");
			return;
		}
		const wsUrl = new URL("/api/v1/admin/ws", `${aiUrl.replace(/\/+$/, "")}/`);
		wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
		const upstream = new WebSocket(wsUrl.toString(), {
			headers: { "x-flixer-internal-token": secret },
		});
		conn.upstream = upstream;

		upstream.on("message", (data) => {
			if (conn.upstream !== upstream) return;
			void this.forwardSnapshot(ws, data);
		});
		upstream.on("error", () => {
			if (conn.upstream === upstream) {
				void this.sendUnavailable(ws, "Lost connection to AI service.");
			}
		});
		upstream.on("close", () => {
			if (conn.upstream === upstream && ws.readyState === WebSocket.OPEN) {
				ws.close(1013, "AI service disconnected");
			}
		});
	}

	private async forwardSnapshot(ws: WebSocket, data: RawData): Promise<void> {
		try {
			const payload = JSON.parse(String(data)) as { type?: string; service?: unknown; events?: unknown };
			if (payload.type !== "snapshot") return;
			const configuration = await this.aiAdminService.configuration();
			this.send(ws, {
				type: "snapshot",
				status: {
					available: true,
					configuration,
					service: payload.service ?? null,
					events: Array.isArray(payload.events) ? payload.events : [],
				},
			});
		} catch {
			// Ignore malformed upstream frames.
		}
	}

	private async sendUnavailable(ws: WebSocket, error: string): Promise<void> {
		try {
			const configuration = await this.aiAdminService.configuration();
			this.send(ws, {
				type: "snapshot",
				status: {
					available: false,
					configuration,
					service: null,
					events: [],
					error,
				},
			});
		} catch {
			// Ignore if shutting down.
		}
	}

	private pingClients(): void {
		for (const [ws, conn] of this.connections) {
			if (!conn.alive) {
				conn.upstream?.close();
				ws.terminate();
				this.connections.delete(ws);
				continue;
			}
			conn.alive = false;
			ws.ping();
		}
	}

	private send(ws: WebSocket, payload: Record<string, unknown>): void {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(payload));
		}
	}
}
