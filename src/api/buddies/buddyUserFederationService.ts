import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound } from "@tsed/exceptions";
import { DataSource, In, IsNull } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { FederatedFriendship } from "../../entities/federatedFriendship.entity.js";
import { RemoteUser } from "../../entities/remoteUser.entity.js";
import { User } from "../../entities/user.entity.js";
import { UserBlock } from "../../entities/userBlock.entity.js";
import { UserPreference } from "../../entities/userPreference.entity.js";
import { mimeForAvatarFile, readAvatarFile } from "../auth/avatar/avatarStorage.js";
import { NotificationService } from "../notifications/notificationService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import type { BuddyActorClaims } from "./buddyTypes.js";

const REMOTE_USER_CACHE_TTL_MS = 15 * 60 * 1000;

export interface FederatedUserSummary {
	buddyServerId: string;
	remoteServerId: string;
	serverName: string;
	remoteUserId: string;
	username: string;
	displayName: string | null;
	avatarUrl: string | null;
	profileVisibility: "public" | "friends" | "hidden";
	presenceStatus: "online" | "away" | "offline" | null;
	friendshipStatus: "none" | "pending_outgoing" | "pending_incoming" | "friends";
	stale?: boolean;
}

export interface LocalUserRef {
	id: string;
	username: string;
	displayName: string | null;
	avatarFile?: string | null;
}

