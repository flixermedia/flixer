import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound } from "@tsed/exceptions";
import { randomUUID } from "node:crypto";
import { DataSource, LessThanOrEqual } from "typeorm";
import { CallService } from "../../chat/callService.js";
import { ChatService } from "../../chat/chatService.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { ChatMember, ChatMessage } from "../../entities/chat.entity.js";
import { ChatConversation } from "../../entities/chatConversation.entity.js";
import { ChatFederatedOutbox } from "../../entities/chatFederatedOutbox.entity.js";
import { ChatRemoteMember } from "../../entities/chatRemoteMember.entity.js";
import { User } from "../../entities/user.entity.js";
import { NotificationService } from "../notifications/notificationService.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import type { BuddyActorClaims } from "./buddyTypes.js";
import { BuddyUserFederationService, type LocalUserRef } from "./buddyUserFederationService.js";

const OUTBOX_MAX_ATTEMPTS = 8;
const OUTBOX_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000];

export interface IncomingFederatedChatEvent {
	type: "dm.message" | "dm.read";
	conversationId: string;
	targetUserId: string;
	messageId?: string;
	body?: string;
	createdAt?: string;
}

export interface IncomingFederatedCallSignal {
	conversationId: string;
	targetUserId: string;
	callId: string;
	payload: string;
}

