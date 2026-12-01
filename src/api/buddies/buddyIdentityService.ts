import { Inject, Injectable } from "@tsed/di";
import { BadRequest } from "@tsed/exceptions";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { BuddyIdentity } from "../../entities/buddyIdentity.entity.js";
import { Setting } from "../../entities/setting.entity.js";
import { computeKeyFingerprint, decryptBuddyPrivateKey, encryptBuddyPrivateKey, generateEd25519KeyPair, signIdentityDocument } from "./buddyCrypto.js";
import { BUDDY_CAPABILITIES, type SignedIdentityDocument } from "./buddyTypes.js";

const SERVER_NAME_SETTING_KEY = "server_name";
const BUDDY_NETWORK_POLICY_KEY = "buddy_network_policy";
const DEFAULT_SERVER_NAME = "Flixer Server";

export interface BuddyNetworkPolicy {
	allowPrivateNetworks: boolean;
	allowInsecureHttp: boolean;
}

export interface LocalBuddyIdentity {
	serverId: string;
	name: string;
	publicKey: string;
	keyFingerprint: string;
	privateKey: string;
	advertisedEndpoint: string | null;
	version: string;
	capabilities: string[];
}

export function normalizeEndpointUrl(raw: string, allowInsecureHttp = process.env.BUDDY_ALLOW_INSECURE_HTTP === "true"): string {
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new BadRequest("Endpoint must be a valid URL.");
	}
	if (parsed.protocol !== "https:" && !(allowInsecureHttp && parsed.protocol === "http:")) {
		throw new BadRequest("Buddy server endpoint must use HTTPS.");
	}
	if (parsed.username || parsed.password) {
		throw new BadRequest("Buddy server endpoint must not include credentials.");
	}
	parsed.hash = "";
	parsed.search = "";
	return parsed.toString().replace(/\/+$/, "");
}

@Injectable()
export class BuddyIdentityService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	/**
	 * Ensures the singleton BuddyIdentity row exists in PostgreSQL.
	 * Race-safe across horizontally scaled API replicas via INSERT ... ON CONFLICT DO NOTHING.
	 */
	async ensureIdentity(): Promise<BuddyIdentity> {
		const repo = this.dataSource.getRepository(BuddyIdentity);
		const existing = await repo.findOneBy({ id: 1 });
		if (existing) {
			return existing;
		}

		const { publicKey, privateKey } = generateEd25519KeyPair();
		const encryptedPrivateKey = encryptBuddyPrivateKey(privateKey);

		await repo
			.createQueryBuilder()
			.insert()
			.into(BuddyIdentity)
			.values({
				id: 1,
				serverId: randomUUID(),
				publicKey,
				encryptedPrivateKey,
				advertisedEndpoint: null,
			})
			.orIgnore()
			.execute();

		return repo.findOneByOrFail({ id: 1 });
	}

	async getServerName(): Promise<string> {
		const setting = await this.dataSource.getRepository(Setting).findOneBy({ key: SERVER_NAME_SETTING_KEY });
		const val = setting?.value;
		if (typeof val === "string" && val.trim().length > 0) {
			return val.trim();
		}
		return DEFAULT_SERVER_NAME;
	}

	getServerVersion(): string {
		return process.env.npm_package_version?.trim() || "1.0.0";
	}

	async getNetworkPolicy(): Promise<BuddyNetworkPolicy> {
		const setting = await this.dataSource.getRepository(Setting).findOneBy({ key: BUDDY_NETWORK_POLICY_KEY });
		const val = (setting?.value && typeof setting.value === "object" ? setting.value : {}) as Partial<BuddyNetworkPolicy>;
		return {
			allowPrivateNetworks: process.env.BUDDY_ALLOW_PRIVATE_NETWORKS === "true" || val.allowPrivateNetworks === true,
			allowInsecureHttp: process.env.BUDDY_ALLOW_INSECURE_HTTP === "true" || val.allowInsecureHttp === true,
		};
	}

	async updateNetworkPolicy(input: Partial<BuddyNetworkPolicy>): Promise<BuddyNetworkPolicy> {
		const repo = this.dataSource.getRepository(Setting);
		const current = await this.getNetworkPolicy();
		const next: BuddyNetworkPolicy = {
			allowPrivateNetworks: typeof input.allowPrivateNetworks === "boolean" ? input.allowPrivateNetworks : current.allowPrivateNetworks,
			allowInsecureHttp: typeof input.allowInsecureHttp === "boolean" ? input.allowInsecureHttp : current.allowInsecureHttp,
		};
		const existing = await repo.findOneBy({ key: BUDDY_NETWORK_POLICY_KEY });
		if (existing) {
			existing.value = next;
			await repo.save(existing);
		} else {
			await repo.save(repo.create({ key: BUDDY_NETWORK_POLICY_KEY, value: next, isPublic: false }));
		}
		return this.getNetworkPolicy();
	}

	async getLocalIdentity(): Promise<LocalBuddyIdentity> {
		const row = await this.ensureIdentity();
		const name = await this.getServerName();
		const policy = await this.getNetworkPolicy();
		let advertisedEndpoint = row.advertisedEndpoint;
		if (!advertisedEndpoint) {
			const configuredPublicUrl = appConfig().get("publicUrl");
			if (configuredPublicUrl) {
				try {
					advertisedEndpoint = normalizeEndpointUrl(configuredPublicUrl, policy.allowInsecureHttp);
				} catch {
					advertisedEndpoint = null;
				}
			}
		}
		return {
			serverId: row.serverId,
			name,
			publicKey: row.publicKey,
			keyFingerprint: computeKeyFingerprint(row.publicKey),
			privateKey: decryptBuddyPrivateKey(row.encryptedPrivateKey),
			advertisedEndpoint,
			version: this.getServerVersion(),
			capabilities: [...BUDDY_CAPABILITIES],
		};
	}

	async getSignedIdentityDocument(): Promise<SignedIdentityDocument> {
		const id = await this.getLocalIdentity();
		return signIdentityDocument(
			{
				serverId: id.serverId,
				name: id.name,
				advertisedEndpoint: id.advertisedEndpoint,
				publicKey: id.publicKey,
				keyFingerprint: id.keyFingerprint,
				algorithm: "Ed25519",
				version: id.version,
				capabilities: id.capabilities,
				timestamp: new Date().toISOString(),
			},
			id.privateKey,
		);
	}

	async updateAdvertisedEndpoint(endpoint: string | null): Promise<LocalBuddyIdentity> {
		await this.ensureIdentity();
		const policy = await this.getNetworkPolicy();
		const normalized = endpoint && endpoint.trim().length > 0 ? normalizeEndpointUrl(endpoint, policy.allowInsecureHttp) : null;
		await this.dataSource.getRepository(BuddyIdentity).update({ id: 1 }, { advertisedEndpoint: normalized });
		return this.getLocalIdentity();
	}
}
