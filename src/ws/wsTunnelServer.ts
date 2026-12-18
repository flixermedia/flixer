import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { AuthService } from "../api/auth/authService.js";
import { RlsDataSource } from "../datasources/rlsDataSource.datasource.js";
import { runWithRlsTransaction } from "../datasources/rlsContext.js";
import { CLOSE_UNAUTHORIZED } from "../utils/socketCloseCodes.js";

export const WS_TUNNEL_PATH = "/api/v1/ws";

const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_CLIENTS = 200;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

export interface WsIdentity {
	userId: string;
	isAdmin: boolean;
}

export interface WsChannelSubscription {
	unsubscribe: () => void;
	onMessage?: (payload: unknown) => void | Promise<void>;
}

export type WsChannelHandler = (
	channel: string,
	identity: WsIdentity,
	send: (data: unknown) => void,
) => WsChannelSubscription | Promise<WsChannelSubscription>;

interface TunnelConnection {
	authenticated: boolean;
	identity?: WsIdentity;
	alive: boolean;
	subscriptions: Map<string, WsChannelSubscription>;
}

export type WsAuthenticator = (token: string) => Promise<WsIdentity>;

/**
 * Single multiplexed WebSocket tunnel (`/api/v1/ws`) shared by flixer-web and
 * all backend realtime channels (live, notifications, chat, party, playback, AI, logs).
 */
@Injectable()
export class WsTunnelServer {

	private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
	private readonly connections = new Map<WebSocket, TunnelConnection>();
	private readonly handlers: Array<{ prefix: string; exact: boolean; handler: WsChannelHandler }> = [];
	private server?: Server;
	private heartbeat?: NodeJS.Timeout;
	private readonly onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => this.handleUpgrade(request, socket, head);
	private authenticate: WsAuthenticator;

	constructor(
		@Inject(AuthService) private readonly authService?: AuthService,
		@Inject(PlatformApplication) private readonly platformApp?: PlatformApplication<{ server?: Server }>,
		@Inject(RlsDataSource) private readonly rlsDataSource?: RlsDataSource,
	) {
		this.authenticate = async (token: string) => {
			if (!this.authService) throw new Error("AuthService unavailable");
			const user = await this.authService.getAuthenticatedUser(`Bearer ${token}`);
			return { userId: user.id, isAdmin: user.role === "admin" };
		};
	}

	setAuthenticator(auth: WsAuthenticator): void {
		this.authenticate = auth;
	}

	$onReady(): void {
		const server = this.platformApp?.getApp().server;
		if (!server) {
			logger().warn("Unified WebSocket tunnel unavailable: HTTP server could not be located.");
			return;
		}
		this.attach(server);
		logger().info(`Unified WebSocket tunnel listening on ${WS_TUNNEL_PATH}.`);
	}

	$onDestroy(): void {
		this.close();
	}

	registerChannel(pattern: string, handler: WsChannelHandler): void {
		const exact = !pattern.endsWith("*");
		const prefix = exact ? pattern : pattern.slice(0, -1);
		this.handlers.push({ prefix, exact, handler });
	}

	publish(channel: string, data: unknown): void {
		for (const [ws, conn] of this.connections) {
			if (conn.authenticated && conn.subscriptions.has(channel)) {
				this.sendJson(ws, { type: "event", channel, data });
			}
		}
	}

	publishToUser(userId: string, channel: string, data: unknown): void {
		for (const [ws, conn] of this.connections) {
			if (conn.authenticated && conn.identity?.userId === userId && conn.subscriptions.has(channel)) {
				this.sendJson(ws, { type: "event", channel, data });
			}
		}
	}

	attach(server: Server): void {
		this.server = server;
		server.on("upgrade", this.onUpgrade);
		this.heartbeat = setInterval(() => this.pingClients(), HEARTBEAT_INTERVAL_MS);
		this.heartbeat.unref();
	}

	close(): void {
		this.server?.off("upgrade", this.onUpgrade);
		this.server = undefined;
		if (this.heartbeat) {
			clearInterval(this.heartbeat);
			this.heartbeat = undefined;
		}
		for (const [ws, conn] of this.connections) {
			this.cleanupConnection(ws, conn);
			ws.close(1001, "Server shutting down");
		}
		this.connections.clear();
		this.wss.close();
	}

