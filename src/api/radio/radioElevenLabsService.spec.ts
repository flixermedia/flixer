import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizePhraseText, phraseCacheKey, RadioElevenLabsService } from "./radioElevenLabsService.js";
import type { RadioConfig } from "./radioSettingsService.js";

const baseConfig: RadioConfig = {
	enabled: true,
	stationName: "Flixer Radio",
	stationTagline: "Test",
	libraryIds: [],
	folderPrefixes: [],
	idleGraceSeconds: 10,
	audioBitrateKbps: 192,
	djEnabled: true,
	djFrequencyTracks: 2,
	djPersona: "energetic",
	djCustomPrompt: "",
	djSystemPrompt: "",
	djTemperature: 0.75,
	djMaxTokens: 180,
	djStationMentionChance: 0.3,
	djUseLlm: false,
	duckingVolume: 0.18,
	djVoiceVolume: 1.0,
	ttsProvider: "elevenlabs",
	aiVoiceId: "en_US-lessac-medium",
	elevenLabsApiKey: "test-key",
	elevenLabsVoiceId: "voice-1",
	elevenLabsModelId: "eleven_flash_v2_5",
	elevenLabsStability: 0.5,
	elevenLabsSimilarityBoost: 0.75,
	djVoiceSpeed: 1.0,
	crossfadeSeconds: 4,
	avoidRepeatArtist: true,
	genreRotationMinutes: 5,
	cacheReuseGenericPhrases: true,
};

describe("RadioElevenLabsService", () => {
	let tempDataDir: string | null = null;

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		if (tempDataDir) {
			await rm(tempDataDir, { recursive: true, force: true });
			tempDataDir = null;
		}
	});

	it("normalizes whitespace and produces deterministic cache keys", () => {
		expect(normalizePhraseText("  You're   listening to   Flixer Radio!  ")).toBe("You're listening to Flixer Radio!");
		const k1 = phraseCacheKey("v1", "m1", "  Hello   world ");
		const k2 = phraseCacheKey("v1", "m1", "Hello world");
		const k3 = phraseCacheKey("v2", "m1", "Hello world");
		expect(k1).toBe(k2);
		expect(k1).not.toBe(k3);
	});

	it("caches synthesized phrases on disk and reuses on subsequent hits without calling ElevenLabs again", async () => {
		tempDataDir = await mkdtemp(join(tmpdir(), "flixer-radio-tts-"));
		vi.stubEnv("DATA_PATH", tempDataDir);

		const stored: Record<string, any> = {};
		const repo = {
			findOneBy: vi.fn(async ({ cacheKey }: { cacheKey: string }) => stored[cacheKey] ?? null),
			findOne: vi.fn(async () => null),
			find: vi.fn(async () => []),
			update: vi.fn(async ({ id }: { id: string }, patch: Record<string, unknown>) => {
				const entry = Object.values(stored).find((e) => e.id === id);
				if (entry) Object.assign(entry, patch);
			}),
			create: vi.fn((data: any) => ({ id: "phrase-1", ...data })),
			save: vi.fn(async (entity: any) => {
				stored[entity.cacheKey] = entity;
				return entity;
			}),
		};
		const dataSource = { getRepository: () => repo } as any;
		const service = new RadioElevenLabsService(dataSource);

		const fetchMock = vi.fn(async () => new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const first = await service.getOrSynthesizePhrase({
			phraseType: "station_opener",
			text: "You're listening to Flixer Radio!",
			config: baseConfig,
		});
		expect(first).not.toBeNull();
		expect(first!.cacheHit).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const second = await service.getOrSynthesizePhrase({
			phraseType: "station_opener",
			text: "  You're   listening to Flixer Radio! ",
			config: baseConfig,
		});
		expect(second).not.toBeNull();
		expect(second!.cacheHit).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(repo.update).toHaveBeenCalledTimes(1);
	});

	it("for flixer_ai, caches exact phrases but synthesizes fresh wording instead of overriding from track pool", async () => {
		tempDataDir = await mkdtemp(join(tmpdir(), "flixer-radio-piper-"));
		vi.stubEnv("DATA_PATH", tempDataDir);

		const stored: Record<string, any> = {};
		const repo = {
			findOneBy: vi.fn(async ({ cacheKey }: { cacheKey: string }) => stored[cacheKey] ?? null),
			findOne: vi.fn(async () => null),
			find: vi.fn(async () => []),
			update: vi.fn(async () => undefined),
			create: vi.fn((data: any) => ({ id: `phrase-${Object.keys(stored).length + 1}`, ...data })),
			save: vi.fn(async (entity: any) => {
				stored[entity.cacheKey] = entity;
				return entity;
			}),
		};
		const dataSource = { getRepository: () => repo } as any;
		const aiClient = {
			synthesizeTts: vi.fn(async () => Buffer.from([0x52, 0x49, 0x46, 0x46])),
		} as any;
		const service = new RadioElevenLabsService(dataSource, aiClient);
		vi.spyOn(service, "wavToMp3").mockResolvedValue(Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]));

		const aiConfig: RadioConfig = { ...baseConfig, ttsProvider: "flixer_ai" };

		const first = await service.getOrSynthesizePhrase({
			phraseType: "track_intro",
			text: "Next up, Luke Combs with Fast Car.",
			trackId: "track-1",
			config: aiConfig,
		});
		expect(first!.cacheHit).toBe(false);
		expect(aiClient.synthesizeTts).toHaveBeenCalledTimes(1);

		const secondDifferent = await service.getOrSynthesizePhrase({
			phraseType: "track_intro",
			text: "Here comes Luke Combs doing Fast Car.",
			trackId: "track-1",
			config: aiConfig,
		});
		expect(secondDifferent!.cacheHit).toBe(false);
		expect(aiClient.synthesizeTts).toHaveBeenCalledTimes(2);
		expect(repo.findOne).not.toHaveBeenCalled();

		const thirdExact = await service.getOrSynthesizePhrase({
			phraseType: "track_intro",
			text: "Here comes Luke Combs doing Fast Car.",
			trackId: "track-1",
			config: aiConfig,
		});
		expect(thirdExact!.cacheHit).toBe(true);
		expect(aiClient.synthesizeTts).toHaveBeenCalledTimes(2);
	});
});
