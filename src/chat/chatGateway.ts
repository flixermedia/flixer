import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { Server } from "node:http";
import { AuthService } from "../api/auth/authService.js";
import { CallService } from "./callService.js";
import { ChatService } from "./chatService.js";
import { CHAT_PATH, ChatSocketServer } from "./chatSocketServer.js";
import { WsTunnelServer } from "../ws/wsTunnelServer.js";

/** Owns the realtime chat WebSocket. */
@Injectable()
export class ChatGateway {

	private socketServer?: ChatSocketServer;

	constructor(
		private readonly authService: AuthService,
		private readonly chat: ChatService,
		private readonly calls: CallService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("chat", (_channel, identity, send) => {
			const unsubChat = this.chat.onEvent((userIds, event) => {
				if (userIds.includes(identity.userId)) send(event);
			});
			const unsubCalls = typeof this.calls?.onSignal === "function"
				? this.calls.onSignal((userIds, signal) => {
					if (userIds.includes(identity.userId)) send(signal);
				})
				: undefined;
			return {
				unsubscribe: () => {
					unsubChat();
					unsubCalls?.();
				},
			};
		});
	}

	$onDestroy(): void {
		this.socketServer?.close();
		this.socketServer = undefined;
	}
}
