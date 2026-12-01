import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { MediaItem } from "../../entities/mediaItem.entity.js";
import { decompressBuddyPayload, parseRetryAfterMs } from "./buddyHttpClient.js";
import { sanitizeMediaItemForBuddy } from "./buddySyncService.js";

describe("Scalable Buddy Sync primitives", () => {
	it("decompresses gzip payloads and parses Retry-After headers", () => {
		const json = JSON.stringify({ items: [{ id: "1", title: "Batman" }], hasMore: false });
		const compressed = gzipSync(Buffer.from(json, "utf8"));
		const decompressed = decompressBuddyPayload(compressed, "gzip").toString("utf8");
		expect(decompressed).toBe(json);

		expect(parseRetryAfterMs("5")).toBe(5000);
		expect(parseRetryAfterMs("999")).toBe(120_000);
		expect(parseRetryAfterMs(undefined)).toBeUndefined();
	});

	it("slims heavy technical stream/chapter arrays while preserving metadata and images", () => {
		const item = {
			id: "item-1",
			libraryId: "lib-1",
			parentId: null,
			type: "movie",
			title: "The Dark Knight",
			sortTitle: "Dark Knight",
			year: 2008,
			seasonNumber: null,
			episodeNumber: null,
			providerIds: { tmdb: "155" },
			metadata: { overview: "Gotham", genres: ["Action"] },
			images: [{ type: "poster", blurhash: "LKO2?U" }],
			technical: {
				container: "mkv",
				videoCodec: "hevc",
				audioCodec: "eac3",
				width: 3840,
				height: 2160,
				duration: 9120,
				streams: new Array(20).fill({ codec: "subrip" }),
				chapters: new Array(50).fill({ title: "Chapter" }),
			},
			updatedAt: new Date("2026-11-30T00:00:00.000Z"),
		} as unknown as MediaItem;

		const dto = sanitizeMediaItemForBuddy(item);
		expect(dto.technical).toEqual({
			container: "mkv",
			videoCodec: "hevc",
			audioCodec: "eac3",
			width: 3840,
			height: 2160,
			hdr: null,
			duration: 9120,
		});
		expect((dto.technical as Record<string, unknown>).streams).toBeUndefined();
		expect(dto.metadata).toEqual({ overview: "Gotham", genres: ["Action"] });
		expect(dto.images).toHaveLength(1);
	});
});
