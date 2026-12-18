import { Inject, Injectable } from "@tsed/di";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { Setting } from "../../entities/setting.entity.js";

export type RadioDjPersona = "energetic" | "chill" | "classic_fm" | "custom";
export type RadioTtsProvider = "elevenlabs" | "flixer_ai";

export interface RadioConfig {
	enabled: boolean;
	stationName: string;
	stationTagline: string;
	libraryIds: string[];
	folderPrefixes: string[];
	idleGraceSeconds: number;
	audioBitrateKbps: number;
	djEnabled: boolean;
	djFrequencyTracks: number;
	djPersona: RadioDjPersona;
	djCustomPrompt: string;
	djSystemPrompt: string;
	djTemperature: number;
	djMaxTokens: number;
	djStationMentionChance: number;
	djUseLlm: boolean;
	duckingVolume: number;
	djVoiceVolume: number;
	ttsProvider: RadioTtsProvider;
	aiVoiceId: string;
	elevenLabsApiKey: string;
	elevenLabsVoiceId: string;
	elevenLabsModelId: string;
	elevenLabsStability: number;
	elevenLabsSimilarityBoost: number;
	djVoiceSpeed: number;
	crossfadeSeconds: number;
	avoidRepeatArtist: boolean;
	genreRotationMinutes: number;
	cacheReuseGenericPhrases: boolean;
	cacheMaxSizeMb: number;
	cacheAutoDeleteDays: number;
	cacheAutoPruneEnabled: boolean;
}

const RADIO_SETTING_KEYS = [
	"radio_enabled",
	"radio_station_name",
	"radio_station_tagline",
	"radio_library_ids",
	"radio_folder_prefixes",
	"radio_idle_grace_seconds",
	"radio_audio_bitrate_kbps",
	"radio_dj_enabled",
	"radio_dj_frequency_tracks",
	"radio_dj_persona",
	"radio_dj_custom_prompt",
	"radio_dj_system_prompt",
	"radio_dj_temperature",
	"radio_dj_max_tokens",
	"radio_dj_station_mention_chance",
	"radio_dj_use_llm",
	"radio_ducking_volume",
	"radio_dj_voice_volume",
	"radio_tts_provider",
	"radio_ai_voice_id",
	"radio_elevenlabs_api_key",
	"radio_elevenlabs_voice_id",
	"radio_elevenlabs_model_id",
	"radio_elevenlabs_stability",
	"radio_elevenlabs_similarity_boost",
	"radio_dj_voice_speed",
	"radio_crossfade_seconds",
	"radio_avoid_repeat_artist",
	"radio_genre_rotation_minutes",
	"radio_cache_reuse_generic_phrases",
	"radio_cache_max_size_mb",
	"radio_cache_auto_delete_days",
	"radio_cache_auto_prune_enabled",
] as const;

function asString(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function asNumber(value: unknown, fallback: number, min: number, max: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()) : [];
}

/** Reads Flixer Radio configuration from the PostgreSQL settings table. */
@Injectable()
export class RadioSettingsService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	async getConfig(): Promise<RadioConfig> {
		const rows = await runWithoutRls(() => this.dataSource.getRepository(Setting).findBy({ key: In([...RADIO_SETTING_KEYS]) }));
		const map = new Map(rows.map((r) => [r.key, r.value]));
		const personaRaw = map.get("radio_dj_persona");
		const persona: RadioDjPersona = personaRaw === "chill" || personaRaw === "classic_fm" || personaRaw === "custom" ? personaRaw : "energetic";
		const ttsProvider: RadioTtsProvider = map.get("radio_tts_provider") === "flixer_ai" ? "flixer_ai" : "elevenlabs";

