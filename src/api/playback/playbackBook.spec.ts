import { describe, expect, it, vi } from "vitest";
import { PlaybackService } from "./playbackService.js";
import { appConfig } from "../../config/store/appConfig.js";

describe("PlaybackService book delivery", () => {
	it("issues a signed /streamer/books/ URL for book items", async () => {
		const secretSpy = vi.spyOn(appConfig(), "get").mockImplementation((key: string) => {
			if (key === "appSecret") return "0123456789abcdef0123456789abcdef";
			if (key === "streamerPublicUrl") return "";
			return undefined as never;
		});
		const item = {
			id: "book-1",
			type: "book",
			title: "Dune",
			isPlaceholder: false,
			rootId: "root-1",
			relativePath: "Frank Herbert/Dune.epub",
		};
		const dataSource = {
			getRepository: vi.fn().mockImplementation((entity: { name?: string }) => {
				if (entity?.name === "User") {
					return { findOneByOrFail: vi.fn().mockResolvedValue({ id: "user-1", allowOriginal: true }) };
				}
				return { findOneBy: vi.fn().mockResolvedValue(item) };
			}),
		} as never;
		const access = {
			resolve: vi.fn().mockResolvedValue({ userId: "user-1" }),
			assertPlayable: vi.fn().mockResolvedValue(undefined),
		} as never;
		const auth = { getAuthenticatedUser: vi.fn().mockResolvedValue({ id: "user-1" }) } as never;
		const entitlements = { contextFor: vi.fn().mockResolvedValue(null) } as never;
		const service = new PlaybackService(auth, {} as never, {} as never, {} as never, dataSource, {} as never, access, entitlements, {} as never);
		vi.spyOn(service, "originalAllowed").mockResolvedValue(true);

		try {
			const result = await service.createBookDeliveryInfo("book-1", "Bearer tok");
			expect(result.id).toBe("book-1");
			expect(result.format).toBe("epub");
			expect(result.url).toMatch(/^\/streamer\/api\/v1\/books\/[^.]+\.[^.]+\.[^.]+$/);
		} finally {
			secretSpy.mockRestore();
		}
	});
});
