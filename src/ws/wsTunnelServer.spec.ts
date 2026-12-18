import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { WS_TUNNEL_PATH, WsTunnelServer } from "./wsTunnelServer.js";

describe("WsTunnelServer", () => {
	let server: Server | undefined;
	let tunnel: WsTunnelServer | undefined;

	afterEach(async () => {
		tunnel?.close();
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
		tunnel = undefined;
	});

	it("authenticates once and multiplexes channel subscriptions and events", async () => {
		server = createServer();
		tunnel = new WsTunnelServer();
		tunnel.setAuthenticator(async (token) => {
			if (token !== "valid-jwt") throw new Error("bad token");
			return { userId: "user-1", isAdmin: true };
		});
		tunnel.registerChannel("notifications", (_channel, identity, send) => {
			send({ unread: 2, userId: identity.userId });
			return { unsubscribe: () => undefined };
		});
		tunnel.attach(server);
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;

		const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_TUNNEL_PATH}`);
		const messages: Array<Record<string, unknown>> = [];
		await new Promise<void>((resolve) => {
			ws.on("open", () => {
				ws.send(JSON.stringify({ type: "auth", token: "valid-jwt" }));
			});
			ws.on("message", (raw) => {
				const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
				messages.push(msg);
				if (msg.type === "ready") {
					ws.send(JSON.stringify({ type: "subscribe", channel: "notifications", id: "s1" }));
				}
				if (msg.type === "ack" && msg.id === "s1") {
					tunnel!.publishToUser("user-1", "notifications", { unread: 3 });
				}
				if (msg.type === "event" && (msg.data as { unread?: number })?.unread === 3) {
					ws.close();
					resolve();
				}
			});
		});

		expect(messages.some((m) => m.type === "ready")).toBe(true);
		expect(messages.some((m) => m.type === "event" && (m.data as { unread?: number }).unread === 2)).toBe(true);
		expect(messages.some((m) => m.type === "event" && (m.data as { unread?: number }).unread === 3)).toBe(true);
	});
});
