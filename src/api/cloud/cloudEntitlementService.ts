import { randomUUID } from "node:crypto";
import { BadRequest, Forbidden, ServiceUnavailable } from "@tsed/exceptions";
import { Inject, Injectable, logger } from "@tsed/di";
import { DataSource } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { Setting } from "../../entities/setting.entity.js";
import { createPkcePair, decryptCloudSecret, encryptCloudSecret, sealCloudOAuthState, unsealCloudOAuthState, verifyEntitlementsToken } from "./cloudSecrets.js";
import type { CloudAccount, CloudEntitlementStatus, CloudPlan, StoredCloudLinkState } from "./cloudTypes.js";

const CLOUD_LINK_SETTING = "cloud_link_state";
const CLOUD_INSTANCE_ID_SETTING = "cloud_instance_id";
const CLOUD_AUTO_SYNC_SETTING = "cloud_auto_sync_enabled";
const CLOUD_WEB_URL_SETTING = "cloud_web_url";
const CLOUD_API_URL_SETTING = "cloud_api_url";
const OAUTH_CLIENT_ID = "flixer-server";
const OFFLINE_GRACE_DAYS = 7;
const OFFLINE_GRACE_MS = OFFLINE_GRACE_DAYS * 24 * 60 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

interface TokenResponse {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	link_id?: string;
}

interface EntitlementsResponse {
	account?: CloudAccount;
	link?: { id?: string };
	plans?: CloudPlan[];
	syncedAt?: string;
	entitlementsToken?: string;
}

function normalizeCloudBaseUrl(raw: string): string {

	const cleaned = raw.replace(/\/+$/, "");
	if (process.env.NODE_ENV === "production") {
		const parsed = new URL(cleaned);
		const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
		if (parsed.protocol !== "https:" && !isLoopback) {
			throw new ServiceUnavailable("Flixer Cloud URL must use HTTPS in production.");
		}
	}
	return cleaned;

}

function validateRedirectUri(raw: string): string {

	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new BadRequest("Invalid redirectUri.");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new BadRequest("redirectUri must use http or https.");
	}
	if (url.username || url.password || url.hash) {
		throw new BadRequest("redirectUri must not contain credentials or a hash.");
	}
	return url.toString();

}

@Injectable()
export class CloudEntitlementService {

	private refreshInFlight: Promise<StoredCloudLinkState> | null = null;
	private cloudWebUrlOverride: string | null = null;
	private cloudApiUrlOverride: string | null = null;
	private overridesLoaded = false;

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	private async loadUrlOverrides(): Promise<void> {
		if (this.overridesLoaded) return;
		const [web, api] = await Promise.all([
			this.getSetting<string>(CLOUD_WEB_URL_SETTING),
			this.getSetting<string>(CLOUD_API_URL_SETTING),
		]);
		this.cloudWebUrlOverride = typeof web === "string" && web.trim() ? normalizeCloudBaseUrl(web) : null;
		this.cloudApiUrlOverride = typeof api === "string" && api.trim() ? normalizeCloudBaseUrl(api) : null;
		this.overridesLoaded = true;
	}

	private getCloudWebUrl(): string {
		return this.cloudWebUrlOverride || normalizeCloudBaseUrl(appConfig().get("cloudWebUrl") || "https://cloud.flixer.dev");
	}

	private getCloudApiUrl(): string {
		return this.cloudApiUrlOverride || normalizeCloudBaseUrl(appConfig().get("cloudApiUrl") || "https://cloud.flixer.dev/api");
	}

	private async getSetting<T>(key: string): Promise<T | null> {
		const row = await this.dataSource.getRepository(Setting).findOneBy({ key });
		return (row?.value as T | null | undefined) ?? null;
	}

	private async setSetting(key: string, value: unknown): Promise<void> {
		const repo = this.dataSource.getRepository(Setting);
		const existing = await repo.findOneBy({ key });
		if (existing) {
			existing.value = value;
			existing.isPublic = false;
			await repo.save(existing);
			return;
		}
		const created = repo.create({ key, value, isPublic: false });
		await repo.save(created);
	}

