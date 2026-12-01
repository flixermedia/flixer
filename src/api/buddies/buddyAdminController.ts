import { Controller } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { BodyParams, Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Post, Put, Returns, Security } from "@tsed/schema";
import type { BuddyAuditEventType } from "../../entities/buddyAuditLog.entity.js";
import { AuthService } from "../auth/authService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyIdentityService } from "./buddyIdentityService.js";
import { BuddyManagementService } from "./buddyManagementService.js";
import { BuddyMediaShareService } from "./buddyMediaShareService.js";
import { BuddyMetadataSyncService, type MetadataSyncRequest } from "./buddyMetadataSyncService.js";
import { BuddyPairingService } from "./buddyPairingService.js";
import { BuddyPlaybackService } from "./buddyPlaybackService.js";
import { BuddySyncService } from "./buddySyncService.js";
import { AcceptBuddyInvitationRequest, CreateBuddyInvitationRequest, UpdateBuddyEndpointRequest, UpdateBuddyNetworkPolicyRequest, UpdateBuddyPermissionsRequest } from "./buddyRequests.js";

/** Administrative endpoints for managing Buddy Server identity, pairing, permissions, and audit logs. */
@Controller("/admin/buddies")
@Security("BearerAuth")
export class BuddyAdminController {

	constructor(
		private readonly authService: AuthService,
		private readonly identityService: BuddyIdentityService,
		private readonly pairingService: BuddyPairingService,
		private readonly managementService: BuddyManagementService,
		private readonly auditService: BuddyAuditService,
		private readonly syncService: BuddySyncService,
		private readonly playbackService: BuddyPlaybackService,
		private readonly metadataSync: BuddyMetadataSyncService,
		private readonly mediaShare: BuddyMediaShareService,
	) {}

	private async requireAdminUser(authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.authService.getAuthenticatedUser(authorization);
	}

	@Get("/identity")
	async getIdentity(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		const id = await this.identityService.getLocalIdentity();
		return {
			serverId: id.serverId,
			name: id.name,
			publicKey: id.publicKey,
			keyFingerprint: id.keyFingerprint,
			advertisedEndpoint: id.advertisedEndpoint,
			version: id.version,
			capabilities: id.capabilities,
		};
	}

	@Put("/identity/endpoint")
	async updateEndpoint(@BodyParams() body: UpdateBuddyEndpointRequest, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		const id = await this.identityService.updateAdvertisedEndpoint(body.advertisedEndpoint ?? null);
		return {
			serverId: id.serverId,
			name: id.name,
			publicKey: id.publicKey,
			keyFingerprint: id.keyFingerprint,
			advertisedEndpoint: id.advertisedEndpoint,
			version: id.version,
			capabilities: id.capabilities,
		};
	}

	@Get("/settings")
	async getNetworkPolicy(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.identityService.getNetworkPolicy();
	}

	@Put("/settings")
	async updateNetworkPolicy(@BodyParams() body: UpdateBuddyNetworkPolicyRequest, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.identityService.updateNetworkPolicy(body ?? {});
	}

	@Get("/invitations")
	async listInvitations(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.pairingService.listInvitations();
	}

	@Post("/invitations")
	async createInvitation(@BodyParams() body: CreateBuddyInvitationRequest, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		return this.pairingService.createInvitation(admin.id, body);
	}