		return {
			enabled: map.get("radio_enabled") === true,
			stationName: asString(map.get("radio_station_name"), "Flixer Radio"),
			stationTagline: asString(map.get("radio_station_tagline"), "Your AI-Curated Music Station"),
			libraryIds: asStringArray(map.get("radio_library_ids")),
			folderPrefixes: asStringArray(map.get("radio_folder_prefixes")),
			idleGraceSeconds: asNumber(map.get("radio_idle_grace_seconds"), 10, 2, 300),
			audioBitrateKbps: asNumber(map.get("radio_audio_bitrate_kbps"), 192, 96, 320),
			djEnabled: map.get("radio_dj_enabled") !== false,
			djFrequencyTracks: Math.round(asNumber(map.get("radio_dj_frequency_tracks"), 2, 1, 20)),
			djPersona: persona,
			djCustomPrompt: typeof map.get("radio_dj_custom_prompt") === "string" ? (map.get("radio_dj_custom_prompt") as string) : "",
			djSystemPrompt: typeof map.get("radio_dj_system_prompt") === "string" ? (map.get("radio_dj_system_prompt") as string) : "",
			djTemperature: asNumber(map.get("radio_dj_temperature"), 0.75, 0.1, 1.5),
			djMaxTokens: Math.round(asNumber(map.get("radio_dj_max_tokens"), 180, 60, 400)),
			djStationMentionChance: asNumber(map.get("radio_dj_station_mention_chance"), 0.3, 0, 1),
			djUseLlm: map.get("radio_dj_use_llm") !== false,
			duckingVolume: asNumber(map.get("radio_ducking_volume"), 0.18, 0.05, 0.8),
			djVoiceVolume: asNumber(map.get("radio_dj_voice_volume"), 1.0, 0.1, 2.0),
			ttsProvider,
			aiVoiceId: asString(map.get("radio_ai_voice_id"), "en_US-lessac-medium"),
			elevenLabsApiKey: typeof map.get("radio_elevenlabs_api_key") === "string" ? (map.get("radio_elevenlabs_api_key") as string).trim() : "",
			elevenLabsVoiceId: typeof map.get("radio_elevenlabs_voice_id") === "string" ? (map.get("radio_elevenlabs_voice_id") as string).trim() : "",
			elevenLabsModelId: asString(map.get("radio_elevenlabs_model_id"), "eleven_flash_v2_5"),
			elevenLabsStability: asNumber(map.get("radio_elevenlabs_stability"), 0.5, 0, 1),
			elevenLabsSimilarityBoost: asNumber(map.get("radio_elevenlabs_similarity_boost"), 0.75, 0, 1),
			djVoiceSpeed: asNumber(map.get("radio_dj_voice_speed"), 1.0, 0.7, 1.5),
			crossfadeSeconds: asNumber(map.get("radio_crossfade_seconds"), 4, 0, 12),
			avoidRepeatArtist: map.get("radio_avoid_repeat_artist") !== false,
			genreRotationMinutes: Math.round(asNumber(map.get("radio_genre_rotation_minutes"), 5, 0, 120)),
			cacheReuseGenericPhrases: map.get("radio_cache_reuse_generic_phrases") !== false,
			cacheMaxSizeMb: Math.round(asNumber(map.get("radio_cache_max_size_mb"), 500, 0, 102400)),
			cacheAutoDeleteDays: Math.round(asNumber(map.get("radio_cache_auto_delete_days"), 30, 0, 3650)),
			cacheAutoPruneEnabled: map.get("radio_cache_auto_prune_enabled") !== false,
		};
	}

	async getOrCreateManualStreamKey(): Promise<string> {
		const repo = this.dataSource.getRepository(Setting);
		const row = await repo.findOneBy({ key: "radio_manual_stream_key" });
		if (row && typeof row.value === "string" && row.value.trim().length >= 16) {
			return row.value.trim();
		}
		return this.regenerateManualStreamKey();
	}

	async regenerateManualStreamKey(): Promise<string> {
		const key = `flx_${randomBytes(18).toString("hex")}`;
		const repo = this.dataSource.getRepository(Setting);
		const existing = await repo.findOneBy({ key: "radio_manual_stream_key" });
		if (existing) {
			existing.value = key;
			await repo.save(existing);
		} else {
			await repo.save(repo.create({ key: "radio_manual_stream_key", value: key, isPublic: false }));
		}
		return key;
	}

	async verifyManualStreamKey(candidate: string): Promise<boolean> {
		const expected = await this.getOrCreateManualStreamKey();
		const a = Buffer.from(candidate.trim());
		const b = Buffer.from(expected);
		return a.length === b.length && timingSafeEqual(a, b);
	}

	async getRtmpPublicUrl(): Promise<string> {
		const row = await runWithoutRls(() => this.dataSource.getRepository(Setting).findOneBy({ key: "radio_rtmp_public_url" }));
		return typeof row?.value === "string" ? row.value.trim().replace(/\/+$/, "") : "";
	}
}
