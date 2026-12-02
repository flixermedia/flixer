import { Controller } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { BodyParams, HeaderParams, PathParams } from "@tsed/platform-params";
import { Delete, Get, Patch, Post, Returns, Security } from "@tsed/schema";
import { AuthService } from "../auth/authService.js";
import { API_KEY_PRESETS, API_KEY_SCOPES } from "./apiKeyScopes.js";
import { ApiKeyService } from "./apiKeyService.js";
import { CreateApiKeyRequest, UpdateApiKeyRequest } from "./createApiKeyRequest.js";

function parseExpiresAt(raw: string | null | undefined): Date | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null || raw === "") return null;
	const parsed = new Date(raw);
	if (Number.isNaN(parsed.getTime())) {
		throw new BadRequest("Invalid expiration timestamp.");
	}
	return parsed;
}

/** Admin management of API keys. Needs a signed-in administrator; a key can't create or list keys. */
@Controller("/admin/api-keys")
@Security("BearerAuth")
export class ApiKeysController {

	constructor(
		private readonly authService: AuthService,
		private readonly apiKeys: ApiKeyService,
	) {}

	@Get("/scopes")
	async scopes(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdminSession(authorization);
		return {
			scopes: API_KEY_SCOPES,
			presets: API_KEY_PRESETS,
		};
	}

	@Get("/")
	async list(@HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdminSession(authorization);
		return this.apiKeys.list();
	}

	@Post("/")
	async create(@BodyParams() request: CreateApiKeyRequest, @HeaderParams("authorization") authorization?: string) {
		const { user } = await this.authService.requireAdminSession(authorization);
		return this.apiKeys.create(user, {
			name: request.name,
			scopes: request.scopes,
			expiresAt: parseExpiresAt(request.expiresAt),
		});
	}

	@Patch("/:id")
	async update(@PathParams("id") id: string, @BodyParams() request: UpdateApiKeyRequest, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdminSession(authorization);
		if (!AuthService.isUuid(id)) {
			throw new NotFound("API key not found.");
		}
		const updated = await this.apiKeys.update(id.toLowerCase(), {
			name: request.name,
			scopes: request.scopes,
			expiresAt: parseExpiresAt(request.expiresAt),
		});
		if (!updated) {
			throw new NotFound("API key not found.");
		}
		return updated;
	}

	@Delete("/:id")
	@Returns(204)
	async revoke(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.authService.requireAdminSession(authorization);
		if (!AuthService.isUuid(id) || !(await this.apiKeys.revoke(id.toLowerCase()))) {
			throw new NotFound("API key not found.");
		}
	}
}
