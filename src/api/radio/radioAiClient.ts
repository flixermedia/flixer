import { Injectable } from "@tsed/di";
import { $log } from "@tsed/logger";
import { appConfig } from "../../config/store/appConfig.js";
import type { RadioDjPersona } from "./radioSettingsService.js";

export interface RadioTrackCandidateDto {
	id: string;
	title: string;
	artist?: string | null;
	album?: string | null;
	year?: number | null;
	genres: string[];
	lufs?: number | null;
	bpm?: number | null;
	duration_seconds?: number | null;
}

export interface RadioScoredTrackDto {
	id: string;
	score: number;
	reason?: string | null;
}

export interface RadioDjScriptResult {
	station_opener: string | null;
	track_outro: string | null;
	bridge: string | null;
	track_intro: string;
	station_closer: string | null;
	generator: "llm" | "template";
}

export interface AiTtsVoiceDto {
	voiceId: string;
	name: string;
	language: string;
	downloaded: boolean;
}

const AI_RADIO_TIMEOUT_MS = 20_000;
const AI_TTS_TIMEOUT_MS = 120_000;

/** Client for flixer-ai radio continuity and DJ script generation endpoints. */
@Injectable()
export class RadioAiClient {

	async listTtsVoices(): Promise<AiTtsVoiceDto[]> {
		const aiUrl = appConfig().get("aiUrl");
		const appSecret = appConfig().get("appSecret");
		if (!aiUrl || !appSecret) {
			throw new Error("flixer-ai URL or appSecret is not configured.");
		}
		const response = await fetch(new URL("/api/v1/radio/tts/voices", aiUrl), {
			headers: { "x-flixer-internal-token": appSecret },
			signal: AbortSignal.timeout(AI_RADIO_TIMEOUT_MS),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			throw new Error(`flixer-ai returned ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
		}
		const raw = (await response.json()) as { data?: { items?: AiTtsVoiceDto[]; voices?: AiTtsVoiceDto[] } };
		const payload = raw.data ?? (raw as unknown as { items?: AiTtsVoiceDto[]; voices?: AiTtsVoiceDto[] });
		return payload.items ?? payload.voices ?? [];
	}

	async synthesizeTts(text: string, voiceId: string, allowDownloads = true): Promise<Buffer> {
		const aiUrl = appConfig().get("aiUrl");
		const appSecret = appConfig().get("appSecret");
		if (!aiUrl || !appSecret) {
			throw new Error("flixer-ai URL or appSecret is not configured.");
		}
		const response = await fetch(new URL("/api/v1/radio/tts/synthesize", aiUrl), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-flixer-internal-token": appSecret,
			},
			body: JSON.stringify({
				text,
				voice_id: voiceId,
				allow_downloads: allowDownloads,
			}),
			signal: AbortSignal.timeout(AI_TTS_TIMEOUT_MS),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			throw new Error(detail || `flixer-ai TTS returned ${response.status}`);
		}
		return Buffer.from(await response.arrayBuffer());
	}

	async selectNextTracks(
		currentTrack: RadioTrackCandidateDto | null,
		recentTracks: RadioTrackCandidateDto[],
		candidates: RadioTrackCandidateDto[],
		limit = 5,
		options?: { avoidRepeatArtist?: boolean; targetGenre?: string | null },
	): Promise<{ items: RadioScoredTrackDto[]; modelUsed: string } | null> {
		try {
			const res = await this.post<{ items: RadioScoredTrackDto[]; modelUsed?: string; model_used?: string }>("/api/v1/radio/next-tracks", {
				current_track: currentTrack,
				recent_tracks: recentTracks,
				candidates,
				limit,
				avoid_repeat_artist: options?.avoidRepeatArtist ?? true,
				target_genre: options?.targetGenre ?? null,
			});
			return { items: res.items ?? [], modelUsed: res.modelUsed ?? res.model_used ?? "unknown" };
		} catch (error) {
			$log.warn("flixer-ai radio next-tracks failed, using local fallback: %s", error instanceof Error ? error.message : String(error));
			return null;
		}
	}

	async generateDjScript(params: {
		stationName: string;
		previousTrack: RadioTrackCandidateDto | null;
		nextTrack: RadioTrackCandidateDto;
		previousDjScript?: string | null;
		persona: RadioDjPersona;
		customPrompt?: string;
		systemPrompt?: string;
		temperature?: number;
		maxTokens?: number;
		useLlm: boolean;
		allowDownloads: boolean;
		includeOpener: boolean;
		includeCloser: boolean;
	}): Promise<RadioDjScriptResult | null> {
		try {
			return await this.post<RadioDjScriptResult>("/api/v1/radio/dj-script", {
				station_name: params.stationName,
				previous_track: params.previousTrack,
				next_track: params.nextTrack,
				previous_dj_script: params.previousDjScript ?? null,
				persona: params.persona,
				custom_prompt: params.customPrompt || null,
				system_prompt: params.systemPrompt || null,
				temperature: params.temperature ?? 0.75,
				max_tokens: params.maxTokens ?? 180,
				use_llm: params.useLlm,
				allow_downloads: params.allowDownloads,
				include_opener: params.includeOpener,
				include_closer: params.includeCloser,
			});
		} catch (error) {
			$log.warn("flixer-ai radio dj-script failed, using local fallback: %s", error instanceof Error ? error.message : String(error));
			return null;
		}
	}

	private async post<T>(path: string, body: unknown): Promise<T> {
		const aiUrl = appConfig().get("aiUrl");
		const appSecret = appConfig().get("appSecret");
		if (!aiUrl || !appSecret) {
			throw new Error("flixer-ai URL or appSecret is not configured.");
		}
		const target = new URL(path, aiUrl);
		const response = await fetch(target, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-flixer-internal-token": appSecret,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(AI_RADIO_TIMEOUT_MS),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			throw new Error(`flixer-ai returned ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
		}
		const raw = (await response.json()) as { data?: T };
		return (raw && typeof raw === "object" && "data" in raw ? raw.data : raw) as T;
	}
}
