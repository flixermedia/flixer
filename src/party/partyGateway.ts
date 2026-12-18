import { Injectable, logger } from "@tsed/di";
import { Inject } from "@tsed/di";
import { PlatformApplication } from "@tsed/platform-http";
import type { Server } from "node:http";
import { MediaAccessService } from "../api/access/mediaAccessService.js";
import { AuthService } from "../api/auth/authService.js";
import { CallService } from "../chat/callService.js";
import { PartiesService } from "./partiesService.js";
import { PARTY_PATH, PartySocketServer, personFrom } from "./partySocketServer.js";
import { WsTunnelServer } from "../ws/wsTunnelServer.js";

/** Owns the party WebSocket. */
@Injectable()
export class PartyGateway {

	private socketServer?: PartySocketServer;

	constructor(
		private readonly authService: AuthService,
		private readonly access: MediaAccessService,
		private readonly parties: PartiesService,
		private readonly calls: CallService,
		@Inject(PlatformApplication) private readonly platformApp: PlatformApplication<{ server?: Server }>,
		@Inject(WsTunnelServer) private readonly wsTunnel?: WsTunnelServer,
	) {}

	$onReady(): void {
		this.wsTunnel?.registerChannel("party:*", async (channel, identity, send) => {
			const partyId = channel.slice("party:".length);
			if (!partyId) throw new Error("Party ID is required");
			const person = { id: identity.userId, username: identity.userId, displayName: identity.userId, avatarUrl: null };
			const { snapshot, serverTime, leave, renew } = await this.parties.join(partyId, person, (event) => send(event));
			const renewTimer = setInterval(() => void renew().catch(() => undefined), 15_000);
			renewTimer.unref();
			send({ type: "state", party: snapshot, serverTime });
			send({ type: "chat-history", messages: await this.parties.chatHistory(partyId) });
			return {
				unsubscribe: () => {
					clearInterval(renewTimer);
					void leave().catch(() => undefined);
				},
				onMessage: async (payload) => {
					const msg = payload as Record<string, unknown> | undefined;
					if (!msg || typeof msg !== "object") return;
					if (msg.type === "chat" && typeof msg.text === "string") {
						await this.parties.chat(partyId, person, msg.text);
					} else if (msg.type === "end") {
						await this.parties.endBy(partyId, person.id);
					} else if (msg.type === "command" && typeof msg.action === "string") {
						const itemId = typeof msg.itemId === "string" ? msg.itemId : undefined;
						if (itemId) {
							const policy = await this.access.forUser(identity.userId);
							if (!(await this.access.isVisible(policy, itemId))) {
								send({ type: "error", status: 403, message: "This media is restricted for your account." });
								return;
							}
						}
						await this.parties.control(partyId, person.id, {
							action: msg.action as never,
							commandId: typeof msg.commandId === "string" ? msg.commandId : "",
							...(itemId ? { itemId } : {}),
							...(typeof msg.position === "number" ? { position: msg.position } : {}),
						});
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
