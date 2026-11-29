import { describe, expect, it, vi } from "vitest";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { MusicQueueService, MAX_MUSIC_QUEUE_ITEMS } from "./musicQueueService.js";

describe("MusicQueueService", () => {
	it("rejects replaceQueue exceeding MAX_MUSIC_QUEUE_ITEMS", async () => {
		const service = new MusicQueueService({} as never);
		const entries = Array.from({ length: MAX_MUSIC_QUEUE_ITEMS + 1 }, (_, i) => ({ itemId: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}` }));
		await expect(service.replaceQueue("user-1", entries)).rejects.toBeInstanceOf(BadRequest);
	});

	it("rejects reorderQueue with duplicate entryIds", async () => {
		const service = new MusicQueueService({} as never);
		await expect(service.reorderQueue("user-1", ["a", "a"])).rejects.toBeInstanceOf(BadRequest);
	});

	it("rejects addItems when no playable tracks are found", async () => {
		const find = vi.fn().mockResolvedValue([]);
		const dataSource = { getRepository: vi.fn(() => ({ find })) } as never;
		const service = new MusicQueueService(dataSource);
		await expect(service.addItems("user-1", ["00000000-0000-0000-0000-000000000001"], "next")).rejects.toBeInstanceOf(NotFound);
	});

	it("rejects saveAsPlaylist when name is blank", async () => {
		const service = new MusicQueueService({} as never);
		await expect(service.saveAsPlaylist("user-1", "   ")).rejects.toBeInstanceOf(BadRequest);
	});
});
