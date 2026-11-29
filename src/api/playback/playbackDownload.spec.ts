import { describe, expect, it, vi } from "vitest";
import { PlaybackService } from "./playbackService.js";

function makeService(user: { role: string; downloadAccess: string } | null, settingValue: unknown) {

	const dataSource = {
		getRepository: vi.fn((entity: { name?: string }) => {
			if (entity.name === "User") return { findOneBy: vi.fn().mockResolvedValue(user) };
			if (entity.name === "Setting") return { findOneBy: vi.fn().mockResolvedValue(settingValue === undefined ? null : { value: settingValue }) };
			return { findOneBy: vi.fn().mockResolvedValue(null) };
		}),
	} as never;
	return new PlaybackService({} as never, {} as never, {} as never, {} as never, dataSource, {} as never, {} as never, {} as never);

}

describe("PlaybackService.downloadAllowed", () => {
	it("respects per-user allow/deny overrides", async () => {
		await expect(makeService({ role: "user", downloadAccess: "allow" }, "nobody").downloadAllowed("u1")).resolves.toBe(true);
		await expect(makeService({ role: "admin", downloadAccess: "deny" }, "everyone").downloadAllowed("u1")).resolves.toBe(false);
	});

	it("falls back to downloads_access policy when inherit", async () => {
		await expect(makeService({ role: "user", downloadAccess: "inherit" }, undefined).downloadAllowed("u1")).resolves.toBe(true);
		await expect(makeService({ role: "user", downloadAccess: "inherit" }, "admins").downloadAllowed("u1")).resolves.toBe(false);
		await expect(makeService({ role: "admin", downloadAccess: "inherit" }, "admins").downloadAllowed("u1")).resolves.toBe(true);
		await expect(makeService({ role: "admin", downloadAccess: "inherit" }, "nobody").downloadAllowed("u1")).resolves.toBe(false);
	});
});