@Injectable()
export class BuddyUserFederationService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly notifications: NotificationService,
	) {}

	async requireUserFederationPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowUserFederation) {
			throw new Forbidden("User federation is not enabled for this Buddy server.");
		}
		return perm;
	}

	async isBlockedBetweenLocalAndRemote(localUserId: string, buddyServerId: string, remoteUserId: string): Promise<boolean> {
		const rows = await this.dataSource.getRepository(UserBlock).find({
			where: [
				{ blockerUserId: localUserId, blockedBuddyServerId: buddyServerId, blockedRemoteUserId: remoteUserId },
				{ blockerUserId: localUserId, blockedBuddyServerId: buddyServerId, blockedRemoteUserId: IsNull() },
			],
			take: 1,
		});
		return rows.length > 0;
	}

	async isLocalUserBlocked(blockerUserId: string, targetLocalUserId: string): Promise<boolean> {
		const row = await this.dataSource.getRepository(UserBlock).findOne({
			where: [
				{ blockerUserId, blockedLocalUserId: targetLocalUserId },
				{ blockerUserId: targetLocalUserId, blockedLocalUserId: blockerUserId },
			],
		});
		return Boolean(row);
	}

	async listBlocks(localUserId: string) {
		const blocks = await this.dataSource.getRepository(UserBlock).find({
			where: { blockerUserId: localUserId },
			order: { createdAt: "DESC" },
		});
		return blocks.map((b) => ({
			id: b.id,
			blockedLocalUserId: b.blockedLocalUserId,
			blockedBuddyServerId: b.blockedBuddyServerId,
			blockedRemoteUserId: b.blockedRemoteUserId,
			reason: b.reason,
			createdAt: b.createdAt.toISOString(),
		}));
	}

	async addBlock(
		blockerUserId: string,
		input: { blockedLocalUserId?: string; blockedBuddyServerId?: string; blockedRemoteUserId?: string; reason?: string },
	) {
		if (!input.blockedLocalUserId && !input.blockedBuddyServerId) {
			throw new BadRequest("Must specify a local user or Buddy server/remote user to block.");
		}
		if (input.blockedLocalUserId === blockerUserId) {
			throw new BadRequest("You cannot block yourself.");
		}
		const repo = this.dataSource.getRepository(UserBlock);
		const existing = await repo.findOne({
			where: {
				blockerUserId,
				blockedLocalUserId: input.blockedLocalUserId ?? IsNull(),
				blockedBuddyServerId: input.blockedBuddyServerId ?? IsNull(),
				blockedRemoteUserId: input.blockedRemoteUserId ?? IsNull(),
			},
		});
		if (existing) {
			return existing;
		}
		const saved = await repo.save(
			repo.create({
				blockerUserId,
				blockedLocalUserId: input.blockedLocalUserId ?? null,
				blockedBuddyServerId: input.blockedBuddyServerId ?? null,
				blockedRemoteUserId: input.blockedRemoteUserId ?? null,
				reason: input.reason?.trim().slice(0, 256) || null,
			}),
		);
		if (input.blockedBuddyServerId && input.blockedRemoteUserId) {
			await this.dataSource.getRepository(FederatedFriendship).delete({
				localUserId: blockerUserId,
				buddyServerId: input.blockedBuddyServerId,
				remoteUserId: input.blockedRemoteUserId,
			});
		}
		return saved;
	}

	async removeBlock(blockerUserId: string, blockId: string): Promise<void> {
		const res = await this.dataSource.getRepository(UserBlock).delete({ id: blockId, blockerUserId });
		if (!res.affected) {
			throw new NotFound("Block entry not found.");
		}
	}

	// --- S2S Inbound Handlers ---

	async searchLocalUsersForBuddy(buddy: BuddyServer, actor: BuddyActorClaims, query: string) {
		await this.requireUserFederationPermission(buddy);
		const trimmed = query.trim().slice(0, 64);
		const qb = this.dataSource
			.getRepository(User)
			.createQueryBuilder("u")
			.leftJoin(UserPreference, "up", "up.userId = u.id")
			.select("u.id", "id")
			.addSelect("u.username", "username")
			.addSelect("u.displayName", "display_name")
			.addSelect("up.avatarFile", "avatar_file")
			.addSelect("COALESCE(up.profileVisibility, 'public')", "visibility")
			.where("u.disabledAt IS NULL")
			.andWhere("COALESCE(up.profileVisibility, 'public') != 'hidden'")
			.andWhere("COALESCE(up.allowFederationDiscovery, true) = true");

		if (trimmed.length > 0) {
			qb.andWhere("(LOWER(u.username) LIKE LOWER(:q) OR LOWER(COALESCE(u.displayName, '')) LIKE LOWER(:q))", { q: `%${trimmed}%` });
		}

		const rows = await qb.orderBy("u.username", "ASC").take(40).getRawMany<{
			id: string;
			username: string;
			display_name: string | null;
			avatar_file: string | null;
			visibility: "public" | "friends" | "hidden";
		}>();

		if (rows.length === 0) return [];

		const blocks = await this.dataSource.getRepository(UserBlock).find({
			where: [
				{ blockerUserId: In(rows.map((r) => r.id)), blockedBuddyServerId: buddy.id, blockedRemoteUserId: actor.sub },
				{ blockerUserId: In(rows.map((r) => r.id)), blockedBuddyServerId: buddy.id, blockedRemoteUserId: IsNull() },
			],
		});
		const blockedSet = new Set(blocks.map((b) => b.blockerUserId));

		return rows
			.filter((r) => !blockedSet.has(r.id))
			.map((r) => ({
				remoteUserId: r.id,
				username: r.username,
				displayName: r.display_name,
				hasAvatar: Boolean(r.avatar_file),
				profileVisibility: r.visibility,
			}));
	}

	async getLocalProfileForBuddy(buddy: BuddyServer, actor: BuddyActorClaims, targetUserId: string) {
		await this.requireUserFederationPermission(buddy);
		const row = await this.dataSource
			.getRepository(User)
			.createQueryBuilder("u")
			.leftJoin(UserPreference, "up", "up.userId = u.id")
			.select("u.id", "id")
			.addSelect("u.username", "username")
			.addSelect("u.displayName", "display_name")
			.addSelect("up.avatarFile", "avatar_file")
			.addSelect("COALESCE(up.profileVisibility, 'public')", "visibility")
			.addSelect("COALESCE(up.sharePresenceWithBuddies, true)", "share_presence")
			.where("u.id = :targetUserId", { targetUserId })
			.andWhere("u.disabledAt IS NULL")
			.getRawOne<{
				id: string;
				username: string;
				display_name: string | null;
				avatar_file: string | null;
				visibility: "public" | "friends" | "hidden";
				share_presence: boolean;
			}>();

		if (!row || row.visibility === "hidden") {
			throw new NotFound("User profile not found.");
		}
		if (await this.isBlockedBetweenLocalAndRemote(row.id, buddy.id, actor.sub)) {
			throw new NotFound("User profile not found.");
		}
		if (row.visibility === "friends") {
			const friendship = await this.dataSource.getRepository(FederatedFriendship).findOneBy({
				localUserId: row.id,
				buddyServerId: buddy.id,
				remoteUserId: actor.sub,
				status: "accepted",
			});
			if (!friendship) {
				throw new NotFound("User profile not found.");
			}
		}

		return {
			remoteUserId: row.id,
			username: row.username,
			displayName: row.display_name,
			hasAvatar: Boolean(row.avatar_file),
			profileVisibility: row.visibility,
			sharePresenceWithBuddies: row.share_presence,
		};
	}

	async getLocalAvatarForBuddy(buddy: BuddyServer, actor: BuddyActorClaims, targetUserId: string): Promise<{ buffer: Buffer; mimeType: string }> {
		await this.requireUserFederationPermission(buddy);
		if (await this.isBlockedBetweenLocalAndRemote(targetUserId, buddy.id, actor.sub)) {
			throw new NotFound("Avatar not found.");
		}
		const pref = await this.dataSource.getRepository(UserPreference).findOneBy({ userId: targetUserId });
		if (!pref?.avatarFile || pref.profileVisibility === "hidden") {
			throw new NotFound("Avatar not found.");
		}
		const buffer = await readAvatarFile(pref.avatarFile);
		const mimeType = mimeForAvatarFile(pref.avatarFile);
		if (!buffer || !mimeType) {
			throw new NotFound("Avatar not found.");
		}
		return { buffer, mimeType };
	}

	async handleIncomingFriendRequest(buddy: BuddyServer, actor: BuddyActorClaims, targetUserId: string) {
		await this.requireUserFederationPermission(buddy);
		const target = await this.dataSource.getRepository(User).findOneBy({ id: targetUserId });
		if (!target || target.disabledAt) {
			throw new NotFound("Target user not found.");
		}
		if (await this.isBlockedBetweenLocalAndRemote(target.id, buddy.id, actor.sub)) {
			throw new Forbidden("Cannot send friend request to this user.");
		}
		await this.upsertCachedRemoteUser(buddy.id, actor.sub, actor.username, actor.displayName, actor.avatarUrl);

		const repo = this.dataSource.getRepository(FederatedFriendship);
		const existing = await repo.findOneBy({ localUserId: target.id, buddyServerId: buddy.id, remoteUserId: actor.sub });
		if (existing) {
			if (existing.direction === "outgoing" && existing.status === "pending") {
				existing.status = "accepted";
				existing.acceptedAt = new Date();
				await repo.save(existing);
				return { status: "accepted" as const };
			}
			return { status: existing.status };
		}

		await repo.save(
			repo.create({
				localUserId: target.id,
				buddyServerId: buddy.id,
				remoteUserId: actor.sub,
				direction: "incoming",
				status: "pending",
			}),
		);
		await this.notifications.send(
			{
				kind: "friend_request",
				title: "Federated friend request",
				body: `${actor.displayName || actor.username} (${buddy.name}) sent you a friend request.`,
				url: "/people",
			},
			[target.id],
		);
		return { status: "pending" as const };
	}

	async handleIncomingFriendAccept(buddy: BuddyServer, actor: BuddyActorClaims, targetUserId: string) {
		await this.requireUserFederationPermission(buddy);
		const repo = this.dataSource.getRepository(FederatedFriendship);
		const existing = await repo.findOneBy({ localUserId: targetUserId, buddyServerId: buddy.id, remoteUserId: actor.sub });
		if (!existing) {
			throw new NotFound("Pending friend request not found.");
		}
		existing.status = "accepted";
		existing.acceptedAt = existing.acceptedAt ?? new Date();
		await repo.save(existing);
		return { status: "accepted" as const };
	}

	async handleIncomingFriendRemove(buddy: BuddyServer, actor: BuddyActorClaims, targetUserId: string) {
		await this.requireUserFederationPermission(buddy);
		await this.dataSource.getRepository(FederatedFriendship).delete({
			localUserId: targetUserId,
			buddyServerId: buddy.id,
			remoteUserId: actor.sub,
		});
		return { removed: true };
	}

	// --- Local User-Facing Actions ---

	private toActorInput(user: LocalUserRef) {
		return {
			userId: user.id,
			username: user.username,
			displayName: user.displayName,
			avatarUrl: null,
		};
	}

	private async upsertCachedRemoteUser(
		buddyServerId: string,
		remoteUserId: string,
		username: string,
		displayName: string | null,
		avatarUrl: string | null,
		profileVisibility: "public" | "friends" | "hidden" = "public",
	): Promise<RemoteUser> {
		const repo = this.dataSource.getRepository(RemoteUser);
		let row = await repo.findOneBy({ buddyServerId, remoteUserId });
		const now = new Date();
		const staleAt = new Date(now.getTime() + REMOTE_USER_CACHE_TTL_MS);
		if (!row) {
			row = repo.create({
				buddyServerId,
				remoteUserId,
				username,
				displayName,
				avatarUrl,
				profileVisibility,
				lastSyncedAt: now,
				staleAt,
			});
		} else {
			row.username = username;
			row.displayName = displayName;
			row.avatarUrl = avatarUrl;
			row.profileVisibility = profileVisibility;
			row.lastSyncedAt = now;
			row.staleAt = staleAt;
		}
		return repo.save(row);
	}

	async searchFederatedUsers(localUser: LocalUserRef, query: string): Promise<{ users: FederatedUserSummary[]; degradedServers: string[] }> {
		const buddies = await this.dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
		if (buddies.length === 0) return { users: [], degradedServers: [] };

		const perms = await this.dataSource.getRepository(BuddyPermission).findBy({ buddyServerId: In(buddies.map((b) => b.id)) });
		const permById = new Map(perms.map((p) => [p.buddyServerId, p]));
		const blocks = await this.dataSource.getRepository(UserBlock).findBy({ blockerUserId: localUser.id });
		const friendships = await this.dataSource.getRepository(FederatedFriendship).findBy({ localUserId: localUser.id });

		const users: FederatedUserSummary[] = [];
		const degradedServers: string[] = [];

		await Promise.all(
			buddies.map(async (buddy) => {
				const perm = permById.get(buddy.id);
				if (perm && !perm.sharingEnabled) return;
				if (blocks.some((b) => b.blockedBuddyServerId === buddy.id && b.blockedRemoteUserId === null)) return;
				try {
					const res = await this.httpClient.getJson<
						Array<{ remoteUserId: string; username: string; displayName: string | null; hasAvatar: boolean; profileVisibility: "public" | "friends" | "hidden" }>
					>(buddy.advertisedEndpoint, `/api/federation/v1/users/search?q=${encodeURIComponent(query)}`, {
						signed: true,
						timeoutMs: 4000,
						actor: this.toActorInput(localUser),
					});
					if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
						degradedServers.push(buddy.name);
						return;
					}
					for (const u of res.data) {
						if (blocks.some((b) => b.blockedBuddyServerId === buddy.id && b.blockedRemoteUserId === u.remoteUserId)) continue;
						const avatarUrl = u.hasAvatar ? `/social/federation/users/${buddy.id}/${u.remoteUserId}/avatar` : null;
						await this.upsertCachedRemoteUser(buddy.id, u.remoteUserId, u.username, u.displayName, avatarUrl, u.profileVisibility);
						const fs = friendships.find((f) => f.buddyServerId === buddy.id && f.remoteUserId === u.remoteUserId);
						users.push({
							buddyServerId: buddy.id,
							remoteServerId: buddy.remoteServerId,
							serverName: buddy.name,
							remoteUserId: u.remoteUserId,
							username: u.username,
							displayName: u.displayName,
							avatarUrl,
							profileVisibility: u.profileVisibility,
							presenceStatus: null,
							friendshipStatus: !fs ? "none" : fs.status === "accepted" ? "friends" : fs.direction === "outgoing" ? "pending_outgoing" : "pending_incoming",
						});
					}
				} catch {
					degradedServers.push(buddy.name);
				}
			}),
		);

		return { users, degradedServers };
	}

	async getRemoteUserProfile(localUser: LocalUserRef, buddyServerId: string, remoteUserId: string): Promise<FederatedUserSummary> {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) {
			throw new NotFound("Buddy server is not connected.");
		}
		if (await this.isBlockedBetweenLocalAndRemote(localUser.id, buddy.id, remoteUserId)) {
			throw new NotFound("Remote user is blocked.");
		}
		const fs = await this.dataSource.getRepository(FederatedFriendship).findOneBy({
			localUserId: localUser.id,
			buddyServerId: buddy.id,
			remoteUserId,
		});
		const friendshipStatus = !fs ? "none" : fs.status === "accepted" ? "friends" : fs.direction === "outgoing" ? "pending_outgoing" : "pending_incoming";

		try {
			const res = await this.httpClient.getJson<{
				remoteUserId: string;
				username: string;
				displayName: string | null;
				hasAvatar: boolean;
				profileVisibility: "public" | "friends" | "hidden";
			}>(buddy.advertisedEndpoint, `/api/federation/v1/users/${encodeURIComponent(remoteUserId)}/profile`, {
				signed: true,
				timeoutMs: 5000,
				actor: this.toActorInput(localUser),
			});
			if (res.status >= 200 && res.status < 300 && res.data) {
				const avatarUrl = res.data.hasAvatar ? `/social/federation/users/${buddy.id}/${remoteUserId}/avatar` : null;
				await this.upsertCachedRemoteUser(buddy.id, remoteUserId, res.data.username, res.data.displayName, avatarUrl, res.data.profileVisibility);
				return {
					buddyServerId: buddy.id,
					remoteServerId: buddy.remoteServerId,
					serverName: buddy.name,
					remoteUserId,
					username: res.data.username,
					displayName: res.data.displayName,
					avatarUrl,
					profileVisibility: res.data.profileVisibility,
					presenceStatus: null,
					friendshipStatus,
					stale: false,
				};
			}
		} catch {
			// Fall back to cached remote user if the remote server is temporarily unreachable.
		}

		const cached = await this.dataSource.getRepository(RemoteUser).findOneBy({ buddyServerId: buddy.id, remoteUserId });
		if (!cached) {
			throw new NotFound("Remote user profile unavailable.");
		}
		return {
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			serverName: buddy.name,
			remoteUserId,
			username: cached.username,
			displayName: cached.displayName,
			avatarUrl: cached.avatarUrl,
			profileVisibility: cached.profileVisibility,
			presenceStatus: cached.presenceStatus,
			friendshipStatus,
			stale: true,
		};
	}

	async getRemoteUserAvatar(buddyServerId: string, remoteUserId: string): Promise<{ buffer: Buffer; contentType: string }> {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server not connected.");
		const res = await this.httpClient.getBuffer(buddy.advertisedEndpoint, `/api/federation/v1/users/${encodeURIComponent(remoteUserId)}/avatar`, {
			signed: true,
			actor: { userId: buddy.id, username: "flixer", displayName: "Flixer Server" },
		});
		if (res.status < 200 || res.status >= 300) {
			throw new NotFound("Remote avatar not found.");
		}
		return { buffer: res.data, contentType: res.contentType };
	}

	async listFederatedFriends(localUserId: string): Promise<FederatedUserSummary[]> {
		const friendships = await this.dataSource.getRepository(FederatedFriendship).find({
			where: { localUserId },
			order: { createdAt: "DESC" },
		});
		if (friendships.length === 0) return [];
		const buddies = await this.dataSource.getRepository(BuddyServer).findBy({ id: In(friendships.map((f) => f.buddyServerId)) });
		const buddyMap = new Map(buddies.map((b) => [b.id, b]));
		const cached = await this.dataSource.getRepository(RemoteUser).findBy({
			buddyServerId: In(friendships.map((f) => f.buddyServerId)),
		});
		const cacheMap = new Map(cached.map((c) => [`${c.buddyServerId}:${c.remoteUserId}`, c]));

		return friendships.flatMap((f) => {
			const buddy = buddyMap.get(f.buddyServerId);
			if (!buddy) return [];
			const remote = cacheMap.get(`${f.buddyServerId}:${f.remoteUserId}`);
			return [
				{
					buddyServerId: buddy.id,
					remoteServerId: buddy.remoteServerId,
					serverName: buddy.name,
					remoteUserId: f.remoteUserId,
					username: remote?.username ?? f.remoteUserId.slice(0, 8),
					displayName: remote?.displayName ?? null,
					avatarUrl: remote?.avatarUrl ?? null,
					profileVisibility: remote?.profileVisibility ?? "public",
					presenceStatus: remote?.presenceStatus ?? null,
					friendshipStatus: f.status === "accepted" ? "friends" : f.direction === "outgoing" ? "pending_outgoing" : "pending_incoming",
				},
			];
		});
	}

	async sendRemoteFriendRequest(localUser: LocalUserRef, buddyServerId: string, remoteUserId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		if (await this.isBlockedBetweenLocalAndRemote(localUser.id, buddy.id, remoteUserId)) {
			throw new Forbidden("You have blocked this user.");
		}
		const res = await this.httpClient.postJson<{ status?: "pending" | "accepted"; message?: string }>(
			buddy.advertisedEndpoint,
			"/api/federation/v1/friends/request",
			{ targetUserId: remoteUserId },
			{ signed: true, actor: this.toActorInput(localUser) },
		);
		if (res.status < 200 || res.status >= 300) {
			throw new BadRequest(res.data?.message || `Remote server rejected friend request (${res.status}).`);
		}
		const status = res.data?.status ?? "pending";
		const repo = this.dataSource.getRepository(FederatedFriendship);
		const existing = await repo.findOneBy({ localUserId: localUser.id, buddyServerId: buddy.id, remoteUserId });
		if (!existing) {
			await repo.save(
				repo.create({
					localUserId: localUser.id,
					buddyServerId: buddy.id,
					remoteUserId,
					direction: "outgoing",
					status,
					acceptedAt: status === "accepted" ? new Date() : null,
				}),
			);
		} else {
			existing.status = status;
			if (status === "accepted") existing.acceptedAt = new Date();
			await repo.save(existing);
		}
		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId: localUser.id,
			eventType: "friend.requested",
			details: { remoteUserId, status },
		});
		return { status };
	}

	async acceptRemoteFriendRequest(localUser: LocalUserRef, buddyServerId: string, remoteUserId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		const repo = this.dataSource.getRepository(FederatedFriendship);
		const existing = await repo.findOneBy({ localUserId: localUser.id, buddyServerId: buddy.id, remoteUserId });
		if (!existing) throw new NotFound("Pending friend request not found.");

		const res = await this.httpClient.postJson<{ status?: string; message?: string }>(
			buddy.advertisedEndpoint,
			"/api/federation/v1/friends/accept",
			{ targetUserId: remoteUserId },
			{ signed: true, actor: this.toActorInput(localUser) },
		);
		if (res.status < 200 || res.status >= 300) {
			throw new BadRequest(res.data?.message || "Remote server failed to accept friend request.");
		}
		existing.status = "accepted";
		existing.acceptedAt = new Date();
		await repo.save(existing);
		return { status: "accepted" as const };
	}

	async removeRemoteFriend(localUser: LocalUserRef, buddyServerId: string, remoteUserId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId });
		if (buddy && buddy.status === "connected") {
			await this.httpClient
				.postJson(buddy.advertisedEndpoint, "/api/federation/v1/friends/remove", { targetUserId: remoteUserId }, { signed: true, actor: this.toActorInput(localUser) })
				.catch(() => undefined);
		}
		await this.dataSource.getRepository(FederatedFriendship).delete({ localUserId: localUser.id, buddyServerId, remoteUserId });
		return { removed: true };
	}
}