	private async deleteSetting(key: string): Promise<void> {
		await this.dataSource.getRepository(Setting).delete({ key });
	}

	private async getOrCreateInstanceId(): Promise<string> {
		const existing = await this.getSetting<string>(CLOUD_INSTANCE_ID_SETTING);
		if (typeof existing === "string" && existing.trim()) {
			return existing.trim();
		}
		const created = randomUUID();
		await this.setSetting(CLOUD_INSTANCE_ID_SETTING, created);
		return created;
	}

	private async isAutoSyncEnabled(): Promise<boolean> {
		const stored = await this.getSetting<boolean>(CLOUD_AUTO_SYNC_SETTING);
		return stored !== false;
	}

	private toPublicStatus(stored: StoredCloudLinkState | null, autoSyncEnabled: boolean, instanceId: string | null): CloudEntitlementStatus {
		const cloudWebUrl = this.getCloudWebUrl();
		const cloudApiUrl = this.getCloudApiUrl();
		if (!stored) {
			return {
				connected: false,
				stale: false,
				autoSyncEnabled,
				gracePeriodDays: OFFLINE_GRACE_DAYS,
				instanceId,
				account: null,
				linkId: null,
				plans: [],
				features: [],
				syncedAt: null,
				lastSyncAttemptAt: null,
				lastError: null,
				cloudWebUrl,
				cloudApiUrl,
			};
		}

		const syncedAtMs = stored.syncedAt ? Date.parse(stored.syncedAt) : Number.NaN;
		let stale = Number.isNaN(syncedAtMs) || Date.now() - syncedAtMs > OFFLINE_GRACE_MS;
		let plans: CloudPlan[] = [];
		let features: string[] = [];
		let account: CloudAccount | null = stored.account;
		let lastError = stored.lastError;

		if (stored.entitlementsTokenEncrypted) {
			try {
				const token = decryptCloudSecret(stored.entitlementsTokenEncrypted);
				const verified = verifyEntitlementsToken(token, { linkId: stored.linkId, instanceId });
				plans = verified.plans;
				account = verified.account;
				if (!stale) {
					if (Array.isArray(verified.features)) {
						features = verified.features;
					} else {
						const derived = new Set<string>();
						for (const plan of plans) {
							if (!plan.active) continue;
							if (Array.isArray(plan.features)) {
								for (const f of plan.features) derived.add(f);
							} else if (plan.id === "priority_support") {
								derived.add("priority_support");
							}
						}
						features = [...derived];
					}
				}
			} catch (error: unknown) {
				stale = true;
				plans = [];
				features = [];
				lastError = error instanceof Error ? error.message : "Stored Flixer Cloud entitlement signature is invalid.";
			}
		} else {
			stale = true;
		}

		return {
			connected: true,
			stale,
			autoSyncEnabled,
			gracePeriodDays: OFFLINE_GRACE_DAYS,
			instanceId,
			account,
			linkId: stored.linkId,
			plans,
			features,
			syncedAt: stored.syncedAt,
			lastSyncAttemptAt: stored.lastSyncAttemptAt,
			lastError,
			cloudWebUrl,
			cloudApiUrl,
		};
	}

