import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveUpdaterToken, isNewer, parseVersion, UpdateService } from "./updateService.js";
import { version } from "../../config/config.js";
import { VersionController } from "./versionController.js";

describe("deriveUpdaterToken", () => {
	it("matches the updater's HMAC derivation", () => {
		expect(deriveUpdaterToken("secret")).toBe("d171f4d65c41290afa1ba74b5aebaccc3ee1a6c7811ec0e9ddeaa6433180b65c");
		expect(deriveUpdaterToken("")).toBeUndefined();
	});
});

describe("update versions", () => {
	it("reports explicit development API builds without changing release versions", async () => {
		const repository = { findOneBy: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue(undefined) };
		const updater = { token: () => undefined };
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
		try {
			vi.stubEnv("FLIXER_DEVELOPMENT_BUILD", "true");
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, updater as never);
			expect(new VersionController().get().version).toBe(`${version}-dev`);
			expect((await service.status()).components).toContainEqual(expect.objectContaining({ id: "flixer", installed: `${version}-dev`, updateAvailable: false }));
			vi.stubEnv("FLIXER_DEVELOPMENT_BUILD", "");
			expect(new VersionController().get().version).toBe(version);
			expect((await service.status()).components).toContainEqual(expect.objectContaining({ id: "flixer", installed: version }));
		} finally {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		}
	});

	it("parses stable versions only", () => {
		expect(parseVersion("v1.2.3")).toEqual([1, 2, 3]);
		expect(parseVersion("0.10.0")).toEqual([0, 10, 0]);
		expect(parseVersion("dev")).toBeNull();
		expect(parseVersion("1.2.3-beta")).toBeNull();
		expect(parseVersion(null)).toBeNull();
	});

	it("compares numerically, not as text", () => {
		expect(isNewer("0.10.0", "0.9.5")).toBe(true);
		expect(isNewer("1.0.0", "0.99.99")).toBe(true);
		expect(isNewer("1.2.3", "1.2.3")).toBe(false);
		expect(isNewer("1.2.2", "1.2.3")).toBe(false);
	});

	it("uses validated public release redirects when GitHub rate limits the API", async () => {
		const repository = { findOneBy: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue(undefined) };
		const updater = { token: () => undefined };
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.startsWith("https://api.github.com/")) {
					return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
				}
				if (url.startsWith("https://github.com/")) {
					const repo = new URL(url).pathname.split("/")[2];
					const target = repo === "flixer-ai" ? `/flixermedia/${repo}/releases` : repo === "flixer-logger" ? "https://example.com/flixermedia/flixer-logger/releases/tag/v9.0.0" : `/flixermedia/${repo}/releases/tag/v1.2.3`;
					return new Response(null, { status: 302, headers: { location: target } });
				}
				return Response.json({});
			}),
		);
		try {
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, updater as never);
			const status = await service.status(true);
			expect(status.components).toContainEqual(expect.objectContaining({ id: "flixer", latest: "1.2.3" }));
			expect(status.components).toContainEqual(expect.objectContaining({ id: "ai", latest: null }));
			expect(status.components).toContainEqual(expect.objectContaining({ id: "logger", latest: null }));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("keeps the previous version for an individual failed lookup", async () => {
		const repository = { findOneBy: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue(undefined) };
		const updater = { token: () => undefined };
		let failing = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.includes("flixer-ai/releases/latest")) {
					return failing ? new Response("", { status: 503 }) : Response.json({ tag_name: "v1.2.3" });
				}
				if (url.startsWith("https://api.github.com/")) return new Response("", { status: 404 });
				return Response.json({});
			}),
		);
		try {
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, updater as never);
			expect((await service.status(true)).components).toContainEqual(expect.objectContaining({ id: "ai", latest: "1.2.3" }));
			failing = true;
			expect((await service.status(true)).components).toContainEqual(expect.objectContaining({ id: "ai", latest: "1.2.3" }));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	describe("updater capabilities", () => {
		afterEach(() => vi.unstubAllGlobals());

		it("disables updates for native development while preserving Compose support", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
			const repository = { findOneBy: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue(undefined) };
			const updater = {
				token: () => "token",
				call: vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: { mode: "development", state: { run: null } } }))),
			};
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, updater as never);
			expect(await service.status()).toMatchObject({ updaterReachable: true, updaterMode: "development", canApply: false });
			await expect(service.apply()).rejects.toThrow("Native development checkouts");
			updater.call.mockImplementation(async () => new Response(JSON.stringify({ data: { mode: "systemd", state: { run: null } } })));
			expect(await service.status()).toMatchObject({ updaterReachable: true, updaterMode: "systemd", canApply: true });
			updater.call.mockImplementation(async () => new Response(JSON.stringify({ data: { state: { run: null } } })));
			expect(await service.status()).toMatchObject({ updaterReachable: true, updaterMode: "compose", canApply: true });
		});
	});

	it("never treats development builds or missing versions as outdated", () => {
		expect(isNewer("9.9.9", "dev")).toBe(false);
		expect(isNewer(null, "1.0.0")).toBe(false);
		expect(isNewer("1.0.0", undefined)).toBe(false);
	});

	describe("beta channel", () => {
		afterEach(() => vi.unstubAllGlobals());

		it("compares dev-<sha> tags on beta and allows switching back to stable", () => {
			expect(isNewer("dev-abc1234", "1.2.3", "beta")).toBe(true);
			expect(isNewer("dev-def5678", "dev-abc1234", "beta")).toBe(true);
			expect(isNewer("dev-abc1234", "dev-abc1234", "beta")).toBe(false);
			expect(isNewer("1.2.3", "dev-abc1234", "stable")).toBe(true);
		});

		it("gates beta channel selection behind beta_program entitlement", async () => {
			const repository = { findOneBy: vi.fn().mockResolvedValue(null), save: vi.fn(), insert: vi.fn(), update: vi.fn() };
			const cloudEntitlements = {
				requireFeature: vi.fn().mockRejectedValue(new Error("Missing beta_program")),
				hasFeature: vi.fn().mockResolvedValue(false),
			};
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, { token: () => undefined } as never, cloudEntitlements as never);
			await expect(service.setChannel("beta")).rejects.toThrow("Missing beta_program");
			expect(cloudEntitlements.requireFeature).toHaveBeenCalledWith("beta_program");
		});

		it("fetches beta manifest and sends registryAuth + ghcr.io images to updater", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
			const repository = {
				findOneBy: vi.fn().mockImplementation(async ({ key }: { key: string }) => (key === "updates_channel" ? { key, value: "beta" } : null)),
				update: vi.fn().mockResolvedValue(undefined),
			};
			const updater = {
				token: () => "token",
				call: vi.fn().mockImplementation(async (path: string) => {
					if (path === "/api/v1/system/status") {
						return new Response(JSON.stringify({ data: { version: "dev-0000001", mode: "compose", state: { run: null } } }));
					}
					return new Response(JSON.stringify({ data: { id: "run-1", status: "running", step: "starting", targets: {}, previous: {}, backup: null, error: null, log: [] } }));
				}),
			};
			const cloudEntitlements = {
				hasFeature: vi.fn().mockResolvedValue(true),
				fetchBetaManifest: vi.fn().mockResolvedValue({
					channel: "beta",
					components: {
						flixer: { id: "flixer", repo: "flixermedia/flixer", image: "ghcr.io/flixermedia/flixer-dev", tag: "dev-abc1234", sha: "abc1234", committedAt: null },
						updater: { id: "updater", repo: "flixermedia/flixer-updater", image: "ghcr.io/flixermedia/flixer-updater-dev", tag: "dev-def5678", sha: "def5678", committedAt: null },
					},
				}),
				fetchBetaRegistryToken: vi.fn().mockResolvedValue({ registry: "ghcr.io", username: "x-access-token", token: "ghs_test", expiresAt: "2026-12-01T22:00:00Z" }),
			};
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, updater as never, cloudEntitlements as never);
			const status = await service.status(true);
			expect(status.channel).toBe("beta");
			expect(status.betaEntitled).toBe(true);
			expect(status.components).toContainEqual(expect.objectContaining({ id: "flixer", latest: "dev-abc1234", updateAvailable: true }));
			expect(status.components).toContainEqual(expect.objectContaining({ id: "updater", installed: "dev-0000001", latest: "dev-def5678", updateAvailable: true }));
		});

		it("uses deb version and debAssets when updaterMode is systemd on beta", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
			const repository = {
				findOneBy: vi.fn().mockImplementation(async ({ key }: { key: string }) => (key === "updates_channel" ? { key, value: "beta" } : null)),
				update: vi.fn().mockResolvedValue(undefined),
			};
			const updater = {
				token: () => "token",
				call: vi.fn().mockImplementation(async (path: string) => {
					if (path === "/api/v1/system/status") {
						return new Response(JSON.stringify({ data: { version: "0.1.0", mode: "systemd", state: { run: null } } }));
					}
					return new Response(JSON.stringify({ data: { id: "run-2", status: "running", step: "starting", targets: {}, previous: {}, backup: null, error: null, log: [] } }));
				}),
			};
			const cloudEntitlements = {
				hasFeature: vi.fn().mockResolvedValue(true),
				fetchBetaManifest: vi.fn().mockResolvedValue({
					channel: "beta",
					components: {
						flixer: {
							id: "flixer",
							repo: "flixermedia/flixer",
							image: "ghcr.io/flixermedia/flixer-dev",
							tag: "dev-abc1234",
							sha: "abc1234",
							committedAt: null,
							deb: { version: "1.13.21+dev.42.abc1234", assets: { amd64: "https://api.github.com/repos/flixermedia/flixer-apt-beta/releases/assets/101" } },
						},
					},
				}),
				fetchBetaRegistryToken: vi.fn().mockResolvedValue({ registry: "github-releases", username: "x-access-token", token: "ghs_apt", expiresAt: "2026-12-01T22:00:00Z" }),
			};
			const service = new UpdateService({ getRepository: () => repository } as never, {} as never, updater as never, cloudEntitlements as never);
			const status = await service.status(true);
			expect(status.updaterMode).toBe("systemd");
			expect(status.components).toContainEqual(expect.objectContaining({ id: "flixer", latest: "1.13.21+dev.42.abc1234", updateAvailable: true }));
		});
	});
});
