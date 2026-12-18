import { Inject, Injectable, logger } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { Server } from "node:http";
import { AuthService } from "../auth/authService.js";
import { NOTIFICATION_PATH, NotificationSocketServer } from "./notificationSocketServer.js";
import { NotificationService } from "./notificationService.js";
import { WsTunnelServer } from "../../ws/wsTunnelServer.js";

@Injectable()
export class NotificationGateway {

	private socketServer?: NotificationSocketServer;

	constructor(
		private readonly authService: AuthService,
		private readonly notifications: NotificationService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("notifications", (_channel, identity, send) => {
			const unsub = this.notifications.onEvent((userIds, event) => {
				if (userIds.includes(identity.userId)) send(event);
			});
			return { unsubscribe: unsub };
		});
	}

	$onDestroy(): void {
		this.socketServer?.close();
		this.socketServer = undefined;
	}
}