	@Delete("/invitations/:id")
	async revokeInvitation(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy invitation not found.");
		}
		return this.pairingService.revokeInvitation(admin.id, id.toLowerCase());
	}

	@Post("/invitations/accept")
	async acceptInvitation(@BodyParams() body: AcceptBuddyInvitationRequest, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		return this.pairingService.acceptInvitation(admin.id, body);
	}

	@Get("/audit")
	async listAuditLogs(
		@QueryParams("buddyServerId") buddyServerId?: string,
		@QueryParams("eventType") eventType?: BuddyAuditEventType,
		@QueryParams("limit") limit?: number,
		@QueryParams("offset") offset?: number,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.auditService.list({ buddyServerId, eventType, limit, offset });
	}

	@Get("/")
	async listBuddies(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.managementService.listBuddies();
	}

	@Get("/:id")
	async getBuddy(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.managementService.getBuddy(id.toLowerCase());
	}

	@Post("/:id/accept")
	async acceptPending(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		await this.pairingService.acceptPendingBuddy(admin.id, id.toLowerCase());
		return this.managementService.getBuddy(id.toLowerCase());
	}

	@Post("/:id/reject")
	@Returns(204)
	async rejectPending(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		await this.pairingService.rejectPendingBuddy(admin.id, id.toLowerCase());
	}

	@Post("/:id/ping")
	async pingBuddy(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.managementService.pingBuddy(id.toLowerCase());
	}

	@Post("/:id/refresh")
	async refreshBuddy(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.managementService.refreshBuddyInfo(id.toLowerCase());
	}

	@Put("/:id/permissions")
	async updatePermissions(@PathParams("id") id: string, @BodyParams() body: UpdateBuddyPermissionsRequest, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.managementService.updatePermissions(admin.id, id.toLowerCase(), body);
	}

	@Post("/:id/disconnect")
	async disconnectBuddy(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.managementService.disconnectBuddy(admin.id, id.toLowerCase());
	}

	@Post("/:id/revoke")
	async revokeBuddy(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.managementService.revokeBuddy(admin.id, id.toLowerCase());
	}

	@Delete("/:id")
	@Returns(204)
	async removeBuddy(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		await this.managementService.removeBuddy(admin.id, id.toLowerCase());
	}

	@Post("/:id/sync")
	async syncBuddy(@PathParams("id") id: string, @QueryParams("full") full?: boolean, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		const buddyId = id.toLowerCase();
		void this.syncService.syncBuddyCatalogue(buddyId, { full: Boolean(full) });
		return (await this.syncService.getSyncStatus(buddyId)) ?? { buddyServerId: buddyId, state: "syncing", itemsSynced: 0 };
	}

	@Get("/:id/sync-status")
	async getSyncStatus(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("Buddy server not found.");
		}
		return this.syncService.getSyncStatus(id.toLowerCase());
	}

	@Get("/playback/sessions")
	async listPlaybackSessions(@QueryParams("buddyServerId") buddyServerId?: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.playbackService.listActiveSessions(buddyServerId);
	}

	@Delete("/playback/sessions/:sessionId")
	@Returns(204)
	async revokePlaybackSession(@PathParams("sessionId") sessionId: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(sessionId)) {
			throw new NotFound("Playback session not found.");
		}
		await this.playbackService.revokeSessionByAdmin(admin.id, sessionId.toLowerCase());
	}

	@Post("/metadata/sync/:localItemId")
	async syncMissingMetadata(
		@PathParams("localItemId") localItemId: string,
		@BodyParams() body: MetadataSyncRequest,
		@HeaderParams("authorization") authorization?: string,
	) {
		const admin = await this.requireAdminUser(authorization);
		if (!AuthService.isUuid(localItemId)) {
			throw new NotFound("Media item not found.");
		}
		return this.metadataSync.syncMissingMetadataForItem(admin.id, localItemId.toLowerCase(), body ?? {});
	}

	@Get("/shares/discover")
	async discoverShares(
		@QueryParams("q") query: string = "",
		@QueryParams("type") type?: string,
		@QueryParams("buddyServerId") buddyServerId?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.authService.requireAdmin(authorization);
		return this.mediaShare.discoverRemoteMedia(query, type, buddyServerId);
	}

	@Get("/shares/items/:buddyServerId/:remoteItemId/poster")
	async getRemoteSharePoster(@Context() ctx: PlatformContext, @PathParams("buddyServerId") buddyServerId: string, @PathParams("remoteItemId") remoteItemId: string) {
		const image = await this.mediaShare.getRemoteSharePoster(buddyServerId, remoteItemId);
		ctx.response.contentType(image.mime);
		ctx.response.setHeader("cache-control", "public, max-age=300");
		return image.data;
	}

	@Get("/shares/local-items/:itemId/poster")
	async getLocalSharePoster(@Context() ctx: PlatformContext, @PathParams("itemId") itemId: string) {
		const image = await this.mediaShare.getOwnItemPoster(itemId);
		ctx.response.contentType(image.mime);
		ctx.response.setHeader("cache-control", "public, max-age=300");
		return image.data;
	}

	@Get("/shares/transfers")
	async listShareTransfers(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.mediaShare.listTransfers();
	}

	@Post("/shares/request")
	async requestShareImport(
		@BodyParams() body: { buddyServerId: string; remoteItemId: string; targetLibraryId: string; title: string; itemType: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		const admin = await this.requireAdminUser(authorization);
		return this.mediaShare.requestRemoteImport(admin.id, body);
	}

	@Post("/shares/transfers/:transferId/approve")
	async approveShareTransfer(@PathParams("transferId") transferId: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		return this.mediaShare.approveOutboundTransfer(admin.id, transferId);
	}

	@Post("/shares/transfers/:transferId/reject")
	async rejectShareTransfer(@PathParams("transferId") transferId: string, @HeaderParams("authorization") authorization?: string) {
		const admin = await this.requireAdminUser(authorization);
		return this.mediaShare.rejectOutboundTransfer(admin.id, transferId);
	}

	@Post("/shares/transfers/:transferId/cancel")
	async cancelShareTransfer(@PathParams("transferId") transferId: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.mediaShare.cancelTransfer(transferId);
	}

	@Post("/shares/transfers/:transferId/retry")
	async retryShareTransfer(@PathParams("transferId") transferId: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdmin(authorization);
		return this.mediaShare.retryInboundTransfer(transferId);
	}
}
