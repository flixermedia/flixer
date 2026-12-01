import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound, TooManyRequests } from "@tsed/exceptions";
import { randomUUID } from "node:crypto";
import { DataSource, IsNull, MoreThan } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyPlaybackSession } from "../../entities/buddyPlaybackSession.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { PlaybackService, type PlaybackInfo } from "../playback/playbackService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import { BuddyIdentityService } from "./buddyIdentityService.js";
import { BuddyPaymentFederationService } from "./buddyPaymentFederationService.js";

const SESSION_DURATION_MS = 4 * 60 * 60 * 1000;

export interface CreateBuddyPlaybackSessionInput {
	itemId: string;
	remoteUserRef: string;
}

export interface BuddyRemotePlaybackResponse {
	sessionId: string;
	expiresAt: string;
	playbackInfo: PlaybackInfo;
	title: string;
	itemType: string;
}

@Injectable()
export class BuddyPlaybackService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly playbackService: PlaybackService,
		private readonly identityService: BuddyIdentityService,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly paymentFederation?: BuddyPaymentFederationService,
	) {}

	/** Hosting side: authorises and creates a scoped, time-limited remote playback session. */
	async createSessionForBuddy(buddy: BuddyServer, input: CreateBuddyPlaybackSessionInput): Promise<BuddyRemotePlaybackResponse> {
		if (!input.itemId || !input.remoteUserRef) {
			throw new BadRequest("Missing itemId or remoteUserRef.");
		}

		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowRemotePlayback) {
			throw new Forbidden("Remote playback is not permitted for this Buddy server.");
		}

		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: input.itemId });
		if (!item || item.isPlaceholder) {
			throw new NotFound("Media item not found.");
		}
		if (!perm.sharedLibraryIds.includes(item.libraryId)) {
			throw new Forbidden("Media item belongs to a library not shared with this Buddy server.");
		}
		if (this.paymentFederation) {
			await this.paymentFederation.assertHostPlaybackAllowed(buddy, input.remoteUserRef, item.id);
		}

		const sessionRepo = this.dataSource.getRepository(BuddyPlaybackSession);
		const now = new Date();
		if (perm.maxConcurrentStreams !== null && perm.maxConcurrentStreams > 0) {
			const activeCount = await sessionRepo.count({
				where: {
					buddyServerId: buddy.id,
					revokedAt: IsNull(),
					expiresAt: MoreThan(now),
				},
			});
			if (activeCount >= perm.maxConcurrentStreams) {
				throw new TooManyRequests("Concurrent remote playback limit reached for this Buddy server.");
			}
		}

		const playbackInfo = this.playbackService.issueForBuddy(buddy.id, item, perm.allowTranscoding);
		if (playbackInfo.mediaSource.streamUrl.startsWith("/")) {
			const localId = await this.identityService.getLocalIdentity();
			if (localId.advertisedEndpoint) {
				playbackInfo.mediaSource.streamUrl = `${localId.advertisedEndpoint}${playbackInfo.mediaSource.streamUrl}`;
			}
		}

		const expiresAt = new Date(now.getTime() + SESSION_DURATION_MS);
		const session = sessionRepo.create({
			id: randomUUID(),
			buddyServerId: buddy.id,
			remoteUserRef: input.remoteUserRef.slice(0, 128),
			mediaItemId: item.id,
			expiresAt,
			revokedAt: null,
			lastHeartbeatAt: now,
		});
		await sessionRepo.save(session);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			eventType: "playback.started",
			details: { sessionId: session.id, mediaItemId: item.id, remoteUserRef: session.remoteUserRef },
		});

		return {
			sessionId: session.id,
			expiresAt: expiresAt.toISOString(),
			playbackInfo,
			title: item.title,
			itemType: item.type,
		};
	}

	async heartbeatSession(buddy: BuddyServer, sessionId: string): Promise<{ ok: true; expiresAt: string }> {
		const repo = this.dataSource.getRepository(BuddyPlaybackSession);
		const session = await repo.findOneBy({ id: sessionId, buddyServerId: buddy.id });
		if (!session) {
			throw new NotFound("Playback session not found.");
		}
		if (session.revokedAt) {
			throw new Forbidden("Playback session has been revoked.");
		}
		const now = new Date();
		if (session.expiresAt <= now) {
			throw new Forbidden("Playback session has expired.");
		}
		session.lastHeartbeatAt = now;
		session.expiresAt = new Date(now.getTime() + SESSION_DURATION_MS);
		await repo.save(session);
		return { ok: true, expiresAt: session.expiresAt.toISOString() };
	}

	async terminateSessionByBuddy(buddy: BuddyServer, sessionId: string): Promise<{ ok: true }> {
		const repo = this.dataSource.getRepository(BuddyPlaybackSession);
		const session = await repo.findOneBy({ id: sessionId, buddyServerId: buddy.id });
		if (session && !session.revokedAt) {
			session.revokedAt = new Date();
			await repo.save(session);
			await this.auditService.record({
				buddyServerId: buddy.id,
				remoteServerId: buddy.remoteServerId,
				eventType: "playback.ended",
				details: { sessionId: session.id },
			});
		}
		return { ok: true };
	}

	async listActiveSessions(buddyServerId?: string) {
		const qb = this.dataSource
			.getRepository(BuddyPlaybackSession)
			.createQueryBuilder("s")
			.where("s.revokedAt IS NULL")
			.andWhere("s.expiresAt > :now", { now: new Date() });
		if (buddyServerId) {
			qb.andWhere("s.buddyServerId = :buddyServerId", { buddyServerId });
		}
		const rows = await qb.orderBy("s.createdAt", "DESC").getMany();
		return rows.map((s) => ({
			id: s.id,
			buddyServerId: s.buddyServerId,
			remoteUserRef: s.remoteUserRef,
			mediaItemId: s.mediaItemId,
			expiresAt: s.expiresAt.toISOString(),
			lastHeartbeatAt: s.lastHeartbeatAt.toISOString(),
			createdAt: s.createdAt.toISOString(),
		}));
	}

	async revokeSessionByAdmin(actorUserId: string, sessionId: string): Promise<void> {
		const repo = this.dataSource.getRepository(BuddyPlaybackSession);
		const session = await repo.findOneBy({ id: sessionId });
		if (!session) {
			throw new NotFound("Playback session not found.");
		}
		if (!session.revokedAt) {
			session.revokedAt = new Date();
			await repo.save(session);
			await this.auditService.record({
				buddyServerId: session.buddyServerId,
				actorUserId,
				eventType: "playback.revoked",
				details: { sessionId: session.id, mediaItemId: session.mediaItemId },
			});
		}
	}

	/** Requesting side: requests an authorised playback session from a connected Buddy server. */
	async requestRemotePlayback(localUserId: string, buddyServerId: string, remoteItemId: string): Promise<BuddyRemotePlaybackResponse> {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		if (buddy.status !== "connected") {
			throw new Forbidden(`Buddy server is ${buddy.status}.`);
		}

		const res = await this.httpClient.postJson<BuddyRemotePlaybackResponse>(
			buddy.advertisedEndpoint,
			"/api/federation/v1/playback/sessions",
			{ itemId: remoteItemId, remoteUserRef: localUserId },
			{ signed: true },
		);
		if (res.status < 200 || res.status >= 300 || !res.data?.playbackInfo) {
			throw new BadRequest(`Remote Buddy server declined playback request (status ${res.status}).`);
		}
		return res.data;
	}
}