	async getStatus(): Promise<CloudEntitlementStatus> {
		await this.loadUrlOverrides();
		const [stored, autoSyncEnabled, instanceId] = await Promise.all([this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING), this.isAutoSyncEnabled(), this.getSetting<string>(CLOUD_INSTANCE_ID_SETTING)]);
		return this.toPublicStatus(stored, autoSyncEnabled, instanceId);
	}

	async setAutoSyncEnabled(enabled: boolean): Promise<CloudEntitlementStatus> {
		await this.setSetting(CLOUD_AUTO_SYNC_SETTING, Boolean(enabled));
		return this.getStatus();
	}

	private parseOptionalHttpUrl(raw: string): string | null {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new BadRequest("Invalid Cloud URL.");
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new BadRequest("Cloud URL must use http:// or https://.");
		}
		return normalizeCloudBaseUrl(parsed.toString());
	}

	async updateSettings(input: { autoSyncEnabled?: boolean; cloudWebUrl?: string; cloudApiUrl?: string }): Promise<CloudEntitlementStatus> {
		await this.loadUrlOverrides();
		if (typeof input.autoSyncEnabled === "boolean") {
			await this.setSetting(CLOUD_AUTO_SYNC_SETTING, input.autoSyncEnabled);
		}
		if (typeof input.cloudWebUrl === "string") {
			const parsed = this.parseOptionalHttpUrl(input.cloudWebUrl);
			if (parsed) {
				await this.setSetting(CLOUD_WEB_URL_SETTING, parsed);
			} else {
				await this.deleteSetting(CLOUD_WEB_URL_SETTING);
			}
			this.cloudWebUrlOverride = parsed;
		}
		if (typeof input.cloudApiUrl === "string") {
			const parsed = this.parseOptionalHttpUrl(input.cloudApiUrl);
			if (parsed) {
				await this.setSetting(CLOUD_API_URL_SETTING, parsed);
			} else {
				await this.deleteSetting(CLOUD_API_URL_SETTING);
			}
			this.cloudApiUrlOverride = parsed;
		}
		return this.getStatus();
	}

	async hasActivePlan(planId: string): Promise<boolean> {
		const status = await this.getStatus();
		if (!status.connected || status.stale) {
			return false;
		}
		return status.plans.some((plan) => plan.id === planId && plan.active);
	}

	async getActivePlanIds(): Promise<string[]> {
		const status = await this.getStatus();
		if (!status.connected || status.stale) {
			return [];
		}
		return status.plans.filter((plan) => plan.active).map((plan) => plan.id);
	}

	async hasFeature(featureKey: string): Promise<boolean> {
		const status = await this.getStatus();
		if (!status.connected || status.stale) {
			return false;
		}
		return status.features.includes(featureKey);
	}

	async getActiveFeatures(): Promise<string[]> {
		const status = await this.getStatus();
		if (!status.connected || status.stale) {
			return [];
		}
		return status.features;
	}

	async requireFeature(featureKey: string): Promise<void> {
		if (!(await this.hasFeature(featureKey))) {
			throw new Forbidden(`An active flixer.dev membership granting "${featureKey}" is required.`);
		}
	}

	getCloudApiBaseUrl(): string {
		return this.getCloudApiUrl();
	}

	async getValidAccessToken(): Promise<string> {
		await this.loadUrlOverrides();
		const stored = await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING);
		if (!stored) {
			throw new Forbidden("This server is not connected to Flixer Cloud.");
		}
		let accessToken = decryptCloudSecret(stored.accessTokenEncrypted);
		const refreshToken = decryptCloudSecret(stored.refreshTokenEncrypted);

		if (Date.now() + TOKEN_REFRESH_BUFFER_MS >= stored.accessTokenExpiresAt) {
			const refreshed = await this.postTokenEndpoint({
				grant_type: "refresh_token",
				client_id: OAUTH_CLIENT_ID,
				refresh_token: refreshToken,
			});
			accessToken = refreshed.access_token;
			stored.accessTokenEncrypted = encryptCloudSecret(accessToken);
			stored.refreshTokenEncrypted = encryptCloudSecret(refreshed.refresh_token);
			stored.accessTokenExpiresAt = Date.now() + refreshed.expires_in * 1000;
			await this.setSetting(CLOUD_LINK_SETTING, stored);
		}
		return accessToken;
	}

	async startOAuthConnect(rawRedirectUri: string): Promise<{ authorizeUrl: string }> {
		const redirectUri = validateRedirectUri(rawRedirectUri);
		const { codeVerifier, codeChallenge } = createPkcePair();
		const state = sealCloudOAuthState(codeVerifier, redirectUri);

		const [serverName, instanceId] = await Promise.all([this.getSetting<string>("server_name"), this.getOrCreateInstanceId()]);

		const authorizeUrl = new URL(`${this.getCloudWebUrl()}/oauth/authorize`);
		authorizeUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("state", state);
		authorizeUrl.searchParams.set("code_challenge", codeChallenge);
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		authorizeUrl.searchParams.set("server_name", typeof serverName === "string" && serverName.trim() ? serverName.trim() : "Flixer Server");
		authorizeUrl.searchParams.set("server_instance_id", instanceId);

		return { authorizeUrl: authorizeUrl.toString() };
	}

	private async postTokenEndpoint(body: Record<string, string>): Promise<TokenResponse> {
		const response = await fetch(`${this.getCloudApiUrl()}/serverOAuthToken`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});

		const data = (await response.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; error_description?: string };
		if (!response.ok) {
			const message = data.error_description || data.error || `Flixer Cloud returned ${response.status}.`;
			const err = new Error(message) as Error & { oauthError?: string; status?: number };
			err.oauthError = data.error;
			err.status = response.status;
			throw err;
		}
		if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string" || typeof data.expires_in !== "number") {
			throw new Error("Flixer Cloud returned an incomplete token response.");
		}
		return data as TokenResponse;
	}

	private async fetchEntitlements(accessToken: string): Promise<EntitlementsResponse> {
		const response = await fetch(`${this.getCloudApiUrl()}/serverCloudEntitlements`, {
			method: "GET",
			headers: { authorization: `Bearer ${accessToken}` },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});

		const data = (await response.json().catch(() => ({}))) as EntitlementsResponse & { error?: string; error_description?: string };
		if (!response.ok) {
			const message = data.error_description || data.error || `Flixer Cloud returned ${response.status}.`;
			const err = new Error(message) as Error & { oauthError?: string; status?: number };
			err.oauthError = data.error;
			err.status = response.status;
			throw err;
		}
		return data;
	}

	async completeOAuthCallback(code: string, state: string): Promise<CloudEntitlementStatus> {
		if (!code.trim() || !state.trim()) {
			throw new BadRequest("Missing authorization code or state.");
		}

		const sealed = unsealCloudOAuthState(state);
		if (!sealed) {
			throw new BadRequest("The Flixer Cloud authorization session is invalid or expired. Please try connecting again.");
		}

		let tokens: TokenResponse;
		try {
			tokens = await this.postTokenEndpoint({
				grant_type: "authorization_code",
				client_id: OAUTH_CLIENT_ID,
				code: code.trim(),
				redirect_uri: sealed.r,
				code_verifier: sealed.v,
			});
		} catch (error: unknown) {
			throw new BadRequest(error instanceof Error ? error.message : "Could not exchange Flixer Cloud authorization code.");
		}

		let entitlements: EntitlementsResponse;
		let verified;
		const instanceId = await this.getSetting<string>(CLOUD_INSTANCE_ID_SETTING);
		const linkId = tokens.link_id || "";
		try {
			entitlements = await this.fetchEntitlements(tokens.access_token);
			verified = verifyEntitlementsToken(entitlements.entitlementsToken ?? "", {
				linkId: linkId || entitlements.link?.id || undefined,
				instanceId,
			});
		} catch (error: unknown) {
			throw new ServiceUnavailable(error instanceof Error ? error.message : "Could not verify Flixer Cloud memberships.");
		}

		const nowIso = new Date().toISOString();
		const stored: StoredCloudLinkState = {
			linkId: verified.linkId || linkId || entitlements.link?.id || "",
			accessTokenEncrypted: encryptCloudSecret(tokens.access_token),
			refreshTokenEncrypted: encryptCloudSecret(tokens.refresh_token),
			accessTokenExpiresAt: Date.now() + tokens.expires_in * 1000,
			entitlementsTokenEncrypted: encryptCloudSecret(entitlements.entitlementsToken!),
			account: verified.account,
			plans: verified.plans,
			syncedAt: verified.syncedAt || nowIso,
			lastSyncAttemptAt: nowIso,
			lastError: null,
		};

		await this.setSetting(CLOUD_LINK_SETTING, stored);
		return this.getStatus();
	}

	async syncEntitlements(options?: { scheduled?: boolean }): Promise<CloudEntitlementStatus> {
		if (options?.scheduled && !(await this.isAutoSyncEnabled())) {
			return this.getStatus();
		}
		const stored = await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING);
		if (!stored) {
			return this.getStatus();
		}

		const attemptIso = new Date().toISOString();
		let accessToken: string;
		let refreshToken: string;
		try {
			accessToken = decryptCloudSecret(stored.accessTokenEncrypted);
			refreshToken = decryptCloudSecret(stored.refreshTokenEncrypted);
		} catch (error) {
			logger().warn("Could not decrypt stored Flixer Cloud credentials; clearing link.", error);
			await this.deleteSetting(CLOUD_LINK_SETTING);
			return this.getStatus();
		}

		try {
			if (Date.now() + TOKEN_REFRESH_BUFFER_MS >= stored.accessTokenExpiresAt) {
				const next = await this.refreshStoredTokens();
				accessToken = decryptCloudSecret(next.accessTokenEncrypted);
			}

			const latestStored = (await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING)) ?? stored;
			const entitlements = await this.fetchEntitlements(accessToken);
			const instanceId = await this.getSetting<string>(CLOUD_INSTANCE_ID_SETTING);
			const verified = verifyEntitlementsToken(entitlements.entitlementsToken ?? "", {
				linkId: latestStored.linkId,
				instanceId,
			});
			const syncedIso = verified.syncedAt || new Date().toISOString();
			const updated: StoredCloudLinkState = {
				...latestStored,
				entitlementsTokenEncrypted: encryptCloudSecret(entitlements.entitlementsToken!),
				account: verified.account,
				plans: verified.plans,
				syncedAt: syncedIso,
				lastSyncAttemptAt: attemptIso,
				lastError: null,
			};
			await this.setSetting(CLOUD_LINK_SETTING, updated);
			return this.getStatus();
		} catch (error: unknown) {
			const typed = error as Error & { oauthError?: string; status?: number };
			if (typed.oauthError === "invalid_grant" || typed.oauthError === "invalid_token" || typed.status === 401 || typed.status === 403) {
				logger().warn("Flixer Cloud link was revoked or rejected; disconnecting.", { message: typed.message });
				await this.deleteSetting(CLOUD_LINK_SETTING);
				const status = await this.getStatus();
				return {
					...status,
					lastSyncAttemptAt: attemptIso,
					lastError: typed.message || "Flixer Cloud link was revoked.",
				};
			}

			const message = typed instanceof Error ? typed.message : "Could not reach Flixer Cloud.";
			logger().warn("Flixer Cloud sync failed; retaining cached entitlements.", { message });
			const updated: StoredCloudLinkState = {
				...stored,
				lastSyncAttemptAt: attemptIso,
				lastError: message,
			};
			await this.setSetting(CLOUD_LINK_SETTING, updated);
			return this.getStatus();
		}
	}

	private async refreshStoredTokens(): Promise<StoredCloudLinkState> {
		if (this.refreshInFlight) {
			return this.refreshInFlight;
		}
		this.refreshInFlight = (async () => {
			const current = await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING);
			if (!current) {
				throw new Forbidden("Flixer Cloud is not connected.");
			}
			if (Date.now() + TOKEN_REFRESH_BUFFER_MS < current.accessTokenExpiresAt) {
				return current;
			}
			const refreshToken = decryptCloudSecret(current.refreshTokenEncrypted);
			const refreshed = await this.postTokenEndpoint({
				grant_type: "refresh_token",
				client_id: OAUTH_CLIENT_ID,
				refresh_token: refreshToken,
			});
			const updated: StoredCloudLinkState = {
				...current,
				accessTokenEncrypted: encryptCloudSecret(refreshed.access_token),
				refreshTokenEncrypted: encryptCloudSecret(refreshed.refresh_token),
				accessTokenExpiresAt: Date.now() + refreshed.expires_in * 1000,
			};
			await this.setSetting(CLOUD_LINK_SETTING, updated);
			return updated;
		})().finally(() => {
			this.refreshInFlight = null;
		});
		return this.refreshInFlight;
	}

	async getValidAccessToken(): Promise<string> {
		await this.loadUrlOverrides();
		const stored = await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING);
		if (!stored) {
			throw new Forbidden("Flixer Cloud is not connected.");
		}
		try {
			if (Date.now() + TOKEN_REFRESH_BUFFER_MS >= stored.accessTokenExpiresAt) {
				const next = await this.refreshStoredTokens();
				return decryptCloudSecret(next.accessTokenEncrypted);
			}
			return decryptCloudSecret(stored.accessTokenEncrypted);
		} catch (error: unknown) {
			const typed = error as Error & { oauthError?: string; status?: number };
			if (typed.oauthError === "invalid_grant" || typed.oauthError === "invalid_token" || typed.status === 401 || typed.status === 403) {
				await this.deleteSetting(CLOUD_LINK_SETTING);
				throw new Forbidden(typed.message || "Flixer Cloud link was revoked.");
			}
			throw new ServiceUnavailable(error instanceof Error ? error.message : "Stored Flixer Cloud credentials could not be refreshed.");
		}
	}

	async fetchBetaManifest(): Promise<{
		channel: "beta";
		components: Record<
			string,
			{
				id: string;
				repo: string;
				image: string;
				tag: string;
				sha: string;
				committedAt: string | null;
				deb?: { version: string; assets: Partial<Record<"amd64" | "arm64", string>> };
			}
		>;
	}> {
		await this.requireFeature("beta_program");
		const token = await this.getValidAccessToken();
		const response = await fetch(`${this.getCloudApiUrl()}/serverBetaManifest`, {
			headers: { authorization: `Bearer ${token}`, accept: "application/json" },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		const body = (await response.json().catch(() => ({}))) as {
			channel?: "beta";
			components?: Record<
				string,
				{
					id: string;
					repo: string;
					image: string;
					tag: string;
					sha: string;
					committedAt: string | null;
					deb?: { version: string; assets: Partial<Record<"amd64" | "arm64", string>> };
				}
			>;
			error_description?: string;
		};
		if (!response.ok || !body.components) {
			throw new ServiceUnavailable(body.error_description || `Flixer Cloud returned ${response.status} for beta manifest.`);
		}
		return { channel: "beta", components: body.components };
	}

	async fetchBetaRegistryToken(mode: "compose" | "systemd" = "compose"): Promise<{ registry: string; username: string; token: string; expiresAt: string }> {
		await this.requireFeature("beta_program");
		const token = await this.getValidAccessToken();
		const response = await fetch(`${this.getCloudApiUrl()}/serverBetaRegistryToken`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ mode }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		const body = (await response.json().catch(() => ({}))) as {
			registry?: string;
			username?: string;
			token?: string;
			expiresAt?: string;
			error_description?: string;
		};
		if (!response.ok || !body.token || !body.registry || !body.username) {
			throw new ServiceUnavailable(body.error_description || `Flixer Cloud returned ${response.status} for beta registry token.`);
		}
		return { registry: body.registry, username: body.username, token: body.token, expiresAt: body.expiresAt ?? "" };
	}

	async getFlixerDbCredentials(): Promise<{ apiUrl: string; token: string }> {
		const status = await this.getStatus();
		if (!status.connected || status.stale) {
			throw new Forbidden("Flixer Cloud is not connected. Connect Flixer Cloud in Admin > Cloud to pull from FlixerDB.");
		}
		const stored = await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING);
		let token: string | null = null;
		if (stored?.entitlementsTokenEncrypted) {
			try {
				token = decryptCloudSecret(stored.entitlementsTokenEncrypted);
			} catch {
				token = null;
			}
		}
		if (!token) {
			token = await this.getValidAccessToken();
		}
		return { apiUrl: this.getCloudApiUrl(), token };
	}

	async disconnect(): Promise<CloudEntitlementStatus> {
		const stored = await this.getSetting<StoredCloudLinkState>(CLOUD_LINK_SETTING);
		if (stored) {
			try {
				const refreshToken = decryptCloudSecret(stored.refreshTokenEncrypted);
				await fetch(`${this.getCloudApiUrl()}/serverOAuthToken`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						grant_type: "revoke",
						client_id: OAUTH_CLIENT_ID,
						token: refreshToken,
					}),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				}).catch(() => undefined);
			} catch {
				// Ignore decryption/network errors during local disconnect
			}
			await this.deleteSetting(CLOUD_LINK_SETTING);
		}
		return this.getStatus();
	}
}