@Injectable()
export class BuddyMessagingAndCallsService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly userFederation: BuddyUserFederationService,
		private readonly chatService: ChatService,
		private readonly callService: CallService,
		private readonly notifications: NotificationService,
	) {}

	$onInit(): void {
		this.chatService.setFederatedSendHook((userId, conversationId, messageId, body) =>
			this.dispatchExistingLocalMessage(userId, conversationId, messageId, body),
		);
	}

	async dispatchExistingLocalMessage(localUserId: string, conversationId: string, messageId: string, body: string): Promise<void> {
		const remoteMembers = await this.dataSource.getRepository(ChatRemoteMember).findBy({ conversationId });
		if (remoteMembers.length === 0) return;

		const [localUser, conv] = await Promise.all([
			this.dataSource.getRepository(User).findOneBy({ id: localUserId }),
			this.dataSource.getRepository(ChatConversation).findOneBy({ id: conversationId }),
		]);
		if (!localUser || !conv) return;

		const outboxRepo = this.dataSource.getRepository(ChatFederatedOutbox);
		const msgRepo = this.dataSource.getRepository(ChatMessage);
		await msgRepo.update({ id: messageId }, { originUserId: localUser.id, originMessageId: messageId, deliveryStatus: "pending" });

		for (const rm of remoteMembers) {
			if (await this.userFederation.isBlockedBetweenLocalAndRemote(localUser.id, rm.buddyServerId, rm.remoteUserId)) {
				continue;
			}
			const outbox = await outboxRepo.save(
				outboxRepo.create({
					targetBuddyServerId: rm.buddyServerId,
					conversationId,
					messageId,
					eventType: "dm.message",
					idempotencyKey: `msg:${messageId}:${rm.remoteUserId}`,
					payload: {
						type: "dm.message",
						conversationId: conv.federationConversationId ?? conv.id,
						targetUserId: rm.remoteUserId,
						messageId,
						body,
						createdAt: new Date().toISOString(),
						actor: {
							userId: localUser.id,
							username: localUser.username,
							displayName: localUser.displayName,
						},
					},
					attempts: 0,
					nextRetryAt: new Date(),
					status: "pending",
				}),
			);
			await this.deliverOutboxItem(outbox);
		}
	}

	async requireMessagingPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowMessaging) {
			throw new Forbidden("Federated messaging is not enabled for this Buddy server.");
		}
		return perm;
	}

	async requireCallsPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowCalls) {
			throw new Forbidden("Federated calls are not enabled for this Buddy server.");
		}
		return perm;
	}

	private async findOrCreateFederatedDirectConversation(
		localUserId: string,
		buddy: BuddyServer,
		remoteUser: { remoteUserId: string; username: string; displayName: string | null; avatarUrl: string | null },
		federationConversationId?: string,
	): Promise<ChatConversation> {
		const convRepo = this.dataSource.getRepository(ChatConversation);
		const memberRepo = this.dataSource.getRepository(ChatMember);
		const remoteRepo = this.dataSource.getRepository(ChatRemoteMember);

		const existingRemote = await remoteRepo.findOneBy({ buddyServerId: buddy.id, remoteUserId: remoteUser.remoteUserId });
		if (existingRemote) {
			const localMem = await memberRepo.findOneBy({ conversationId: existingRemote.conversationId, userId: localUserId });
			if (localMem) {
				const conv = await convRepo.findOneBy({ id: existingRemote.conversationId });
				if (conv) return conv;
			}
		}

		const conv = convRepo.create({
			id: randomUUID(),
			kind: "direct",
			name: null,
			directKey: null,
			createdBy: localUserId,
			encryptionMode: "plaintext",
			federationOriginServerId: buddy.remoteServerId,
			federationConversationId: federationConversationId ?? randomUUID(),
		});
		await convRepo.save(conv);
		await memberRepo.save(memberRepo.create({ conversationId: conv.id, userId: localUserId, role: "owner" }));
		await remoteRepo.save(
			remoteRepo.create({
				conversationId: conv.id,
				buddyServerId: buddy.id,
				remoteUserId: remoteUser.remoteUserId,
				username: remoteUser.username,
				displayName: remoteUser.displayName,
				avatarUrl: remoteUser.avatarUrl,
				role: "member",
			}),
		);
		return conv;
	}

	async startFederatedDirect(localUser: LocalUserRef, buddyServerId: string, remoteUserId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		if (await this.userFederation.isBlockedBetweenLocalAndRemote(localUser.id, buddy.id, remoteUserId)) {
			throw new Forbidden("Cannot message a blocked user.");
		}
		const profile = await this.userFederation.getRemoteUserProfile(localUser, buddyServerId, remoteUserId);
		const conv = await this.findOrCreateFederatedDirectConversation(localUser.id, buddy, {
			remoteUserId,
			username: profile.username,
			displayName: profile.displayName,
			avatarUrl: profile.avatarUrl,
		});
		return {
			id: conv.id,
			kind: conv.kind,
			federationConversationId: conv.federationConversationId,
			remoteMember: profile,
		};
	}

	async listFederatedConversations(localUserId: string) {
		const remoteMembers = await this.dataSource
			.getRepository(ChatRemoteMember)
			.createQueryBuilder("rm")
			.innerJoin(ChatMember, "cm", "cm.conversationId = rm.conversationId AND cm.userId = :localUserId", { localUserId })
			.orderBy("rm.joinedAt", "DESC")
			.getMany();
		return remoteMembers.map((rm) => ({
			conversationId: rm.conversationId,
			buddyServerId: rm.buddyServerId,
			remoteUserId: rm.remoteUserId,
			username: rm.username,
			displayName: rm.displayName,
			avatarUrl: rm.avatarUrl,
		}));
	}

	async sendFederatedMessage(localUser: LocalUserRef, conversationId: string, body: string, clientMessageId?: string) {
		const trimmed = body.trim();
		if (!trimmed || trimmed.length > 4000) {
			throw new BadRequest("Message must be between 1 and 4000 characters.");
		}
		const member = await this.dataSource.getRepository(ChatMember).findOneBy({ conversationId, userId: localUser.id });
		if (!member) throw new NotFound("Conversation not found.");

		const remoteMembers = await this.dataSource.getRepository(ChatRemoteMember).findBy({ conversationId });
		if (remoteMembers.length === 0) {
			throw new BadRequest("Conversation has no federated recipients.");
		}

		const conv = await this.dataSource.getRepository(ChatConversation).findOneBy({ id: conversationId });
		if (!conv) throw new NotFound("Conversation not found.");

		const originMessageId = clientMessageId?.trim() || randomUUID();
		const msgRepo = this.dataSource.getRepository(ChatMessage);
		const duplicate = await msgRepo.findOneBy({ conversationId, originMessageId });
		if (duplicate) {
			return {
				id: duplicate.id,
				conversationId,
				body: duplicate.body,
				deliveryStatus: duplicate.deliveryStatus,
				createdAt: duplicate.createdAt.toISOString(),
				deduplicated: true,
			};
		}

		const message = await msgRepo.save(
			msgRepo.create({
				id: randomUUID(),
				conversationId,
				userId: localUser.id,
				kind: "text",
				body: trimmed,
				encrypted: false,
				originUserId: localUser.id,
				originMessageId,
				deliveryStatus: "pending",
			}),
		);
		await this.dataSource.getRepository(ChatConversation).update({ id: conversationId }, { lastMessageAt: new Date() });

		const outboxRepo = this.dataSource.getRepository(ChatFederatedOutbox);
		for (const rm of remoteMembers) {
			if (await this.userFederation.isBlockedBetweenLocalAndRemote(localUser.id, rm.buddyServerId, rm.remoteUserId)) {
				throw new Forbidden("Cannot send message to a blocked user.");
			}
			const outbox = await outboxRepo.save(
				outboxRepo.create({
					targetBuddyServerId: rm.buddyServerId,
					conversationId,
					messageId: message.id,
					eventType: "dm.message",
					idempotencyKey: `msg:${originMessageId}:${rm.remoteUserId}`,
					payload: {
						type: "dm.message",
						conversationId: conv.federationConversationId ?? conv.id,
						targetUserId: rm.remoteUserId,
						messageId: originMessageId,
						body: trimmed,
						createdAt: message.createdAt.toISOString(),
						actor: {
							userId: localUser.id,
							username: localUser.username,
							displayName: localUser.displayName,
						},
					},
					attempts: 0,
					nextRetryAt: new Date(),
					status: "pending",
				}),
			);
			await this.deliverOutboxItem(outbox);
		}

		const refreshed = await msgRepo.findOneByOrFail({ id: message.id });
		return {
			id: refreshed.id,
			conversationId,
			body: refreshed.body,
			deliveryStatus: refreshed.deliveryStatus,
			createdAt: refreshed.createdAt.toISOString(),
		};
	}

	async handleIncomingChatEvent(buddy: BuddyServer, actor: BuddyActorClaims, event: IncomingFederatedChatEvent) {
		await this.requireMessagingPermission(buddy);
		const target = await this.dataSource.getRepository(User).findOneBy({ id: event.targetUserId });
		if (!target || target.disabledAt) {
			throw new NotFound("Recipient user not found.");
		}
		if (await this.userFederation.isBlockedBetweenLocalAndRemote(target.id, buddy.id, actor.sub)) {
			throw new Forbidden("Recipient has blocked this sender.");
		}

		const conv = await this.findOrCreateFederatedDirectConversation(
			target.id,
			buddy,
			{
				remoteUserId: actor.sub,
				username: actor.username,
				displayName: actor.displayName,
				avatarUrl: `/social/federation/users/${buddy.id}/${actor.sub}/avatar`,
			},
			event.conversationId,
		);

		if (event.type === "dm.read") {
			await this.dataSource.getRepository(ChatRemoteMember).update(
				{ conversationId: conv.id, buddyServerId: buddy.id, remoteUserId: actor.sub },
				{ lastReadAt: new Date() },
			);
			return { ok: true };
		}

		const body = (event.body ?? "").trim();
		if (!body || !event.messageId) {
			throw new BadRequest("Invalid federated message payload.");
		}

		const msgRepo = this.dataSource.getRepository(ChatMessage);
		const existing = await msgRepo.findOneBy({ conversationId: conv.id, originMessageId: event.messageId });
		if (existing) {
			return { ok: true, deduplicated: true, messageId: existing.id };
		}

		const saved = await msgRepo.save(
			msgRepo.create({
				id: randomUUID(),
				conversationId: conv.id,
				userId: null,
				kind: "text",
				body,
				encrypted: false,
				originBuddyServerId: buddy.id,
				originUserId: actor.sub,
				originMessageId: event.messageId,
				deliveryStatus: "delivered",
			}),
		);
		await this.dataSource.getRepository(ChatConversation).update({ id: conv.id }, { lastMessageAt: new Date() });

		this.chatService.emitFederatedEvent([target.id], {
			type: "message",
			conversationId: conv.id,
			message: {
				id: saved.id,
				conversationId: conv.id,
				kind: "text",
				body: saved.body,
				encrypted: false,
				sequence: saved.sequence,
				createdAt: saved.createdAt.toISOString(),
				sender: {
					id: `${buddy.id}:${actor.sub}`,
					username: `${actor.username}@${buddy.name}`,
					displayName: actor.displayName || actor.username,
					avatarUrl: `/social/federation/users/${buddy.id}/${actor.sub}/avatar`,
				},
			},
		});

		await this.notifications.send(
			{
				kind: "message",
				title: actor.displayName || actor.username,
				body: body.slice(0, 120),
				url: `/chat/${conv.id}`,
			},
			[target.id],
		);
		return { ok: true, messageId: saved.id };
	}

	async deliverOutboxItem(item: ChatFederatedOutbox): Promise<boolean> {
		const outboxRepo = this.dataSource.getRepository(ChatFederatedOutbox);
		const msgRepo = this.dataSource.getRepository(ChatMessage);
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: item.targetBuddyServerId });
		if (!buddy || buddy.status !== "connected") {
			return this.scheduleRetry(outboxRepo, msgRepo, item, "Target Buddy server is not connected.");
		}
		const actor = item.payload.actor as { userId: string; username: string; displayName?: string | null } | undefined;
		if (!actor) {
			item.status = "failed";
			item.lastError = "Missing actor metadata in outbox.";
			await outboxRepo.save(item);
			return false;
		}
		try {
			const res = await this.httpClient.postJson<{ ok?: boolean; message?: string }>(
				buddy.advertisedEndpoint,
				"/api/federation/v1/chat/events",
				{
					type: item.payload.type,
					conversationId: item.payload.conversationId,
					targetUserId: item.payload.targetUserId,
					messageId: item.payload.messageId,
					body: item.payload.body,
					createdAt: item.payload.createdAt,
				},
				{ signed: true, actor },
			);
			if (res.status >= 200 && res.status < 300) {
				item.status = "delivered";
				item.lastError = null;
				await outboxRepo.save(item);
				if (item.messageId) {
					await msgRepo.update({ id: item.messageId }, { deliveryStatus: "delivered" });
				}
				return true;
			}
			if (res.status === 403 || res.status === 404 || res.status === 400) {
				item.status = "failed";
				item.lastError = res.data?.message || `Rejected (${res.status})`;
				await outboxRepo.save(item);
				if (item.messageId) {
					await msgRepo.update({ id: item.messageId }, { deliveryStatus: "failed" });
				}
				return false;
			}
			return this.scheduleRetry(outboxRepo, msgRepo, item, res.data?.message || `HTTP ${res.status}`);
		} catch (error) {
			return this.scheduleRetry(outboxRepo, msgRepo, item, error instanceof Error ? error.message : String(error));
		}
	}

	private async scheduleRetry(
		outboxRepo: ReturnType<DataSource["getRepository"]>,
		msgRepo: ReturnType<DataSource["getRepository"]>,
		item: ChatFederatedOutbox,
		errorMsg: string,
	): Promise<false> {
		item.attempts += 1;
		item.lastError = errorMsg.slice(0, 500);
		if (item.attempts >= OUTBOX_MAX_ATTEMPTS) {
			item.status = "failed";
			await outboxRepo.save(item);
			if (item.messageId) {
				await msgRepo.update({ id: item.messageId }, { deliveryStatus: "failed" });
			}
		} else {
			const delayMs = OUTBOX_BACKOFF_MS[Math.min(item.attempts - 1, OUTBOX_BACKOFF_MS.length - 1)];
			item.nextRetryAt = new Date(Date.now() + delayMs);
			await outboxRepo.save(item);
		}
		return false;
	}

	async processPendingOutbox(limit = 50): Promise<number> {
		const pending = await this.dataSource.getRepository(ChatFederatedOutbox).find({
			where: { status: "pending", nextRetryAt: LessThanOrEqual(new Date()) },
			order: { nextRetryAt: "ASC" },
			take: limit,
		});
		let delivered = 0;
		for (const item of pending) {
			if (await this.deliverOutboxItem(item)) delivered += 1;
		}
		return delivered;
	}

	// --- Federated Voice & Video Calls ---

	async sendFederatedCallSignal(localUser: LocalUserRef, buddyServerId: string, remoteUserId: string, conversationId: string, callId: string, payload: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");
		if (await this.userFederation.isBlockedBetweenLocalAndRemote(localUser.id, buddy.id, remoteUserId)) {
			throw new Forbidden("Cannot call a blocked user.");
		}
		const conv = await this.dataSource.getRepository(ChatConversation).findOneBy({ id: conversationId });
		const res = await this.httpClient.postJson<{ ok?: boolean; message?: string }>(
			buddy.advertisedEndpoint,
			"/api/federation/v1/calls/signal",
			{
				conversationId: conv?.federationConversationId ?? conversationId,
				targetUserId: remoteUserId,
				callId,
				payload,
			},
			{ signed: true, actor: { userId: localUser.id, username: localUser.username, displayName: localUser.displayName } },
		);
		if (res.status < 200 || res.status >= 300) {
			throw new BadRequest(res.data?.message || `Remote call signal rejected (${res.status}).`);
		}
		return { ok: true };
	}

	async handleIncomingCallSignal(buddy: BuddyServer, actor: BuddyActorClaims, input: IncomingFederatedCallSignal) {
		await this.requireCallsPermission(buddy);
		if (!(await this.callService.isEnabled())) {
			throw new Forbidden("Calls are disabled on this server.");
		}
		const target = await this.dataSource.getRepository(User).findOneBy({ id: input.targetUserId });
		if (!target || target.disabledAt) {
			throw new NotFound("Recipient user not found.");
		}
		if (await this.userFederation.isBlockedBetweenLocalAndRemote(target.id, buddy.id, actor.sub)) {
			throw new Forbidden("Recipient has blocked this caller.");
		}
		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId: target.id,
			eventType: "call.signal",
			details: { fromRemoteUserId: actor.sub, callId: input.callId },
		});
		this.callService.enqueueSignal([target.id], {
			callId: input.callId,
			conversationId: input.conversationId,
			from: `${buddy.id}:${actor.sub}`,
			payload: input.payload,
		});
		return { ok: true };
	}

	async getFederatedIceConfig(buddy: BuddyServer, actor: BuddyActorClaims) {
		await this.requireCallsPermission(buddy);
		const ice = await this.callService.iceConfig(`${buddy.remoteServerId}:${actor.sub}`);
		return {
			...ice,
			federatedReady: ice.iceServers.some((s) => {
				const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
				return urls.some((u) => u.startsWith("turn:") || u.startsWith("turns:") || u.startsWith("stun:"));
			}),
		};
	}
}
