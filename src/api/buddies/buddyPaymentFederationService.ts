import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound, PaymentRequired } from "@tsed/exceptions";
import { randomBytes } from "node:crypto";
import { DataSource, IsNull } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyPermission } from "../../entities/buddyPermission.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { FederatedCheckoutSession } from "../../entities/federatedCheckoutSession.entity.js";
import { FederatedEntitlement } from "../../entities/federatedEntitlement.entity.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { PaymentProduct } from "../../entities/paymentProduct.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";
import { EntitlementService } from "../payments/entitlementService.js";
import { PaymentConfigService } from "../payments/paymentConfigService.js";
import { scopeCovers } from "../payments/paymentTypes.js";
import { BuddyAuditService } from "./buddyAuditService.js";
import { hashInviteToken } from "./buddyCrypto.js";
import { BuddyHttpClient } from "./buddyHttpClient.js";
import { BuddyIdentityService } from "./buddyIdentityService.js";
import type { BuddyActorClaims } from "./buddyTypes.js";
import type { LocalUserRef } from "./buddyUserFederationService.js";

const CHECKOUT_TTL_MS = 15 * 60 * 1000;

@Injectable()
export class BuddyPaymentFederationService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly httpClient: BuddyHttpClient,
		private readonly identityService: BuddyIdentityService,
		private readonly auditService: BuddyAuditService,
		private readonly entitlements: EntitlementService,
		private readonly paymentConfig: PaymentConfigService,
	) {}

	async requirePaymentPermission(buddy: BuddyServer): Promise<BuddyPermission> {
		const perm = await this.dataSource.getRepository(BuddyPermission).findOneBy({ buddyServerId: buddy.id });
		if (!perm || !perm.sharingEnabled || !perm.allowFederatedPayments) {
			throw new Forbidden("Federated payments are not enabled for this Buddy server.");
		}
		return perm;
	}

	async listProductsForItem(itemId: string): Promise<PaymentProduct[]> {
		const contexts = await this.entitlements.contextsFor([itemId]);
		const context = contexts.get(itemId);
		if (!context) return [];
		const products = await this.dataSource.getRepository(PaymentProduct).find({
			where: { active: true },
			order: { sortOrder: "ASC" },
		});
		return products.filter((p) => scopeCovers(p.scope, context));
	}

	async hasHostEntitlement(buddyServerId: string, remoteUserId: string, itemId: string): Promise<boolean> {
		const now = new Date();
		const ents = await this.dataSource.getRepository(FederatedEntitlement).find({
			where: {
				ownerRole: "host",
				buddyServerId,
				remoteUserId,
				mediaItemId: itemId,
				revokedAt: IsNull(),
			},
		});
		return ents.some((e) => !e.expiresAt || e.expiresAt > now);
	}

	async assertHostPlaybackAllowed(buddy: BuddyServer, remoteUserId: string, itemId: string): Promise<void> {
		const products = await this.listProductsForItem(itemId);
		if (products.length === 0) return;
		if (await this.hasHostEntitlement(buddy.id, remoteUserId, itemId)) return;
		throw new PaymentRequired("This content requires purchase or rental on the hosting server.");
	}

	// --- Host S2S Handlers ---

	async getHostOffersForBuddy(buddy: BuddyServer, itemId: string) {
		const perm = await this.requirePaymentPermission(buddy);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId, isPlaceholder: false });
		if (!item || !perm.sharedLibraryIds.includes(item.libraryId)) {
			throw new NotFound("Shared media item not found.");
		}
		const products = await this.listProductsForItem(itemId);
		return {
			itemId: item.id,
			title: item.title,
			locked: products.length > 0,
			offers: products.map((p) => ({
				productId: p.id,
				kind: p.kind,
				prices: p.prices,
				rentalHours: p.rentalHours,
				label: p.scope.label ?? item.title,
			})),
		};
	}

	async createHostCheckoutSession(
		buddy: BuddyServer,
		actor: BuddyActorClaims,
		input: { itemId: string; productId: string; currency?: string; returnUrl: string },
	) {
		const perm = await this.requirePaymentPermission(buddy);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: input.itemId, isPlaceholder: false });
		if (!item || !perm.sharedLibraryIds.includes(item.libraryId)) {
			throw new NotFound("Shared media item not found.");
		}
		const products = await this.listProductsForItem(item.id);
		const product = products.find((p) => p.id === input.productId) ?? products[0];
		if (!product || product.prices.length === 0) {
			throw new BadRequest("No active pricing offer found for this item.");
		}
		const chosenCurrency = (input.currency ?? product.prices[0]!.currency).toLowerCase();
		const price = product.prices.find((p) => p.currency.toLowerCase() === chosenCurrency) ?? product.prices[0]!;

		let safeReturnUrl: string;
		try {
			const parsed = new URL(input.returnUrl);
			if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
				throw new Error("invalid protocol");
			}
			safeReturnUrl = parsed.toString();
		} catch {
			throw new BadRequest("Invalid returnUrl.");
		}

		const rawToken = randomBytes(24).toString("base64url");
		const repo = this.dataSource.getRepository(FederatedCheckoutSession);
		const session = await repo.save(
			repo.create({
				buddyServerId: buddy.id,
				remoteUserId: actor.sub,
				remoteUsername: actor.username,
				mediaItemId: item.id,
				productId: product.id,
				kind: product.kind,
				currency: price.currency,
				amountMinor: price.amountMinor,
				rentalHours: product.rentalHours ?? null,
				returnUrl: safeReturnUrl,
				handoffTokenHash: hashInviteToken(rawToken),
				status: "pending",
				expiresAt: new Date(Date.now() + CHECKOUT_TTL_MS),
			}),
		);

		const identity = await this.identityService.getLocalIdentity();
		const baseUrl = identity.advertisedEndpoint ?? "";
		const checkoutUrl = `${baseUrl}/federated-checkout/${session.id}?t=${encodeURIComponent(rawToken)}`;

		await this.auditService.record({
			buddyServerId: buddy.id,
			remoteServerId: buddy.remoteServerId,
			eventType: "payment.checkout_created",
			details: { sessionId: session.id, itemId: item.id, remoteUserId: actor.sub, amountMinor: session.amountMinor, currency: session.currency },
		});

		return {
			sessionId: session.id,
			checkoutUrl,
			expiresAt: session.expiresAt.toISOString(),
		};
	}

	async getHostCheckoutSessionStatus(buddy: BuddyServer, sessionId: string) {
		await this.requirePaymentPermission(buddy);
		const session = await this.dataSource.getRepository(FederatedCheckoutSession).findOneBy({ id: sessionId, buddyServerId: buddy.id });
		if (!session) throw new NotFound("Checkout session not found.");
		const ent = await this.dataSource.getRepository(FederatedEntitlement).findOneBy({
			ownerRole: "host",
			checkoutSessionId: session.id,
		});
		return {
			sessionId: session.id,
			status: session.status,
			itemId: session.mediaItemId,
			kind: session.kind,
			amountMinor: session.amountMinor,
			currency: session.currency,
			paidAt: session.paidAt?.toISOString() ?? null,
			entitlement: ent
				? {
						id: ent.id,
						expiresAt: ent.expiresAt?.toISOString() ?? null,
						revokedAt: ent.revokedAt?.toISOString() ?? null,
					}
				: null,
		};
	}

	// --- Host Domain Public Checkout Endpoints (authenticated by handoffToken) ---

	private async requireValidHandoffSession(sessionId: string, rawToken: string): Promise<FederatedCheckoutSession> {
		if (!rawToken) throw new BadRequest("Missing handoff token.");
		const session = await this.dataSource.getRepository(FederatedCheckoutSession).findOneBy({ id: sessionId });
		if (!session || session.handoffTokenHash !== hashInviteToken(rawToken)) {
			throw new NotFound("Checkout session not found.");
		}
		if (session.expiresAt < new Date() && session.status === "pending") {
			session.status = "expired";
			await this.dataSource.getRepository(FederatedCheckoutSession).save(session);
			throw new BadRequest("Checkout session has expired.");
		}
		return session;
	}

	async getPublicCheckoutSession(sessionId: string, rawToken: string) {
		const session = await this.requireValidHandoffSession(sessionId, rawToken);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: session.mediaItemId });
		const clientSettings = await this.paymentConfig.clientSettings();
		return {
			sessionId: session.id,
			title: item?.title ?? "Media Item",
			kind: session.kind,
			currency: session.currency,
			amountMinor: session.amountMinor,
			rentalHours: session.rentalHours,
			status: session.status,
			returnUrl: session.returnUrl,
			paymentClient: clientSettings,
		};
	}

	async completePublicCheckout(
		sessionId: string,
		rawToken: string,
		paymentInput: { sourceId?: string; paymentMethodId?: string; verificationToken?: string },
	) {
		const session = await this.requireValidHandoffSession(sessionId, rawToken);
		if (session.status === "paid") {
			return { status: "paid", returnUrl: `${session.returnUrl}${session.returnUrl.includes("?") ? "&" : "?"}sessionId=${session.id}` };
		}
		const provider = await this.paymentConfig.provider();
		const result = await provider.charge({
			orderId: session.id,
			customerId: `fed:${session.buddyServerId}:${session.remoteUserId}`,
			paymentMethodRef: paymentInput.sourceId || paymentInput.paymentMethodId || "",
			amountMinor: session.amountMinor,
			currency: session.currency,
			description: `Flixer Federated ${session.kind}: ${session.mediaItemId}`,
			verificationToken: paymentInput.verificationToken,
		});

		session.provider = provider.name;
		session.providerRef = result.providerRef;
		if (result.status === "requires_action") {
			session.status = "requires_action";
			await this.dataSource.getRepository(FederatedCheckoutSession).save(session);
			return { status: "requires_action", clientSecret: result.clientSecret ?? null };
		}
		if (result.status !== "paid") {
			session.status = "failed";
			await this.dataSource.getRepository(FederatedCheckoutSession).save(session);
			throw new BadRequest(result.failure || "Payment could not be completed.");
		}

		// Server-side verification: never trust client claim alone
		const verified = await provider.retrieveCharge(result.providerRef);
		if (verified.status !== "paid") {
			session.status = "failed";
			await this.dataSource.getRepository(FederatedCheckoutSession).save(session);
			throw new BadRequest("Payment verification failed.");
		}

		session.status = "paid";
		session.paidAt = new Date();
		await this.dataSource.getRepository(FederatedCheckoutSession).save(session);

		const expiresAt = session.kind === "rent" && session.rentalHours ? new Date(Date.now() + session.rentalHours * 3600_000) : null;
		const entRepo = this.dataSource.getRepository(FederatedEntitlement);
		await entRepo
			.createQueryBuilder()
			.insert()
			.into(FederatedEntitlement)
			.values({
				ownerRole: "host",
				localUserId: null,
				buddyServerId: session.buddyServerId,
				remoteUserId: session.remoteUserId,
				mediaItemId: session.mediaItemId,
				remoteItemId: session.mediaItemId,
				checkoutSessionId: session.id,
				kind: session.kind,
				expiresAt,
			})
			.orIgnore()
			.execute();

		await this.auditService.record({
			buddyServerId: session.buddyServerId,
			eventType: "payment.completed",
			details: { sessionId: session.id, provider: provider.name, providerRef: result.providerRef },
		});

		const sep = session.returnUrl.includes("?") ? "&" : "?";
		return {
			status: "paid",
			returnUrl: `${session.returnUrl}${sep}sessionId=${encodeURIComponent(session.id)}`,
		};
	}

	// --- Buyer Server A Actions ---

	async getRemoteOffers(localUser: LocalUserRef, remoteRowId: string) {
		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id: remoteRowId, available: true });
		if (!remote) throw new NotFound("Remote media item not found.");
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: remote.buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");

		const now = new Date();
		const buyerEnts = await this.dataSource.getRepository(FederatedEntitlement).find({
			where: {
				ownerRole: "buyer",
				localUserId: localUser.id,
				buddyServerId: buddy.id,
				remoteItemId: remote.remoteItemId,
				revokedAt: IsNull(),
			},
		});
		const unlocked = buyerEnts.some((e) => !e.expiresAt || e.expiresAt > now);
		const res = await this.httpClient.getJson<{ locked: boolean; offers: unknown[] }>(
			buddy.advertisedEndpoint,
			`/api/federation/v1/payments/offers/${encodeURIComponent(remote.remoteItemId)}`,
			{ signed: true },
		);
		if (res.status < 200 || res.status >= 300) {
			return { locked: false, unlocked, offers: [] };
		}
		return {
			locked: res.data.locked && !unlocked,
			unlocked,
			offers: res.data.offers ?? [],
		};
	}

	async initiateRemoteCheckout(localUser: LocalUserRef, remoteRowId: string, productId: string, returnUrl: string) {
		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id: remoteRowId, available: true });
		if (!remote) throw new NotFound("Remote media item not found.");
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: remote.buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");

		const res = await this.httpClient.postJson<{ sessionId: string; checkoutUrl: string; expiresAt: string; message?: string }>(
			buddy.advertisedEndpoint,
			"/api/federation/v1/payments/checkout-sessions",
			{ itemId: remote.remoteItemId, productId, returnUrl },
			{ signed: true, actor: { userId: localUser.id, username: localUser.username, displayName: localUser.displayName } },
		);
		if (res.status < 200 || res.status >= 300 || !res.data?.checkoutUrl) {
			throw new BadRequest(res.data?.message || `Host server declined checkout (${res.status}).`);
		}
		return res.data;
	}

	async confirmRemoteCheckout(localUser: LocalUserRef, buddyServerId: string, sessionId: string) {
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: buddyServerId, status: "connected" });
		if (!buddy) throw new NotFound("Buddy server is not connected.");

		const res = await this.httpClient.getJson<{
			status: string;
			itemId: string;
			kind: "buy" | "rent";
			entitlement: { id: string; expiresAt: string | null; revokedAt: string | null } | null;
			message?: string;
		}>(buddy.advertisedEndpoint, `/api/federation/v1/payments/checkout-sessions/${encodeURIComponent(sessionId)}`, { signed: true });

		if (res.status < 200 || res.status >= 300 || res.data?.status !== "paid" || !res.data.entitlement) {
			throw new BadRequest(res.data?.message || "Payment is not confirmed by the hosting server.");
		}
		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({
			buddyServerId: buddy.id,
			remoteItemId: res.data.itemId,
		});
		const entRepo = this.dataSource.getRepository(FederatedEntitlement);
		await entRepo
			.createQueryBuilder()
			.insert()
			.into(FederatedEntitlement)
			.values({
				ownerRole: "buyer",
				localUserId: localUser.id,
				buddyServerId: buddy.id,
				remoteUserId: localUser.id,
				mediaItemId: remote?.id ?? res.data.itemId,
				remoteItemId: res.data.itemId,
				checkoutSessionId: sessionId,
				kind: res.data.kind,
				expiresAt: res.data.entitlement.expiresAt ? new Date(res.data.entitlement.expiresAt) : null,
				revokedAt: res.data.entitlement.revokedAt ? new Date(res.data.entitlement.revokedAt) : null,
			})
			.orIgnore()
			.execute();
		return { confirmed: true, status: "paid" };
	}
}