	private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
		if (pathname !== WS_TUNNEL_PATH) return;
		if (this.connections.size >= MAX_CLIENTS) {
			socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
			socket.destroy();
			return;
		}
		this.wss.handleUpgrade(request, socket, head, (ws) => this.onConnection(ws));
	}

	private onConnection(ws: WebSocket): void {
		const conn: TunnelConnection = {
			authenticated: false,
			alive: true,
			subscriptions: new Map(),
		};
		this.connections.set(ws, conn);

		const authTimer = setTimeout(() => {
			if (!conn.authenticated) ws.close(CLOSE_UNAUTHORIZED, "Authentication timeout");
		}, AUTH_TIMEOUT_MS);
		authTimer.unref();

		ws.on("pong", () => {
			conn.alive = true;
		});
		ws.on("message", (raw) => void this.onMessage(ws, conn, raw, authTimer));
		ws.on("close", () => {
			clearTimeout(authTimer);
			this.cleanupConnection(ws, conn);
			this.connections.delete(ws);
		});
		ws.on("error", () => {
			clearTimeout(authTimer);
			this.cleanupConnection(ws, conn);
			this.connections.delete(ws);
		});
	}

	private async onMessage(ws: WebSocket, conn: TunnelConnection, raw: RawData, authTimer: NodeJS.Timeout): Promise<void> {
		let msg: { type?: string; token?: string; channel?: string; id?: string; payload?: unknown };
		try {
			const text = typeof raw === "string" ? raw : raw.toString("utf8");
			msg = JSON.parse(text) as typeof msg;
		} catch {
			this.sendJson(ws, { type: "error", error: { code: "invalid_json", message: "Message must be valid JSON." } });
			return;
		}

		if (!conn.authenticated) {
			if (msg.type !== "auth" || typeof msg.token !== "string" || !msg.token.trim()) {
				ws.close(CLOSE_UNAUTHORIZED, "Authentication required");
				return;
			}
			try {
				conn.identity = await this.authenticate(msg.token.trim());
				conn.authenticated = true;
				clearTimeout(authTimer);
				this.sendJson(ws, { type: "ready", data: { userId: conn.identity.userId, isAdmin: conn.identity.isAdmin } });
			} catch {
				ws.close(CLOSE_UNAUTHORIZED, "Invalid token");
			}
			return;
		}

		const channel = typeof msg.channel === "string" ? msg.channel.trim() : "";
		if (!channel) {
			this.sendJson(ws, { type: "error", error: { code: "invalid_channel", message: "Channel is required." } });
			return;
		}

		if (msg.type === "subscribe") {
			if (conn.subscriptions.has(channel)) {
				if (msg.id) this.sendJson(ws, { type: "ack", id: msg.id, channel });
				return;
			}
			const entry = this.handlers.find((h) => (h.exact ? channel === h.prefix : channel.startsWith(h.prefix)));
			let sub: WsChannelSubscription = { unsubscribe: () => undefined };
			conn.subscriptions.set(channel, sub);
			if (entry && conn.identity) {
				try {
					const runHandler = () =>
						entry.handler(channel, conn.identity!, (data) => {
							if (conn.subscriptions.has(channel)) {
								this.sendJson(ws, { type: "event", channel, data });
							}
						});
					sub = this.rlsDataSource?.isInitialized
						? await runWithRlsTransaction(this.rlsDataSource, { userId: conn.identity.userId, role: conn.identity.isAdmin ? "admin" : "user" }, async () => await runHandler())
						: await runHandler();
					conn.subscriptions.set(channel, sub);
				} catch (err) {
					conn.subscriptions.delete(channel);
					const message = err instanceof Error ? err.message : "Subscription failed";
					this.sendJson(ws, { type: "error", channel, error: { code: "subscription_failed", message } });
					return;
				}
			}
			if (msg.id) this.sendJson(ws, { type: "ack", id: msg.id, channel });
			return;
		}

		if (msg.type === "unsubscribe") {
			const sub = conn.subscriptions.get(channel);
			if (sub) {
				sub.unsubscribe();
				conn.subscriptions.delete(channel);
			}
			return;
		}

		if (msg.type === "send") {
			const sub = conn.subscriptions.get(channel);
			if (sub?.onMessage) {
				if (this.rlsDataSource?.isInitialized && conn.identity) {
					await runWithRlsTransaction(this.rlsDataSource, { userId: conn.identity.userId, role: conn.identity.isAdmin ? "admin" : "user" }, async () => await sub.onMessage!(msg.payload));
				} else {
					await sub.onMessage(msg.payload);
				}
			}
		}
	}

	private cleanupConnection(_ws: WebSocket, conn: TunnelConnection): void {
		for (const sub of conn.subscriptions.values()) {
			try {
				sub.unsubscribe();
			} catch {
				// ignore cleanup failure
			}
		}
		conn.subscriptions.clear();
	}

	private pingClients(): void {
		for (const [ws, conn] of this.connections) {
			if (!conn.alive) {
				ws.terminate();
				continue;
			}
			conn.alive = false;
			if (ws.readyState === WebSocket.OPEN) ws.ping();
		}
	}

	private sendJson(ws: WebSocket, payload: unknown): void {
		if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
		ws.send(JSON.stringify(payload));
	}
}
