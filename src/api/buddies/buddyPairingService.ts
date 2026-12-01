import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Conflict, Forbidden, NotFound, Unauthorized } from "@tsed/exceptions";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyInvitation } from "../../entities/buddyInvitation.entity.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { buildCanonicalRequestString, computeKeyFingerprint, decodeInviteBundle, encodeInviteBundle, generateInviteToken, hashInviteToken, isTimestampWithinSkew, verifyEd25519, verifyIdentityDocument } from "./buddyCrypto.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import { BuddyIdentityService, normalizeEndpointUrl } from "./buddyIdentityService.js";
import { BuddyReplayService } from "./buddyReplayService.js";
import type { BuddyInvitationDto, BuddyInviteBundle, BuddyPairConfirmPayload, BuddyPairRequestPayload, SignedIdentityDocument } from "./buddyTypes.js";

export interface CreateBuddyInvitationInput {
	label?: string | null;
	expiresInHours?: number;
	maxUses?: number;
}

export interface AcceptBuddyInvitationInput {
	inviteUri?: string;
	endpoint?: string;
	token?: string;
	expectedFingerprint?: string;
}

@Injectable()
export class BuddyPairingService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly identityService: BuddyIdentityService,
		private readonly httpClient: BuddyHttpClient,
		private readonly auditService: BuddyAuditService,
		private readonly replayService: BuddyReplayService,
	) {}

	private toInvitationDto(row: BuddyInvitation): BuddyInvitationDto {
		const now = Date.now();
		let status: BuddyInvitationDto["status"] = "active";
		if (row.revokedAt) {
			status = "revoked";
		} else if (row.expiresAt.getTime() <= now) {
			status = "expired";
		} else if (row.usesCount >= row.maxUses) {
			status = "exhausted";
		}
		return {
			id: row.id,
			label: row.label,
			createdByUserId: row.createdByUserId,
			expiresAt: row.expiresAt.toISOString(),
			maxUses: row.maxUses,
			usesCount: row.usesCount,
			revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
			status,
			createdAt: row.createdAt.toISOString(),
		};
	}

	async listInvitations(): Promise<BuddyInvitationDto[]> {
		const rows = await this.dataSource.getRepository(BuddyInvitation).find({
			order: { createdAt: "DESC" },
		});
		return rows.map((row) => this.toInvitationDto(row));
	}

	async createInvitation(actorUserId: string, input: CreateBuddyInvitationInput = {}): Promise<{ invitation: BuddyInvitationDto; inviteUri: string; bundle: BuddyInviteBundle }> {
		const identity = await this.identityService.getLocalIdentity();
		if (!identity.advertisedEndpoint) {
			throw new BadRequest("Configure this server's Advertised Endpoint before generating Buddy invitations.");
		}

		const expiresInHours = Math.min(Math.max(input.expiresInHours ?? 24, 1), 24 * 30);
		const maxUses = Math.min(Math.max(input.maxUses ?? 1, 1), 100);
		const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000);
		const rawToken = generateInviteToken();
		const tokenHash = hashInviteToken(rawToken);

		const repo = this.dataSource.getRepository(BuddyInvitation);
		const row = repo.create({
			id: randomUUID(),
			tokenHash,
			label: input.label?.trim() || null,
			createdByUserId: actorUserId,
			expiresAt,
			maxUses,
			usesCount: 0,
			revokedAt: null,
		});
		await repo.save(row);

		const bundle: BuddyInviteBundle = {
			v: 1,
			endpoint: identity.advertisedEndpoint,
			serverId: identity.serverId,
			serverName: identity.name,
			keyFingerprint: identity.keyFingerprint,
			token: rawToken,
			expiresAt: expiresAt.toISOString(),
		};

		await this.auditService.record({
			actorUserId,
			eventType: "invitation.created",
			details: { invitationId: row.id, label: row.label, maxUses, expiresAt: bundle.expiresAt },
		});

		return {
			invitation: this.toInvitationDto(row),
			inviteUri: encodeInviteBundle(bundle),
			bundle,
		};
	}

	async revokeInvitation(actorUserId: string, invitationId: string): Promise<BuddyInvitationDto> {
		const repo = this.dataSource.getRepository(BuddyInvitation);
		const row = await repo.findOneBy({ id: invitationId });
		if (!row) {
			throw new NotFound("Buddy invitation not found.");
		}
		if (!row.revokedAt) {
			row.revokedAt = new Date();
			await repo.save(row);
			await this.auditService.record({
				actorUserId,
				eventType: "invitation.revoked",
				details: { invitationId: row.id, label: row.label },
			});
		}
		return this.toInvitationDto(row);
	}

	/**
	 * Admin B initiates pairing with Server A using a `flixer-buddy://` URI (or manual endpoint + token).
	 */
	async acceptInvitation(actorUserId: string, input: AcceptBuddyInvitationInput): Promise<{ buddyId: string; status: string; remoteServerName: string }> {
		let endpoint: string;
		let token: string;
		let expectedFingerprint = input.expectedFingerprint?.trim() || null;
		let expectedServerId: string | null = null;

		const policy = await this.identityService.getNetworkPolicy();
		if (input.inviteUri?.trim()) {
			const bundle = decodeInviteBundle(input.inviteUri);
			if (!bundle) {
				throw new BadRequest("Invalid Buddy invitation URI.");
			}
			endpoint = normalizeEndpointUrl(bundle.endpoint, policy.allowInsecureHttp);
			token = bundle.token;
			expectedFingerprint = bundle.keyFingerprint;
			expectedServerId = bundle.serverId;
		} else if (input.endpoint?.trim() && input.token?.trim()) {
			endpoint = normalizeEndpointUrl(input.endpoint, policy.allowInsecureHttp);
			token = input.token.trim();
		} else {
			throw new BadRequest("Provide either a Buddy invitation URI or both endpoint and token.");
		}

		const localIdentity = await this.identityService.getSignedIdentityDocument();
		if (!localIdentity.advertisedEndpoint) {
			throw new BadRequest("Configure this server's Advertised Endpoint before pairing with a Buddy.");
		}

		const remoteIdentityRes = await this.httpClient.getJson<SignedIdentityDocument>(endpoint, "/api/federation/v1/identity", { signed: false });
		if (remoteIdentityRes.status < 200 || remoteIdentityRes.status >= 300 || !remoteIdentityRes.data) {
			throw new BadRequest(`Failed to fetch remote server identity (status ${remoteIdentityRes.status}).`);
		}

		const remoteIdentity = remoteIdentityRes.data;
		if (!verifyIdentityDocument(remoteIdentity)) {
			throw new BadRequest("Remote server identity signature verification failed.");
		}
		if (remoteIdentity.serverId === localIdentity.serverId) {
			throw new BadRequest("Cannot pair a Flixer server with itself.");
		}
		if (expectedServerId && remoteIdentity.serverId !== expectedServerId) {
			throw new BadRequest("Remote server ID does not match the invitation.");
		}
		if (expectedFingerprint && remoteIdentity.keyFingerprint !== expectedFingerprint) {
			throw new BadRequest("Remote server public key fingerprint does not match the invitation.");
		}

		const payload: BuddyPairRequestPayload = {
			inviteToken: token,
			identity: localIdentity,
		};
		const pairRes = await this.httpClient.postJson<{ status?: string; message?: string }>(endpoint, "/api/federation/v1/pair/request", payload, { signed: true });
		if (pairRes.status < 200 || pairRes.status >= 300) {
			const detail = pairRes.data?.message ? `: ${pairRes.data.message}` : "";
			throw new BadRequest(`Remote server rejected pairing request (status ${pairRes.status})${detail}`);
		}

		const buddy = await this.upsertBuddyServer(remoteIdentity, endpoint, "pending_remote");

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: remoteIdentity.serverId,
			actorUserId,
			eventType: "pairing.requested",
			details: { direction: "outbound", endpoint, remoteName: remoteIdentity.name },
		});

		return {
			buddyId: buddy.id,
			status: buddy.status,
			remoteServerName: buddy.name,
		};
	}

	/**
	 * Handles an incoming `POST /api/federation/v1/pair/request` from Server B.
	 * Verifies the invite token, B's self-signed identity, and the request signature,
	 * then records B as `pending_approval` (explicit admin acceptance required).
	 */
	async handleIncomingPairRequest(
		headers: { serverId: string; timestamp: string; nonce: string; signature: string },
		rawBody: string | Buffer,
		payload: BuddyPairRequestPayload,
	): Promise<{ status: "pending_approval"; serverId: string }> {
		if (!payload?.inviteToken || !payload?.identity) {
			throw new BadRequest("Missing inviteToken or identity.");
		}
		if (!verifyIdentityDocument(payload.identity)) {
			throw new Unauthorized("Invalid remote server identity signature.");
		}
		if (payload.identity.serverId !== headers.serverId) {
			throw new Unauthorized("Header server ID does not match identity payload.");
		}
		if (!isTimestampWithinSkew(headers.timestamp)) {
			throw new Unauthorized("Pairing request timestamp is outside the allowed skew window.");
		}
		const freshNonce = await this.replayService.consumeNonce(headers.serverId, headers.nonce);
		if (!freshNonce) {
			throw new Unauthorized("Pairing request nonce has already been used.");
		}

		const canonical = buildCanonicalRequestString("POST", "/api/federation/v1/pair/request", headers.timestamp, headers.nonce, rawBody);
		if (!verifyEd25519(payload.identity.publicKey, canonical, headers.signature)) {
			await this.auditService.record({
				remoteServerId: headers.serverId,
				eventType: "auth.failed",
				details: { reason: "invalid_pair_request_signature" },
			});
			throw new Unauthorized("Invalid pairing request signature.");
		}

		const localIdentity = await this.identityService.getLocalIdentity();
		if (payload.identity.serverId === localIdentity.serverId) {
			throw new BadRequest("Cannot pair a server with itself.");
		}
		if (!payload.identity.advertisedEndpoint) {
			throw new BadRequest("Remote server must advertise an endpoint.");
		}
		const policy = await this.identityService.getNetworkPolicy();
		const remoteEndpoint = normalizeEndpointUrl(payload.identity.advertisedEndpoint, policy.allowInsecureHttp);

		const tokenHash = hashInviteToken(payload.inviteToken);
		const inviteRepo = this.dataSource.getRepository(BuddyInvitation);
		const invite = await inviteRepo.findOneBy({ tokenHash });
		if (!invite) {
			throw new Unauthorized("Invalid Buddy invitation token.");
		}
		if (invite.revokedAt) {
			throw new Forbidden("Buddy invitation has been revoked.");
		}
		if (invite.expiresAt.getTime() <= Date.now()) {
			throw new Forbidden("Buddy invitation has expired.");
		}
		if (invite.usesCount >= invite.maxUses) {
			throw new Forbidden("Buddy invitation has reached its maximum usage limit.");
		}

		const existing = await this.dataSource.getRepository(BuddyServer).findOneBy({ remoteServerId: payload.identity.serverId });
		if (existing && existing.status === "revoked") {
			throw new Forbidden("This Buddy server has been revoked and cannot pair until removed by an administrator.");
		}
		if (existing && existing.status === "connected") {
			throw new Conflict("This Buddy server is already connected.");
		}

		// Atomically increment invite usage so concurrent replicas cannot exceed maxUses.
		const updateRes = await inviteRepo
			.createQueryBuilder()
			.update(BuddyInvitation)
			.set({ usesCount: () => "uses_count + 1" })
			.where("id = :id AND revoked_at IS NULL AND uses_count < max_uses", { id: invite.id })
			.execute();
		if ((updateRes.affected ?? 0) === 0) {
			throw new Forbidden("Buddy invitation is no longer available.");
		}

		const buddy = await this.upsertBuddyServer(payload.identity, remoteEndpoint, "pending_approval");

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: payload.identity.serverId,
			eventType: "pairing.requested",
			details: { direction: "inbound", invitationId: invite.id, remoteName: payload.identity.name },
		});

		return { status: "pending_approval", serverId: localIdentity.serverId };
	}

	/** Admin A explicitly accepts a `pending_approval` Buddy and notifies Server B. */
	async acceptPendingBuddy(actorUserId: string, buddyId: string): Promise<BuddyServer> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		if (buddy.status !== "pending_approval") {
			throw new BadRequest(`Buddy server is ${buddy.status}, not pending approval.`);
		}

		const localIdentity = await this.identityService.getSignedIdentityDocument();
		const confirmPayload: BuddyPairConfirmPayload = { identity: localIdentity };
		const res = await this.httpClient.postJson<{ status?: string; message?: string }>(buddy.advertisedEndpoint, "/api/federation/v1/pair/confirm", confirmPayload, { signed: true });
		if (res.status < 200 || res.status >= 300) {
			const detail = res.data?.message ? `: ${res.data.message}` : "";
			throw new BadRequest(`Failed to confirm pairing with remote server (status ${res.status})${detail}`);
		}

		buddy.status = "connected";
		buddy.lastSeenAt = new Date();
		buddy.lastError = null;
		buddy.consecutiveFailures = 0;
		await repo.save(buddy);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "pairing.accepted",
			details: { remoteName: buddy.name },
		});

		return buddy;
	}

	/** Admin A rejects a `pending_approval` Buddy request. */
	async rejectPendingBuddy(actorUserId: string, buddyId: string): Promise<void> {
		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ id: buddyId });
		if (!buddy) {
			throw new NotFound("Buddy server not found.");
		}
		if (buddy.status !== "pending_approval") {
			throw new BadRequest(`Buddy server is ${buddy.status}, not pending approval.`);
		}

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			actorUserId,
			eventType: "pairing.rejected",
			details: { remoteName: buddy.name },
		});
		await repo.delete({ id: buddy.id });
	}

	/** Server B handles `POST /api/federation/v1/pair/confirm` from Server A. */
	async handleIncomingPairConfirm(
		headers: { serverId: string; timestamp: string; nonce: string; signature: string },
		rawBody: string | Buffer,
		payload: BuddyPairConfirmPayload,
	): Promise<{ status: "connected" }> {
		if (!payload?.identity || !verifyIdentityDocument(payload.identity)) {
			throw new Unauthorized("Invalid remote server identity signature.");
		}
		if (payload.identity.serverId !== headers.serverId) {
			throw new Unauthorized("Header server ID does not match identity payload.");
		}
		if (!isTimestampWithinSkew(headers.timestamp)) {
			throw new Unauthorized("Confirmation timestamp is outside allowed clock skew.");
		}
		const freshNonce = await this.replayService.consumeNonce(headers.serverId, headers.nonce);
		if (!freshNonce) {
			throw new Unauthorized("Confirmation nonce has already been used.");
		}

		const repo = this.dataSource.getRepository(BuddyServer);
		const buddy = await repo.findOneBy({ remoteServerId: headers.serverId });
		if (!buddy || buddy.status !== "pending_remote") {
			throw new Forbidden("No pending outbound pairing found for this server.");
		}

		const canonical = buildCanonicalRequestString("POST", "/api/federation/v1/pair/confirm", headers.timestamp, headers.nonce, rawBody);
		if (!verifyEd25519(buddy.publicKey, canonical, headers.signature)) {
			throw new Unauthorized("Invalid pairing confirmation signature.");
		}

		buddy.status = "connected";
		buddy.name = payload.identity.name;
		buddy.version = payload.identity.version;
		buddy.capabilities = payload.identity.capabilities;
		buddy.lastSeenAt = new Date();
		buddy.lastError = null;
		await repo.save(buddy);

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			eventType: "pairing.accepted",
			details: { direction: "confirmed_by_remote", remoteName: buddy.name },
		});

		return { status: "connected" };
	}

	private async upsertBuddyServer(identity: SignedIdentityDocument, endpoint: string, status: BuddyServer["status"]): Promise<BuddyServer> {
		const serverRepo = this.dataSource.getRepository(BuddyServer);
		const permRepo = this.dataSource.getRepository(BuddyPermission);

		let buddy = await serverRepo.findOneBy({ remoteServerId: identity.serverId });
		if (!buddy) {
			buddy = serverRepo.create({
				id: randomUUID(),
				remoteServerId: identity.serverId,
				name: identity.name,
				advertisedEndpoint: endpoint,
				publicKey: identity.publicKey,
				keyFingerprint: computeKeyFingerprint(identity.publicKey),
				version: identity.version,
				capabilities: identity.capabilities,
				status,
				lastSeenAt: new Date(),
				lastError: null,
				consecutiveFailures: 0,
				nextRetryAt: null,
			});
			await serverRepo.save(buddy);

			await permRepo
				.createQueryBuilder()
				.insert()
				.into(BuddyPermission)
				.values({
					buddyServerId: buddy.id,
					sharingEnabled: false,
					allowCatalogueVisibility: false,
					allowRemotePlayback: false,
					allowTranscoding: false,
					maxConcurrentStreams: null,
					sharedLibraryIds: [],
				})
				.orIgnore()
				.execute();
		} else {
			buddy.name = identity.name;
			buddy.advertisedEndpoint = endpoint;
			buddy.publicKey = identity.publicKey;
			buddy.keyFingerprint = computeKeyFingerprint(identity.publicKey);
			buddy.version = identity.version;
			buddy.capabilities = identity.capabilities;
			buddy.status = status;
			buddy.lastSeenAt = new Date();
			buddy.lastError = null;
			buddy.consecutiveFailures = 0;
			buddy.nextRetryAt = null;
			await serverRepo.save(buddy);
		}
		return buddy;
	}
}
