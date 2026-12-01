import { Controller, Inject } from "@tsed/di";
import { Forbidden, NotFound } from "@tsed/exceptions";
import { type PlatformContext } from "@tsed/platform-http";
import { UseBefore } from "@tsed/platform-middlewares";
import { BodyParams, Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Post } from "@tsed/schema";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { AdminMediaService } from "../media/adminMediaService.js";
import { BUDDY_CONTEXT_KEY, BuddyAuthMiddleware, requireBuddyActor } from "./buddyAuthMiddleware.js";
import { BuddyIdentityService } from "./buddyIdentityService.js";
import { BuddyManagementService } from "./buddyManagementService.js";
import { BuddyMediaShareService } from "./buddyMediaShareService.js";
import { BuddyMessagingAndCallsService, type IncomingFederatedCallSignal, type IncomingFederatedChatEvent } from "./buddyMessagingAndCallsService.js";
import { BuddyMetadataSyncService, type MetadataMatchQuery } from "./buddyMetadataSyncService.js";
import { BuddyPairingService } from "./buddyPairingService.js";
import { BuddyPartyFederationService } from "./buddyPartyFederationService.js";
import { BuddyPaymentFederationService } from "./buddyPaymentFederationService.js";
import { BuddyPlaybackService, type CreateBuddyPlaybackSessionInput } from "./buddyPlaybackService.js";
import { BuddySyncService } from "./buddySyncService.js";
import { BUDDY_HEADER_NONCE, BUDDY_HEADER_SERVER_ID, BUDDY_HEADER_SIGNATURE, BUDDY_HEADER_TIMESTAMP, type BuddyPairConfirmPayload, type BuddyPairRequestPayload, type BuddyPingResponse } from "./buddyTypes.js";
import { BuddyUserFederationService } from "./buddyUserFederationService.js";

/**
 * Server-to-server Buddy federation endpoints mounted under `/api/federation/v1`.
 * Authenticated via Ed25519 request signatures and distributed anti-replay guards.
 */
