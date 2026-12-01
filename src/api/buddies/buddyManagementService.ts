import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { DataSource, In, LessThanOrEqual } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { MediaLibrary } from "../../entities/mediaLibrary.entity.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { verifyIdentityDocument } from "./buddyCrypto.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import { DEFAULT_METADATA_SYNC_POLICY, type BuddyMetadataSyncPolicy, type BuddyPermissionDto, type BuddyPingResponse, type BuddyServerDto, type SignedIdentityDocument } from "./buddyTypes.js";

export interface UpdateBuddyPermissionsInput {
	sharingEnabled?: boolean;
	allowCatalogueVisibility?: boolean;
	allowRemotePlayback?: boolean;
	allowTranscoding?: boolean;
	maxConcurrentStreams?: number | null;
	sharedLibraryIds?: string[];
	allowUserFederation?: boolean;
	allowMessaging?: boolean;
	allowWatchParties?: boolean;
	allowCalls?: boolean;
	allowFederatedPayments?: boolean;
	allowMetadataSync?: boolean;
	metadataSyncPolicy?: Partial<BuddyMetadataSyncPolicy>;
	allowMediaDiscovery?: boolean;
	allowMediaTransfer?: boolean;
	mediaTransferApproval?: "auto" | "approval_required";
	transferLibraryIds?: string[];
}

