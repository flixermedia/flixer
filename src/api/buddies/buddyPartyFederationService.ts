import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound } from "@tsed/exceptions";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { FederatedFriendship } from "../../entities/federatedFriendship.entity.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { PartiesService, type PartyPerson, type PartySnapshot } from "../../party/partiesService.js";
import { MediaAccessService } from "../access/mediaAccessService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import { BuddyPlaybackService } from "./buddyPlaybackService.js";
import type { BuddyActorClaims } from "./buddyTypes.js";
import { BuddyUserFederationService, type LocalUserRef } from "./buddyUserFederationService.js";

@Injectable()
export class BuddyPartyFederationService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly userFederation: BuddyUserFederationService,
		private readonly parties: PartiesService,
		private readonly mediaAccess: MediaAccessService,
		private readonly buddyPlayback: BuddyPlaybackService,
	) {}

	async requirePartyPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowWatchParties) {
			throw new Forbidden("Watch Party federation is not enabled for this Buddy server.");
		}
		return perm;
	}

	private toRemotePartyPerson(buddy: BuddyServer, actor: BuddyActorClaims): PartyPerson {
		return {
			id: `${buddy.id}:${actor.sub}`,
			username: `${actor.username}@${buddy.name}`,
			displayName: actor.displayName || actor.username,
			avatarUrl: `/social/federation/users/${buddy.id}/${actor.sub}/avatar`,
		};
	}

	private async assertCanJoinHostedParty(buddy: BuddyServer, actor: BuddyActorClaims, party: PartySnapshot): Promise<void> {
		if (await this.userFederation.isBlockedBetweenLocalAndRemote(party.host.id, buddy.id, actor.sub)) {
			throw new Forbidden("You are blocked by the Watch Party host.");
		}
		if (party.visibility === "friends") {
			const friendship = await this.dataSource.getRepository(FederatedFriendship).findOneBy({
				localUserId: party.host.id,
				buddyServerId: buddy.id,
				remoteUserId: actor.sub,
				status: "accepted",
			});
			if (!friendship) {
				throw new Forbidden("This Watch Party is only open to friends of the host.");
			}
		}
	}

	private async evaluateRemotePlaybackEligibility(buddy: BuddyServer, perm: BuddyPermission, itemId: string): Promise<{ allowed: boolean; reason?: string }> {
		if (!perm.allowRemotePlayback) {
			return { allowed: false, reason: "Remote playback is disabled for this Buddy server." };
		}
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item) {
			return { allowed: false, reason: "Media item is not hosted locally on this server." };
		}
		if (!perm.sharedLibraryIds.includes(item.libraryId)) {
			return { allowed: false, reason: "Media item belongs to a library not shared with your server." };
		}
		const publicPolicy = await this.mediaAccess.resolve(undefined);
		if (!(await this.mediaAccess.isVisible(publicPolicy, item.id))) {
			return { allowed: false, reason: "Media item is restricted by host access policy." };
		}
		return { allowed: true };
	}

	// --- S2S Host Handlers ---

	async handleJoinParty(buddy: BuddyServer, actor: BuddyActorClaims, partyId: string) {
		const perm = await this.requirePartyPermission(buddy);
		const snapshot = await this.parties.getSnapshot(partyId);
		await this.assertCanJoinHostedParty(buddy, actor, snapshot);

		const person = this.toRemotePartyPerson(buddy, actor);
		const connectionId = `fed:${buddy.id}:${actor.sub}`;
		const { party, serverTime } = await this.parties.federatedPresence(partyId, "join", connectionId, person);
		const playback = await this.evaluateRemotePlaybackEligibility(buddy, perm, party.item.id);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			eventType: "party.joined",
			details: { partyId, remoteUserId: actor.sub, playbackAllowed: playback.allowed },
		});

		return {
			party,
			serverTime,
			playbackAllowed: playback.allowed,
			lockedReason: playback.reason ?? null,
		};
	}

	async handleLeaveParty(buddy: BuddyServer, actor: BuddyActorClaims, partyId: string) {
		await this.requirePartyPermission(buddy);
		const person = this.toRemotePartyPerson(buddy, actor);
		const connectionId = `fed:${buddy.id}:${actor.sub}`;
		await this.parties.federatedPresence(partyId, "leave", connectionId, person).catch(() => undefined);
		return { ok: true };
	}

	async handleGetPartyState(buddy: BuddyServer, actor: BuddyActorClaims, partyId: string) {
		const perm = await this.requirePartyPermission(buddy);
		const snapshot = await this.parties.getSnapshot(partyId);
		await this.assertCanJoinHostedParty(buddy, actor, snapshot);
		const person = this.toRemotePartyPerson(buddy, actor);
		const connectionId = `fed:${buddy.id}:${actor.sub}`;
		const { party, serverTime } = await this.parties.federatedPresence(partyId, "renew", connectionId, person);
		const playback = await this.evaluateRemotePlaybackEligibility(buddy, perm, party.item.id);
		return {
			party,
			serverTime,
			playbackAllowed: playback.allowed,
			lockedReason: playback.reason ?? null,
		};
	}

	async handlePartyChat(buddy: BuddyServer, actor: BuddyActorClaims, partyId: string, text: string) {
		await this.requirePartyPermission(buddy);
		const snapshot = await this.parties.getSnapshot(partyId);
		await this.assertCanJoinHostedParty(buddy, actor, snapshot);
		const person = this.toRemotePartyPerson(buddy, actor);
		await this.parties.chat(partyId, person, text);
		return { ok: true };
	}

	async handlePartySignal(buddy: BuddyServer, actor: BuddyActorClaims, partyId: string, callId: string, payload: string, to?: string) {
		await this.requirePartyPermission(buddy);
		const snapshot = await this.parties.getSnapshot(partyId);
		await this.assertCanJoinHostedParty(buddy, actor, snapshot);
		const from = `${buddy.id}:${actor.sub}`;
		await this.parties.signal(partyId, from, to, callId, payload);
		return { ok: true };
	}

	async handlePartyPlaybackSession(buddy: BuddyServer, actor: BuddyActorClaims, partyId: string) {
		const perm = await this.requirePartyPermission(buddy);
		const snapshot = await this.parties.getSnapshot(partyId);
		await this.assertCanJoinHostedParty(buddy, actor, snapshot);
		const eligibility = await this.evaluateRemotePlaybackEligibility(buddy, perm, snapshot.item.id);
		if (!eligibility.allowed) {
			throw new Forbidden(eligibility.reason || "Playback is restricted for this Watch Party.");
		}
		return this.buddyPlayback.createSessionForBuddy(buddy, {
			itemId: snapshot.item.id,
			remoteUserRef: `${buddy.id}:${actor.sub}`,
		});
	}

	// --- Guest Home-Server Proxy ---

	async joinRemoteParty(localUser: LocalUserRef, buddyServerId: string, partyId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		const res = await this.httpClient.postJson<{ party?: PartySnapshot; serverTime?: number; playbackAllowed?: boolean; lockedReason?: string | null; message?: string }>(
			buddy.advertisedEndpoint,
			`/api/federation/v1/parties/${encodeURIComponent(partyId)}/join`,
			{},
			{ signed: true, actor: { userId: localUser.id, username: localUser.username, displayName: localUser.displayName } },
		);
		if (res.status < 200 || res.status >= 300 || !res.data?.party) {
			throw new BadRequest(res.data?.message || `Unable to join remote Watch Party (${res.status}).`);
		}
		return res.data;
	}

	async getRemotePartyState(localUser: LocalUserRef, buddyServerId: string, partyId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		const res = await this.httpClient.getJson<{ party?: PartySnapshot; serverTime?: number; playbackAllowed?: boolean; lockedReason?: string | null; message?: string }>(
			buddy.advertisedEndpoint,
			`/api/federation/v1/parties/${encodeURIComponent(partyId)}/state`,
			{ signed: true, actor: { userId: localUser.id, username: localUser.username, displayName: localUser.displayName } },
		);
		if (res.status < 200 || res.status >= 300 || !res.data?.party) {
			throw new BadRequest(res.data?.message || `Unable to sync remote Watch Party (${res.status}).`);
		}
		return res.data;
	}

	async leaveRemoteParty(localUser: LocalUserRef, buddyServerId: string, partyId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) return { ok: true };
		await this.httpClient
			.postJson(
				buddy.advertisedEndpoint,
				`/api/federation/v1/parties/${encodeURIComponent(partyId)}/leave`,
				{},
				{ signed: true, actor: { userId: localUser.id, username: localUser.username, displayName: localUser.displayName } },
			)
			.catch(() => undefined);
		return { ok: true };
	}

	async sendRemotePartyChat(localUser: LocalUserRef, buddyServerId: string, partyId: string, text: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		const res = await this.httpClient.postJson<{ ok?: boolean; message?: string }>(
			buddy.advertisedEndpoint,
			`/api/federation/v1/parties/${encodeURIComponent(partyId)}/chat`,
			{ text },
			{ signed: true, actor: { userId: localUser.id, username: localUser.username, displayName: localUser.displayName } },
		);
		if (res.status < 200 || res.status >= 300) {
			throw new BadRequest(res.data?.message || `Failed to send remote party chat (${res.status}).`);
		}
		return { ok: true };
	}
}
