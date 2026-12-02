import { describe, expect, it, vi } from "vitest";
import type { DataSource } from "typeorm";
import type { User } from "../../entities/user.entity.js";
import { ApiKeyService } from "./apiKeyService.js";

function makeService(storedKey: Record<string, unknown> | null = null) {
	const repo = {
		findOne: vi.fn().mockResolvedValue(storedKey),
		update: vi.fn().mockResolvedValue({ affected: 1 }),
		create: vi.fn((input) => input),
		save: vi.fn(async (input) => ({ ...input, createdAt: new Date("2026-01-01T00:00:00Z") })),
		delete: vi.fn().mockResolvedValue({ affected: 1 }),
	};
	const dataSource = {
		getRepository: vi.fn(() => repo),
	} as unknown as DataSource;
	return { service: new ApiKeyService(dataSource), repo };
}

const owner = {
	id: "00000000-0000-4000-8000-000000000001",
	username: "admin",
	displayName: "Admin",
	role: "admin",
	disabledAt: null,
} as User;

describe("ApiKeyService", () => {
	it("creates a scoped key with normalized scopes and expiration", async () => {
		const { service } = makeService();
		const expiresAt = new Date(Date.now() + 86_400_000);
		const created = await service.create(owner, {
			name: "Automation",
			scopes: ["media:read", "libraries:write", "media:read"],
			expiresAt,
		});

		expect(created.secret.startsWith("flx_")).toBe(true);
		expect(created.scopes).toEqual(["media:read", "libraries:write"]);
		expect(created.expiresAt).toEqual(expiresAt);
	});

	it("rejects unknown scopes and past expiration dates", async () => {
		const { service } = makeService();
		await expect(service.create(owner, { name: "Bad", scopes: ["unknown:scope"] })).rejects.toThrow("Unknown API key scope");
		await expect(service.create(owner, { name: "Past", expiresAt: new Date(Date.now() - 10_000) })).rejects.toThrow("future");
	});

	it("rejects expired keys during authentication", async () => {
		const { service } = makeService({
			id: "k1",
			userId: owner.id,
			user: owner,
			scopes: ["media:read"],
			expiresAt: new Date(Date.now() - 1000),
			lastUsedAt: null,
		});

		await expect(service.authenticateWithKey("flx_secret")).rejects.toThrow("expired");
	});

	it("authenticates valid scoped keys", async () => {
		const { service } = makeService({
			id: "k1",
			userId: owner.id,
			user: owner,
			scopes: ["media:read"],
			expiresAt: new Date(Date.now() + 60_000),
			lastUsedAt: new Date(),
		});

		const result = await service.authenticateWithKey("flx_secret");
		expect(result.user.id).toBe(owner.id);
		expect(result.key.scopes).toEqual(["media:read"]);
	});
});