@Injectable()
export class BuddyManagementService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
	) {}

	private toPermissionDto(perm: BuddyPermission | null): BuddyPermissionDto {
		if (!perm) {
			return {
				sharingEnabled: false,
				allowCatalogueVisibility: false,
				allowRemotePlayback: false,
				allowTranscoding: false,
				maxConcurrentStreams: null,
				sharedLibraryIds: [],
				allowUserFederation: false,
				allowMessaging: false,
				allowWatchParties: false,
				allowCalls: false,
				allowFederatedPayments: false,
				allowMetadataSync: false,
				metadataSyncPolicy: { ...DEFAULT_METADATA_SYNC_POLICY },
				allowMediaDiscovery: false,
				allowMediaTransfer: false,
				mediaTransferApproval: "approval_required",
				transferLibraryIds: [],
				updatedAt: new Date(0).toISOString(),
			};
		}
		return {
			sharingEnabled: perm.sharingEnabled,
			allowCatalogueVisibility: perm.allowCatalogueVisibility,
			allowRemotePlayback: perm.allowRemotePlayback,
			allowTranscoding: perm.allowTranscoding,
			maxConcurrentStreams: perm.maxConcurrentStreams,
			sharedLibraryIds: perm.sharedLibraryIds ?? [],
			allowUserFederation: perm.allowUserFederation ?? false,
			allowMessaging: perm.allowMessaging ?? false,
			allowWatchParties: perm.allowWatchParties ?? false,
			allowCalls: perm.allowCalls ?? false,
			allowFederatedPayments: perm.allowFederatedPayments ?? false,
			allowMetadataSync: perm.allowMetadataSync ?? false,
			metadataSyncPolicy: { ...DEFAULT_METADATA_SYNC_POLICY, ...(perm.metadataSyncPolicy ?? {}) },
			allowMediaDiscovery: perm.allowMediaDiscovery ?? false,
			allowMediaTransfer: perm.allowMediaTransfer ?? false,
			mediaTransferApproval: perm.mediaTransferApproval ?? "approval_required",
			transferLibraryIds: perm.transferLibraryIds ?? [],
			updatedAt: perm.updatedAt.toISOString(),
		};
	}

	private toServerDto(buddy: BuddyServer, perm: BuddyPermission | null): BuddyServerDto {
		return {
			id: buddy.id,
			remoteServerId: buddy.remoteServerId,
			name: buddy.name,
			advertisedEndpoint: buddy.advertisedEndpoint,
			publicKey: buddy.publicKey,
			keyFingerprint: buddy.keyFingerprint,
			version: buddy.version,
			capabilities: buddy.capabilities,
			status: buddy.status,
			lastSeenAt: buddy.lastSeenAt ? buddy.lastSeenAt.toISOString() : null,
			lastError: buddy.lastError,
			consecutiveFailures: buddy.consecutiveFailures,
			nextRetryAt: buddy.nextRetryAt ? buddy.nextRetryAt.toISOString() : null,
			createdAt: buddy.createdAt.toISOString(),
			updatedAt: buddy.updatedAt.toISOString(),
			permissions: this.toPermissionDto(perm),
		};
	}

	async listBuddies(): Promise<BuddyServerDto[]> {
		const servers = await this.dataSource.getRepository(BuddyServer).find({
			order: { createdAt: "DESC" },
		});
		if (servers.length === 0) {
			return [];
		}
		const perms = await this.dataSource.getRepository(BuddyPermission).findBy({
			buddyServerId: In(servers.map((s) => s.id)),
		});
		const permMap = new Map(perms.map((p) => [p.buddyServerId, p]));
		return servers.map((s) => this.toServerDto(s, permMap.get(s.id) ?? null));
	}

	async getBuddy(buddyId: string): Promise<BuddyServerDto> {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		return this.toServerDto(buddy, perm);
	}

	async pingBuddy(buddyId: string): Promise<BuddyServerDto> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		if (buddy.status !== "connected") {
			throw new BadRequest(`Cannot ping Buddy server in status '${buddy.status}'.`);
		}

		try {
			const res = await this.httpClient.postJson<BuddyPingResponse>(buddy.advertisedEndpoint, "/api/federation/v1/ping", {}, { signed: true });
			if (res.status < 200 || res.status >= 300 || !res.data?.ok) {
				throw new Error(`Unexpected ping response status ${res.status}`);
			}
			buddy.name = res.data.name || buddy.name;
			buddy.version = res.data.version || buddy.version;
			buddy.capabilities = Array.isArray(res.data.capabilities) ? res.data.capabilities : buddy.capabilities;
			buddy.lastSeenAt = new Date();
			buddy.lastError = null;
			buddy.consecutiveFailures = 0;
			buddy.nextRetryAt = null;
			await repo.save(buddy);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			buddy.consecutiveFailures += 1;
			buddy.lastError = message;
			const backoffMinutes = Math.min(60, Math.pow(2, Math.min(buddy.consecutiveFailures, 6)));
			buddy.nextRetryAt = new Date(Date.now() + backoffMinutes * 60 * 1000);
			await repo.save(buddy);
		}

		return this.getBuddy(buddy.id);
	}

	async refreshBuddyInfo(buddyId: string): Promise<BuddyServerDto> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}

		const res = await this.httpClient.getJson<SignedIdentityDocument>(buddy.advertisedEndpoint, "/api/federation/v1/identity", { signed: false });
		if (res.status < 200 || res.status >= 300 || !res.data) {
			throw new BadRequest(`Failed to refresh Buddy identity (status ${res.status}).`);
		}
		if (!verifyIdentityDocument(res.data)) {
			throw new BadRequest("Remote Buddy identity signature verification failed.");
		}
		if (res.data.serverId !== buddy.remoteServerId || res.data.publicKey !== buddy.publicKey) {
			throw new BadRequest("Remote Buddy server identity or public key does not match pinned trust record.");
		}

		buddy.name = res.data.name;
		buddy.version = res.data.version;
		buddy.capabilities = res.data.capabilities;
		if (res.data.advertisedEndpoint) {
			buddy.advertisedEndpoint = res.data.advertisedEndpoint;
		}
		buddy.lastSeenAt = new Date();
		buddy.lastError = null;
		await repo.save(buddy);
		return this.getBuddy(buddy.id);
	}

	async updatePermissions(actorUserId: string, buddyId: string, input: UpdateBuddyPermissionsInput): Promise<BuddyServerDto> {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}

		const permRepo = this.dataSource.getRepository(BuddyPermission);
		let perm = await permRepo.findOneBy({ buddyServerId: buddy.id });
		if (!perm) {
			perm = permRepo.create({
				buddyServerId: buddy.id,
				sharingEnabled: false,
				allowCatalogueVisibility: false,
				allowRemotePlayback: false,
				allowTranscoding: false,
				maxConcurrentStreams: null,
				sharedLibraryIds: [],
			});
		}

		if (typeof input.sharingEnabled === "boolean") perm.sharingEnabled = input.sharingEnabled;
		if (typeof input.allowCatalogueVisibility === "boolean") perm.allowCatalogueVisibility = input.allowCatalogueVisibility;
		if (typeof input.allowRemotePlayback === "boolean") perm.allowRemotePlayback = input.allowRemotePlayback;
		if (typeof input.allowTranscoding === "boolean") perm.allowTranscoding = input.allowTranscoding;
		if (input.maxConcurrentStreams !== undefined) {
			perm.maxConcurrentStreams = input.maxConcurrentStreams === null ? null : Math.max(1, Math.min(100, Math.floor(input.maxConcurrentStreams)));
		}
		if (Array.isArray(input.sharedLibraryIds)) {
			const validLibraries = input.sharedLibraryIds.length > 0 ? await this.dataSource.getRepository(MediaLibrary).findBy({ id: In(input.sharedLibraryIds) }) : [];
			perm.sharedLibraryIds = validLibraries.map((lib) => lib.id);
		}
		if (typeof input.allowUserFederation === "boolean") perm.allowUserFederation = input.allowUserFederation;
		if (typeof input.allowMessaging === "boolean") perm.allowMessaging = input.allowMessaging;
		if (typeof input.allowWatchParties === "boolean") perm.allowWatchParties = input.allowWatchParties;
		if (typeof input.allowCalls === "boolean") perm.allowCalls = input.allowCalls;
		if (typeof input.allowFederatedPayments === "boolean") perm.allowFederatedPayments = input.allowFederatedPayments;
		if (typeof input.allowMetadataSync === "boolean") perm.allowMetadataSync = input.allowMetadataSync;
		if (input.metadataSyncPolicy && typeof input.metadataSyncPolicy === "object") {
			perm.metadataSyncPolicy = {
				...DEFAULT_METADATA_SYNC_POLICY,
				...(perm.metadataSyncPolicy ?? {}),
				...Object.fromEntries(
					Object.entries(input.metadataSyncPolicy).filter(([, v]) => typeof v === "boolean"),
				),
			};
		}
		if (typeof input.allowMediaDiscovery === "boolean") perm.allowMediaDiscovery = input.allowMediaDiscovery;
		if (typeof input.allowMediaTransfer === "boolean") perm.allowMediaTransfer = input.allowMediaTransfer;
		if (input.mediaTransferApproval === "auto" || input.mediaTransferApproval === "approval_required") {
			perm.mediaTransferApproval = input.mediaTransferApproval;
		}
		if (Array.isArray(input.transferLibraryIds)) {
			const validTransferLibs = input.transferLibraryIds.length > 0 ? await this.dataSource.getRepository(MediaLibrary).findBy({ id: In(input.transferLibraryIds) }) : [];
			perm.transferLibraryIds = validTransferLibs.map((lib) => lib.id);
		}

		await permRepo.save(perm);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "permissions.updated",
			details: {
				sharingEnabled: perm.sharingEnabled,
				allowCatalogueVisibility: perm.allowCatalogueVisibility,
				allowRemotePlayback: perm.allowRemotePlayback,
				allowTranscoding: perm.allowTranscoding,
				maxConcurrentStreams: perm.maxConcurrentStreams,
				sharedLibraryCount: perm.sharedLibraryIds.length,
				allowUserFederation: perm.allowUserFederation,
				allowMessaging: perm.allowMessaging,
				allowWatchParties: perm.allowWatchParties,
				allowCalls: perm.allowCalls,
				allowFederatedPayments: perm.allowFederatedPayments,
				allowMetadataSync: perm.allowMetadataSync,
				allowMediaDiscovery: perm.allowMediaDiscovery,
				allowMediaTransfer: perm.allowMediaTransfer,
				mediaTransferApproval: perm.mediaTransferApproval,
			},
		});

		return this.getBuddy(buddy.id);
	}

	async disconnectBuddy(actorUserId: string, buddyId: string): Promise<BuddyServerDto> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		buddy.status = "disconnected";
		await repo.save(buddy);

		// Best-effort notification to remote Buddy.
		await this.httpClient.postJson(buddy.advertisedEndpoint, "/api/federation/v1/disconnect", { reason: "disconnected" }, { signed: true }).catch(() => undefined);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "buddy.disconnected",
			details: { remoteName: buddy.name },
		});

		return this.getBuddy(buddy.id);
	}

	async revokeBuddy(actorUserId: string, buddyId: string): Promise<BuddyServerDto> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}

		// Best-effort notify before marking revoked locally, or notify signed.
		await this.httpClient.postJson(buddy.advertisedEndpoint, "/api/federation/v1/disconnect", { reason: "revoked" }, { signed: true }).catch(() => undefined);

		buddy.status = "revoked";
		await repo.save(buddy);

		// Also disable all sharing permissions on revocation.
		await this.dataSource.getRepository(BuddyPermission).update({ buddyServerId: buddy.id }, { sharingEnabled: false, allowCatalogueVisibility: false, allowRemotePlayback: false });

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "buddy.revoked",
			details: { remoteName: buddy.name },
		});

		return this.getBuddy(buddy.id);
	}

	async removeBuddy(actorUserId: string, buddyId: string): Promise<void> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		if (buddy.status === "connected") {
			throw new BadRequest("Disconnect or revoke a connected Buddy before removing it.");
		}

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "buddy.removed",
			details: { remoteName: buddy.name, previousStatus: buddy.status },
		});

		await repo.delete({ id: buddy.id });
	}

	async handleRemoteDisconnect(remoteServerId: string, reason?: string): Promise<void> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ remoteServerId });
		if (!buddy) {
			return;
		}
		buddy.status = reason === "revoked" ? "revoked" : "disconnected";
		await repo.save(buddy);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			eventType: reason === "revoked" ? "buddy.revoked" : "buddy.disconnected",
			details: { initiatedBy: "remote", remoteName: buddy.name },
		});
	}

	/** Periodic health check invoked by pg-boss for connected buddies whose retry window is due. */
	async checkDueBuddiesHealth(): Promise<{ checked: number }> {
		const now = new Date();
		const due = await this.dataSource.getRepository(BuddyServer).find({
			where: [
				{ status: "connected", nextRetryAt: LessThanOrEqual(now) },
			],
		});
		const neverRetried = await this.dataSource
			.getRepository(BuddyServer)
			.createQueryBuilder("b")
			.where("b.status = :status AND b.nextRetryAt IS NULL", { status: "connected" })
			.getMany();

		const targets = [...new Map([...due, ...neverRetried].map((b) => [b.id, b])).values()];
		for (const buddy of targets) {
			await this.pingBuddy(buddy.id).catch(() => undefined);
		}
		return { checked: targets.length };
	}
}
