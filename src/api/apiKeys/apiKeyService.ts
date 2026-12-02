import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Unauthorized } from "@tsed/exceptions";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { rlsRepo } from "../../datasources/rlsContext.js";
import { ApiKey } from "../../entities/apiKey.entity.js";
import { User } from "../../entities/user.entity.js";
import { API_KEY_SCOPE_SET, FULL_ACCESS_SCOPE, normalizeApiKeyScopes } from "./apiKeyScopes.js";

const API_KEY_PREFIX = "flx_";
const DISPLAY_PREFIX_LENGTH = 12;
const LAST_USED_GRANULARITY_MS = 60_000;

export interface PublicApiKey {
	id: string;
	name: string;
	prefix: string;
	scopes: string[];
	expiresAt: Date | null;
	owner: { id: string; username: string; displayName: string };
	createdAt: Date;
	lastUsedAt: Date | null;
}

export interface CreatedApiKey extends PublicApiKey {
	/** The full key. Only returned when it is created. */
	secret: string;
}

export interface CreateApiKeyOptions {
	name: string;
	scopes?: string[];
	expiresAt?: Date | null;
}

export interface UpdateApiKeyOptions {
	name?: string;
	scopes?: string[];
	expiresAt?: Date | null;
}

function hashKey(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}

function validateScopes(scopes?: string[]): string[] {
	if (!scopes || scopes.length === 0) {
		return [FULL_ACCESS_SCOPE];
	}
	const normalized = normalizeApiKeyScopes(scopes);
	if (normalized.length === 0) {
		throw new BadRequest("At least one valid API key scope is required.");
	}
	for (const scope of normalized) {
		if (!API_KEY_SCOPE_SET.has(scope)) {
			throw new BadRequest(`Unknown API key scope: ${scope}`);
		}
	}
	return normalized;
}

/** Long-lived keys that let integrations call scoped endpoints without a login session. */
@Injectable()
export class ApiKeyService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	isApiKey(token: string): boolean {
		return token.startsWith(API_KEY_PREFIX);
	}

	/** Authenticates a key secret and returns both the owner user and key record. */
	async authenticateWithKey(secret: string): Promise<{ user: User; key: ApiKey }> {
		const repository = this.dataSource.getRepository(ApiKey);
		const key = await repository.findOne({ where: { keyHash: hashKey(secret) }, relations: { user: true } });

		if (!key?.user) {
			throw new Unauthorized("Invalid API key.");
		}
		if (key.user.disabledAt) {
			throw new Unauthorized("The owner of this API key has been disabled.");
		}
		if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) {
			throw new Unauthorized("This API key has expired.");
		}

		if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > LAST_USED_GRANULARITY_MS) {
			await repository.update({ id: key.id }, { lastUsedAt: new Date() });
		}

		return { user: key.user, key };
	}

	/** Returns the key's owner when the key is valid, and records that it was used. */
	async authenticate(secret: string): Promise<User> {
		const { user } = await this.authenticateWithKey(secret);
		return user;
	}

	async list(): Promise<PublicApiKey[]> {
		const keys = await rlsRepo(this.dataSource, ApiKey).find({ relations: { user: true }, order: { createdAt: "DESC" } });
		return keys.map((key) => this.toPublic(key));
	}

	async create(owner: User, options: string | CreateApiKeyOptions): Promise<CreatedApiKey> {
		const resolved: CreateApiKeyOptions = typeof options === "string" ? { name: options } : options;
		const name = resolved.name.trim();
		if (!name) {
			throw new BadRequest("API key name is required.");
		}
		const scopes = validateScopes(resolved.scopes);
		const expiresAt = resolved.expiresAt ?? null;
		if (expiresAt && expiresAt.getTime() <= Date.now()) {
			throw new BadRequest("Expiration date must be in the future.");
		}
		const secret = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
		const repository = rlsRepo(this.dataSource, ApiKey);
		const saved = await repository.save(
			repository.create({
				id: randomUUID(),
				userId: owner.id,
				name,
				prefix: secret.slice(0, DISPLAY_PREFIX_LENGTH),
				keyHash: hashKey(secret),
				scopes,
				expiresAt,
				lastUsedAt: null,
			}),
		);
		saved.user = owner;

		return { ...this.toPublic(saved), secret };
	}

	async update(id: string, options: UpdateApiKeyOptions): Promise<PublicApiKey | null> {
		const repository = rlsRepo(this.dataSource, ApiKey);
		const existing = await repository.findOne({ where: { id }, relations: { user: true } });
		if (!existing) {
			return null;
		}
		if (options.name !== undefined) {
			const trimmed = options.name.trim();
			if (!trimmed) throw new BadRequest("API key name cannot be empty.");
			existing.name = trimmed;
		}
		if (options.scopes !== undefined) {
			existing.scopes = validateScopes(options.scopes);
		}
		if (options.expiresAt !== undefined) {
			if (options.expiresAt && options.expiresAt.getTime() <= Date.now()) {
				throw new BadRequest("Expiration date must be in the future.");
			}
			existing.expiresAt = options.expiresAt;
		}
		const saved = await repository.save(existing);
		saved.user = existing.user;
		return this.toPublic(saved);
	}

	async revoke(id: string): Promise<boolean> {
		const result = await rlsRepo(this.dataSource, ApiKey).delete({ id });
		return (result.affected ?? 0) > 0;
	}

	private toPublic(key: ApiKey): PublicApiKey {
		return {
			id: key.id,
			name: key.name,
			prefix: key.prefix,
			scopes: Array.isArray(key.scopes) && key.scopes.length > 0 ? key.scopes : [FULL_ACCESS_SCOPE],
			expiresAt: key.expiresAt ?? null,
			owner: {
				id: key.userId,
				username: key.user?.username ?? "",
				displayName: key.user?.displayName ?? key.user?.username ?? "",
			},
			createdAt: key.createdAt,
			lastUsedAt: key.lastUsedAt,
		};
	}
}
