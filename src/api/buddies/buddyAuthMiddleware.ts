import { Inject } from "@tsed/di";
import { Forbidden, Unauthorized } from "@tsed/exceptions";
import { type PlatformContext } from "@tsed/platform-http";
import { Middleware } from "@tsed/platform-middlewares";
import { Context } from "@tsed/platform-params";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { buildCanonicalRequestString, isTimestampWithinSkew, verifyActorAssertion, verifyEd25519 } from "./buddyCrypto.js";
import { BuddyReplayService } from "./buddyReplayService.js";
import {
	BUDDY_ACTOR_CONTEXT_KEY,
	BUDDY_HEADER_ACTOR,
	BUDDY_HEADER_NONCE,
	BUDDY_HEADER_SERVER_ID,
	BUDDY_HEADER_SIGNATURE,
	BUDDY_HEADER_TIMESTAMP,
	type BuddyActorClaims,
} from "./buddyTypes.js";

export const BUDDY_CONTEXT_KEY = "buddyServer";

/** Returns the verified remote actor claims for user-scoped federation endpoints. */
export function requireBuddyActor(ctx: PlatformContext): BuddyActorClaims {
	const actor = ctx.get<BuddyActorClaims>(BUDDY_ACTOR_CONTEXT_KEY);
	if (!actor) {
		throw new Unauthorized("Missing Buddy actor assertion.");
	}
	return actor;
}

/**
 * Authenticates incoming server-to-server Buddy federation requests.
 * Reads `BuddyServer` directly from PostgreSQL on every request so revocations
 * and disconnects take effect immediately across all horizontally scaled API replicas.
 */
@Middleware({ priority: -100 })
export class BuddyAuthMiddleware {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly replayService: BuddyReplayService,
		private readonly auditService: BuddyAuditService,
	) {}

	async use(@Context() ctx: PlatformContext): Promise<void> {
		const req = ctx.request;
		const serverId = req.get(BUDDY_HEADER_SERVER_ID)?.trim() ?? "";
		const timestamp = req.get(BUDDY_HEADER_TIMESTAMP)?.trim() ?? "";
		const nonce = req.get(BUDDY_HEADER_NONCE)?.trim() ?? "";
		const signature = req.get(BUDDY_HEADER_SIGNATURE)?.trim() ?? "";

		if (!serverId || !timestamp || !nonce || !signature) {
			await this.auditService.record({
				remoteServerId: serverId || null,
				eventType: "auth.failed",
				details: { reason: "missing_federation_headers", path: req.url },
			});
			throw new Unauthorized("Missing Buddy federation authentication headers.");
		}

		await this.replayService.consumeRateLimit(`buddy:${serverId}`);

		if (!isTimestampWithinSkew(timestamp)) {
			await this.auditService.record({
				remoteServerId: serverId,
				eventType: "auth.failed",
				details: { reason: "timestamp_out_of_skew", path: req.url },
			});
			throw new Unauthorized("Buddy request timestamp is outside the allowed clock skew window.");
		}

		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ remoteServerId: serverId });
		if (!buddy) {
			await this.auditService.record({
				remoteServerId: serverId,
				eventType: "auth.failed",
				details: { reason: "unknown_buddy_server", path: req.url },
			});
			throw new Unauthorized("Unknown Buddy server.");
		}

		if (buddy.status !== "connected") {
			await this.auditService.record({
				buddyServerId: buddy.id,
				remoteServerId: serverId,
				eventType: "auth.failed",
				details: { reason: `buddy_status_${buddy.status}`, path: req.url },
			});
			throw new Forbidden(`Buddy server relationship is ${buddy.status}.`);
		}

		const freshNonce = await this.replayService.consumeNonce(serverId, nonce);
		if (!freshNonce) {
			await this.auditService.record({
				buddyServerId: buddy.id,
				remoteServerId: serverId,
				eventType: "auth.failed",
				details: { reason: "replayed_nonce", path: req.url },
			});
			throw new Unauthorized("Buddy request nonce has already been used.");
		}

		const rawBody = (req.raw as { rawBody?: Buffer | string } | undefined)?.rawBody ?? (req.body !== undefined && req.method !== "GET" ? JSON.stringify(req.body) : "");
		const canonical = buildCanonicalRequestString(req.method, req.url, timestamp, nonce, rawBody);

		if (!verifyEd25519(buddy.publicKey, canonical, signature)) {
			await this.auditService.record({
				buddyServerId: buddy.id,
				remoteServerId: serverId,
				eventType: "auth.failed",
				details: { reason: "invalid_signature", path: req.url },
			});
			throw new Unauthorized("Invalid Buddy request signature.");
		}

		const actorHeader = req.get(BUDDY_HEADER_ACTOR)?.trim();
		if (actorHeader) {
			const actor = verifyActorAssertion(actorHeader, buddy.remoteServerId, buddy.publicKey);
			if (!actor) {
				await this.auditService.record({
					buddyServerId: buddy.id,
					remoteServerId: serverId,
					eventType: "auth.failed",
					details: { reason: "invalid_actor_assertion", path: req.url },
				});
				throw new Unauthorized("Invalid or expired Buddy actor assertion.");
			}
			ctx.set(BUDDY_ACTOR_CONTEXT_KEY, actor);
		}

		ctx.set(BUDDY_CONTEXT_KEY, buddy);
	}
}