@Controller("/federation/v1")
export class BuddyFederationController {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly identityService: BuddyIdentityService,
		private readonly pairingService: BuddyPairingService,
		private readonly managementService: BuddyManagementService,
		private readonly syncService: BuddySyncService,
		private readonly playbackService: BuddyPlaybackService,
		private readonly adminMedia: AdminMediaService,
		private readonly userFederation: BuddyUserFederationService,
		private readonly messagingAndCalls: BuddyMessagingAndCallsService,
		private readonly partyFederation: BuddyPartyFederationService,
		private readonly paymentFederation: BuddyPaymentFederationService,
		private readonly metadataSync: BuddyMetadataSyncService,
		private readonly mediaShare: BuddyMediaShareService,
	) {}

	@Get("/identity")
	getIdentity() {
		return this.identityService.getSignedIdentityDocument();
	}

	@Post("/pair/request")
	async pairRequest(@Context() ctx: PlatformContext, @BodyParams() payload: BuddyPairRequestPayload) {
		const req = ctx.request;
		const rawBody = (req.raw as { rawBody?: Buffer | string } | undefined)?.rawBody ?? JSON.stringify(payload ?? {});
		return this.pairingService.handleIncomingPairRequest(
			{
				serverId: req.get(BUDDY_HEADER_SERVER_ID)?.trim() ?? "",
				timestamp: req.get(BUDDY_HEADER_TIMESTAMP)?.trim() ?? "",
				nonce: req.get(BUDDY_HEADER_NONCE)?.trim() ?? "",
				signature: req.get(BUDDY_HEADER_SIGNATURE)?.trim() ?? "",
			},
			rawBody,
			payload,
		);
	}

	@Post("/pair/confirm")
	async pairConfirm(@Context() ctx: PlatformContext, @BodyParams() payload: BuddyPairConfirmPayload) {
		const req = ctx.request;
		const rawBody = (req.raw as { rawBody?: Buffer | string } | undefined)?.rawBody ?? JSON.stringify(payload ?? {});
		return this.pairingService.handleIncomingPairConfirm(
			{
				serverId: req.get(BUDDY_HEADER_SERVER_ID)?.trim() ?? "",
				timestamp: req.get(BUDDY_HEADER_TIMESTAMP)?.trim() ?? "",
				nonce: req.get(BUDDY_HEADER_NONCE)?.trim() ?? "",
				signature: req.get(BUDDY_HEADER_SIGNATURE)?.trim() ?? "",
			},
			rawBody,
			payload,
		);
	}

	@Post("/ping")
	@UseBefore(BuddyAuthMiddleware)
	async ping(@Context() ctx: PlatformContext): Promise<BuddyPingResponse> {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY);
		if (buddy) {
			await this.dataSource.getRepository(BuddyServer).update({ id: buddy.id }, { lastSeenAt: new Date(), lastError: null, consecutiveFailures: 0, nextRetryAt: null });
		}
		const identity = await this.identityService.getLocalIdentity();
		return {
			ok: true,
			serverId: identity.serverId,
			name: identity.name,
			version: identity.version,
			capabilities: identity.capabilities,
			timestamp: new Date().toISOString(),
		};
	}

	@Post("/disconnect")
	@UseBefore(BuddyAuthMiddleware)
	async disconnect(@Context() ctx: PlatformContext, @BodyParams() body?: { reason?: string }): Promise<{ ok: true }> {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY);
		if (buddy) {
			await this.managementService.handleRemoteDisconnect(buddy.remoteServerId, body?.reason);
		}
		return { ok: true };
	}

	@Get("/libraries")
	@UseBefore(BuddyAuthMiddleware)
	async listSharedLibraries(@Context() ctx: PlatformContext) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY);
		const libraries = buddy ? await this.syncService.listSharedLibrariesForBuddy(buddy.id) : [];
		return { libraries };
	}

	@Get("/libraries/:libraryId/sync")
	@UseBefore(BuddyAuthMiddleware)
	async syncLibraryDelta(
		@Context() ctx: PlatformContext,
		@PathParams("libraryId") libraryId: string,
		@QueryParams("afterUpdatedAt") afterUpdatedAt?: string,
		@QueryParams("afterId") afterId?: string,
		@QueryParams("lastTombstoneAt") lastTombstoneAt?: string,
		@QueryParams("limit") limit?: number,
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.syncService.listKeysetDeltaForBuddy(buddy.id, libraryId, { afterUpdatedAt, afterId, lastTombstoneAt, limit });
	}

	@Get("/libraries/:libraryId/head")
	@UseBefore(BuddyAuthMiddleware)
	async getLibraryHead(@Context() ctx: PlatformContext, @PathParams("libraryId") libraryId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.syncService.getLibraryHeadForBuddy(buddy.id, libraryId);
	}

	@Post("/events/catalogue-changed")
	@UseBefore(BuddyAuthMiddleware)
	async onCatalogueChanged(@Context() ctx: PlatformContext) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		void this.syncService.syncBuddyCatalogue(buddy.id);
		return { ok: true };
	}

	@Get("/libraries/:libraryId/items")
	@UseBefore(BuddyAuthMiddleware)
	async listSharedLibraryItems(
		@Context() ctx: PlatformContext,
		@PathParams("libraryId") libraryId: string,
		@QueryParams("updatedSince") updatedSince?: string,
		@QueryParams("cursor") cursor?: string,
		@QueryParams("limit") limit?: number,
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.syncService.listSharedLibraryItemsForBuddy(buddy.id, libraryId, { updatedSince, cursor, limit });
	}

	@Post("/playback/sessions")
	@UseBefore(BuddyAuthMiddleware)
	async createPlaybackSession(@Context() ctx: PlatformContext, @BodyParams() body: CreateBuddyPlaybackSessionInput) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.playbackService.createSessionForBuddy(buddy, body);
	}

	@Post("/playback/sessions/:sessionId/heartbeat")
	@UseBefore(BuddyAuthMiddleware)
	async heartbeatPlaybackSession(@Context() ctx: PlatformContext, @PathParams("sessionId") sessionId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.playbackService.heartbeatSession(buddy, sessionId);
	}

	@Delete("/playback/sessions/:sessionId")
	@UseBefore(BuddyAuthMiddleware)
	async terminatePlaybackSession(@Context() ctx: PlatformContext, @PathParams("sessionId") sessionId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.playbackService.terminateSessionByBuddy(buddy, sessionId);
	}

	@Get("/items/:itemId/images/:index")
	@UseBefore(BuddyAuthMiddleware)
	async getSharedItemImage(
		@Context() ctx: PlatformContext,
		@PathParams("itemId") itemId: string,
		@PathParams("index", Number) index: number,
		@QueryParams("w", Number) width?: number,
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowCatalogueVisibility) {
			throw new Forbidden("Buddy server does not have catalogue visibility.");
		}
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId });
		if (!item || !perm.sharedLibraryIds.includes(item.libraryId)) {
			throw new NotFound("Image not found.");
		}
		const image = await this.adminMedia.image(itemId, index, width);
		ctx.response.contentType(image.mime);
		return image.data;
	}

	// --- User Federation & Social S2S ---

	@Get("/users/search")
	@UseBefore(BuddyAuthMiddleware)
	searchUsers(@Context() ctx: PlatformContext, @QueryParams("q") query: string = "") {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.userFederation.searchLocalUsersForBuddy(buddy, actor, query);
	}

	@Get("/users/:userId/profile")
	@UseBefore(BuddyAuthMiddleware)
	getUserProfile(@Context() ctx: PlatformContext, @PathParams("userId") userId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.userFederation.getLocalProfileForBuddy(buddy, actor, userId);
	}

	@Get("/users/:userId/avatar")
	@UseBefore(BuddyAuthMiddleware)
	async getUserAvatar(@Context() ctx: PlatformContext, @PathParams("userId") userId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		const avatar = await this.userFederation.getLocalAvatarForBuddy(buddy, actor, userId);
		ctx.response.contentType(avatar.mimeType);
		return avatar.buffer;
	}

	@Post("/friends/request")
	@UseBefore(BuddyAuthMiddleware)
	incomingFriendRequest(@Context() ctx: PlatformContext, @BodyParams() body: { targetUserId: string }) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.userFederation.handleIncomingFriendRequest(buddy, actor, body.targetUserId);
	}

	@Post("/friends/accept")
	@UseBefore(BuddyAuthMiddleware)
	incomingFriendAccept(@Context() ctx: PlatformContext, @BodyParams() body: { targetUserId: string }) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.userFederation.handleIncomingFriendAccept(buddy, actor, body.targetUserId);
	}

	@Post("/friends/remove")
	@UseBefore(BuddyAuthMiddleware)
	incomingFriendRemove(@Context() ctx: PlatformContext, @BodyParams() body: { targetUserId: string }) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.userFederation.handleIncomingFriendRemove(buddy, actor, body.targetUserId);
	}

	// --- Federated Messaging & Calls S2S ---

	@Post("/chat/events")
	@UseBefore(BuddyAuthMiddleware)
	incomingChatEvent(@Context() ctx: PlatformContext, @BodyParams() body: IncomingFederatedChatEvent) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.messagingAndCalls.handleIncomingChatEvent(buddy, actor, body);
	}

	@Post("/calls/signal")
	@UseBefore(BuddyAuthMiddleware)
	incomingCallSignal(@Context() ctx: PlatformContext, @BodyParams() body: IncomingFederatedCallSignal) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.messagingAndCalls.handleIncomingCallSignal(buddy, actor, body);
	}

	@Get("/calls/ice")
	@UseBefore(BuddyAuthMiddleware)
	getFederatedIce(@Context() ctx: PlatformContext) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.messagingAndCalls.getFederatedIceConfig(buddy, actor);
	}

	// --- Federated Watch Parties S2S ---

	@Post("/parties/:partyId/join")
	@UseBefore(BuddyAuthMiddleware)
	joinFederatedParty(@Context() ctx: PlatformContext, @PathParams("partyId") partyId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.partyFederation.handleJoinParty(buddy, actor, partyId);
	}

	@Post("/parties/:partyId/leave")
	@UseBefore(BuddyAuthMiddleware)
	leaveFederatedParty(@Context() ctx: PlatformContext, @PathParams("partyId") partyId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.partyFederation.handleLeaveParty(buddy, actor, partyId);
	}

	@Get("/parties/:partyId/state")
	@UseBefore(BuddyAuthMiddleware)
	getFederatedPartyState(@Context() ctx: PlatformContext, @PathParams("partyId") partyId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.partyFederation.handleGetPartyState(buddy, actor, partyId);
	}

	@Post("/parties/:partyId/chat")
	@UseBefore(BuddyAuthMiddleware)
	postFederatedPartyChat(@Context() ctx: PlatformContext, @PathParams("partyId") partyId: string, @BodyParams() body: { text: string }) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.partyFederation.handlePartyChat(buddy, actor, partyId, body?.text ?? "");
	}

	@Post("/parties/:partyId/signal")
	@UseBefore(BuddyAuthMiddleware)
	postFederatedPartySignal(
		@Context() ctx: PlatformContext,
		@PathParams("partyId") partyId: string,
		@BodyParams() body: { callId: string; to?: string; payload: string },
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.partyFederation.handlePartySignal(buddy, actor, partyId, body.callId, body.payload, body.to);
	}

	@Post("/parties/:partyId/playback")
	@UseBefore(BuddyAuthMiddleware)
	createFederatedPartyPlayback(@Context() ctx: PlatformContext, @PathParams("partyId") partyId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.partyFederation.handlePartyPlaybackSession(buddy, actor, partyId);
	}

	// --- Federated Content Payments S2S ---

	@Get("/payments/offers/:itemId")
	@UseBefore(BuddyAuthMiddleware)
	getFederatedPaymentOffers(@Context() ctx: PlatformContext, @PathParams("itemId") itemId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.paymentFederation.getHostOffersForBuddy(buddy, itemId);
	}

	@Post("/payments/checkout-sessions")
	@UseBefore(BuddyAuthMiddleware)
	createFederatedCheckoutSession(
		@Context() ctx: PlatformContext,
		@BodyParams() body: { itemId: string; productId: string; currency?: string; returnUrl: string },
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const actor = requireBuddyActor(ctx);
		return this.paymentFederation.createHostCheckoutSession(buddy, actor, body);
	}

	@Get("/payments/checkout-sessions/:sessionId")
	@UseBefore(BuddyAuthMiddleware)
	getFederatedCheckoutSessionStatus(@Context() ctx: PlatformContext, @PathParams("sessionId") sessionId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.paymentFederation.getHostCheckoutSessionStatus(buddy, sessionId);
	}

	// --- Federated Metadata Synchronisation S2S ---

	@Post("/metadata/match")
	@UseBefore(BuddyAuthMiddleware)
	matchMetadata(@Context() ctx: PlatformContext, @BodyParams() body: { queries: MetadataMatchQuery[] }) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.metadataSync.matchItemsForBuddy(buddy, body?.queries ?? []);
	}

	@Get("/metadata/items/:itemId")
	@UseBefore(BuddyAuthMiddleware)
	getMetadataBundle(@Context() ctx: PlatformContext, @PathParams("itemId") itemId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.metadataSync.getMetadataBundleForBuddy(buddy, itemId);
	}

	@Get("/metadata/items/:itemId/theme")
	@UseBefore(BuddyAuthMiddleware)
	async getMetadataTheme(@Context() ctx: PlatformContext, @PathParams("itemId") itemId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const asset = await this.metadataSync.getSupplementalAssetForBuddy(buddy, itemId, "theme");
		ctx.response.contentType(asset.contentType);
		return asset.data;
	}

	@Get("/metadata/items/:itemId/trickplay/:assetPath")
	@UseBefore(BuddyAuthMiddleware)
	async getMetadataTrickplay(
		@Context() ctx: PlatformContext,
		@PathParams("itemId") itemId: string,
		@PathParams("assetPath") assetPath: string,
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const asset = await this.metadataSync.getSupplementalAssetForBuddy(buddy, itemId, "trickplay", assetPath);
		ctx.response.contentType(asset.contentType);
		return asset.data;
	}

	// --- Admin-Initiated Media Sharing & Transfer S2S ---

	@Get("/shares/discover")
	@UseBefore(BuddyAuthMiddleware)
	discoverShareableMedia(
		@Context() ctx: PlatformContext,
		@QueryParams("q") query: string = "",
		@QueryParams("type") type?: string,
		@QueryParams("limit") limit?: number,
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.mediaShare.listDiscoverableMediaForBuddy(buddy, query, type, limit);
	}

	@Get("/shares/items/:itemId/poster")
	@UseBefore(BuddyAuthMiddleware)
	async getShareItemPoster(@Context() ctx: PlatformContext, @PathParams("itemId") itemId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const image = await this.mediaShare.getLocalSharePoster(buddy, itemId);
		ctx.response.contentType(image.mime);
		ctx.response.setHeader("cache-control", "public, max-age=300");
		return image.data;
	}

	@Post("/shares/requests")
	@UseBefore(BuddyAuthMiddleware)
	requestShare(@Context() ctx: PlatformContext, @BodyParams() body: { itemId: string; adminUserId?: string }) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.mediaShare.handleIncomingShareRequest(buddy, body?.adminUserId, body.itemId);
	}

	@Get("/shares/transfers/:transferId/status")
	@UseBefore(BuddyAuthMiddleware)
	getShareTransferStatus(@Context() ctx: PlatformContext, @PathParams("transferId") transferId: string) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		return this.mediaShare.getOutboundTransferStatus(buddy, transferId);
	}

	@Get("/shares/transfers/:transferId/file")
	@UseBefore(BuddyAuthMiddleware)
	async downloadShareTransferFile(
		@Context() ctx: PlatformContext,
		@PathParams("transferId") transferId: string,
		@HeaderParams("range") range?: string,
	) {
		const buddy = ctx.get<BuddyServer>(BUDDY_CONTEXT_KEY)!;
		const result = await this.mediaShare.openOutboundTransferStream(buddy, transferId, range);
		ctx.response.status(range ? 206 : 200);
		ctx.response.contentType("application/octet-stream");
		ctx.response.setHeader("content-length", String(result.end - result.start + 1));
		ctx.response.setHeader("accept-ranges", "bytes");
		if (range) {
			ctx.response.setHeader("content-range", `bytes ${result.start}-${result.end}/${result.total}`);
		}
		return result.stream;
	}
}
