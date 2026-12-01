import { Controller } from "@tsed/di";
import { type PlatformContext } from "@tsed/platform-http";
import { BodyParams, Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Post, Security } from "@tsed/schema";
import { AuthService } from "../auth/authService.js";
import { BuddyMessagingAndCallsService } from "../buddies/buddyMessagingAndCallsService.js";
import { BuddyPartyFederationService } from "../buddies/buddyPartyFederationService.js";
import { BuddyPaymentFederationService } from "../buddies/buddyPaymentFederationService.js";
import { BuddyUserFederationService } from "../buddies/buddyUserFederationService.js";

/**
 * Authenticated user-facing endpoints for cross-server Buddy user discovery,
 * federated profiles/friends, user blocking, federated DMs, calls, and Watch Parties.
 */
@Controller("/social/federation")
@Security("BearerAuth")
export class SocialFederationController {

	constructor(
		private readonly authService: AuthService,
		private readonly userFederation: BuddyUserFederationService,
		private readonly messagingAndCalls: BuddyMessagingAndCallsService,
		private readonly partyFederation: BuddyPartyFederationService,
		private readonly paymentFederation: BuddyPaymentFederationService,
	) {}

	@Get("/users/search")
	async searchUsers(@QueryParams("q") query = "", @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.searchFederatedUsers(user, query);
	}

	@Get("/users/:buddyServerId/:remoteUserId/profile")
	async getRemoteProfile(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("remoteUserId") remoteUserId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.getRemoteUserProfile(user, buddyServerId, remoteUserId);
	}

	@Get("/users/:buddyServerId/:remoteUserId/avatar")
	async getRemoteAvatar(
		@Context() ctx: PlatformContext,
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("remoteUserId") remoteUserId: string,
	) {
		const avatar = await this.userFederation.getRemoteUserAvatar(buddyServerId, remoteUserId);
		ctx.response.contentType(avatar.contentType);
		ctx.response.setHeader("cache-control", "public, max-age=300");
		return avatar.buffer;
	}

	@Get("/friends")
	async listFriends(@HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.listFederatedFriends(user.id);
	}

	@Post("/friends/:buddyServerId/:remoteUserId/request")
	async requestFriend(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("remoteUserId") remoteUserId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.sendRemoteFriendRequest(user, buddyServerId, remoteUserId);
	}

	@Post("/friends/:buddyServerId/:remoteUserId/accept")
	async acceptFriend(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("remoteUserId") remoteUserId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.acceptRemoteFriendRequest(user, buddyServerId, remoteUserId);
	}

	@Delete("/friends/:buddyServerId/:remoteUserId")
	async removeFriend(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("remoteUserId") remoteUserId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.removeRemoteFriend(user, buddyServerId, remoteUserId);
	}

	@Get("/blocks")
	async listBlocks(@HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.listBlocks(user.id);
	}

	@Post("/blocks")
	async addBlock(
		@BodyParams() body: { blockedLocalUserId?: string; blockedBuddyServerId?: string; blockedRemoteUserId?: string; reason?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.userFederation.addBlock(user.id, body ?? {});
	}

	@Delete("/blocks/:blockId")
	async removeBlock(@PathParams("blockId") blockId: string, @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		await this.userFederation.removeBlock(user.id, blockId);
		return { ok: true };
	}

	@Get("/chat/conversations")
	async listFederatedConversations(@HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.messagingAndCalls.listFederatedConversations(user.id);
	}

	@Post("/chat/direct/:buddyServerId/:remoteUserId")
	async startFederatedDirect(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("remoteUserId") remoteUserId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.messagingAndCalls.startFederatedDirect(user, buddyServerId, remoteUserId);
	}

	@Post("/chat/conversations/:conversationId/messages")
	async sendFederatedMessage(
		@PathParams("conversationId") conversationId: string,
		@BodyParams() body: { body: string; clientMessageId?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.messagingAndCalls.sendFederatedMessage(user, conversationId, body?.body ?? "", body?.clientMessageId);
	}

	@Post("/calls/signal")
	async sendFederatedCallSignal(
		@BodyParams() body: { buddyServerId: string; remoteUserId: string; conversationId: string; callId: string; payload: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.messagingAndCalls.sendFederatedCallSignal(
			user,
			body.buddyServerId,
			body.remoteUserId,
			body.conversationId,
			body.callId,
			body.payload,
		);
	}

	@Post("/parties/:buddyServerId/:partyId/join")
	async joinRemoteParty(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("partyId") partyId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.partyFederation.joinRemoteParty(user, buddyServerId, partyId);
	}

	@Get("/parties/:buddyServerId/:partyId/state")
	async getRemotePartyState(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("partyId") partyId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.partyFederation.getRemotePartyState(user, buddyServerId, partyId);
	}

	@Post("/parties/:buddyServerId/:partyId/leave")
	async leaveRemoteParty(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("partyId") partyId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.partyFederation.leaveRemoteParty(user, buddyServerId, partyId);
	}

	@Post("/parties/:buddyServerId/:partyId/chat")
	async sendRemotePartyChat(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("partyId") partyId: string,
		@BodyParams() body: { text: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.partyFederation.sendRemotePartyChat(user, buddyServerId, partyId, body?.text ?? "");
	}

	@Get("/payments/offers/:remoteRowId")
	async getRemotePaymentOffers(@PathParams("remoteRowId") remoteRowId: string, @HeaderParams("authorization") authorization?: string) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.paymentFederation.getRemoteOffers(user, remoteRowId);
	}

	@Post("/payments/checkout/:remoteRowId")
	async startRemoteCheckout(
		@PathParams("remoteRowId") remoteRowId: string,
		@BodyParams() body: { productId: string; returnUrl: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.paymentFederation.initiateRemoteCheckout(user, remoteRowId, body.productId, body.returnUrl);
	}

	@Post("/payments/confirm/:buddyServerId/:sessionId")
	async confirmRemoteCheckout(
		@PathParams("buddyServerId") buddyServerId: string,
		@PathParams("sessionId") sessionId: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const user = await this.authService.getAuthenticatedUser(authorization);
		return this.paymentFederation.confirmRemoteCheckout(user, buddyServerId, sessionId);
	}
}
