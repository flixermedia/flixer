import { BadRequest, ServiceUnavailable } from "@tsed/exceptions";
import { Inject, Injectable } from "@tsed/di";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { Setting } from "../../entities/setting.entity.js";
import { appConfig } from "../../config/store/appConfig.js";
import { aiSignature } from "./aiAuth.js";
import type { UpdateAiConfigurationRequest } from "./aiAdminRequests.js";

const AI_SETTING_KEYS = {
	enabled: "ai_enabled",
	profile: "ai_profile",
	allowDownloads: "ai_allow_downloads",
	cacheRefreshIntervalMinutes: "ai_cache_refresh_interval_minutes",
	karaokeEnabled: "ai_karaoke_enabled",
	karaokeModel: "ai_karaoke_model",
	karaokeCacheMaxGb: "ai_karaoke_cache_max_gb",
	computeMode: "ai_compute_mode",
	gpuDeviceIndex: "ai_gpu_device_index",
	cpuThreads: "ai_cpu_threads",
	cudaVersion: "ai_cuda_version",
	karaokeStemFormat: "ai_karaoke_stem_format",
	karaokeIdleUnloadSeconds: "ai_karaoke_idle_unload_seconds",
	lyricsSyncEnabled: "ai_lyrics_sync_enabled",
	lyricsSyncModel: "ai_lyrics_sync_model",
	lyricsSyncComputeType: "ai_lyrics_sync_compute_type",
	lyricsSyncIdleUnloadSeconds: "ai_lyrics_sync_idle_unload_seconds",
	radioDjIdleUnloadSeconds: "ai_radio_dj_idle_unload_seconds",
} as const;
const PROFILE_NAMES = ["auto", "classic", "micro", "mini"] as const;
const COMPUTE_MODES = ["auto", "gpu", "cpu"] as const;
const CUDA_VERSIONS = ["auto", "cu121", "cu124", "cu126", "cu128", "latest"] as const;
const KARAOKE_STEM_FORMATS = ["opus", "m4a", "mp3"] as const;
const LYRICS_SYNC_MODELS = ["tiny", "base", "small", "medium", "large-v3"] as const;
const LYRICS_SYNC_COMPUTE_TYPES = ["auto", "float16", "int8"] as const;
const DEFAULT_KARAOKE_MODEL = "UVR-MDX-NET-Inst_HQ_3.onnx";

export interface AiAdminConfiguration {
	enabled: boolean;
	profile: (typeof PROFILE_NAMES)[number];
	allowDownloads: boolean;
	cacheRefreshIntervalMinutes: number;
	karaokeEnabled: boolean;
	karaokeModel: string;
	karaokeCacheMaxGb: number;
	karaokeStemFormat: (typeof KARAOKE_STEM_FORMATS)[number];
	karaokeIdleUnloadSeconds: number;
	lyricsSyncEnabled: boolean;
	lyricsSyncModel: (typeof LYRICS_SYNC_MODELS)[number];
	lyricsSyncComputeType: (typeof LYRICS_SYNC_COMPUTE_TYPES)[number];
	lyricsSyncIdleUnloadSeconds: number;
	radioDjIdleUnloadSeconds: number;
	computeMode: (typeof COMPUTE_MODES)[number];
	gpuDeviceIndex: number | null;
	cpuThreads: number;
	cudaVersion: (typeof CUDA_VERSIONS)[number];
}

export interface AiGpuDeviceInfo {
	index: number;
	name: string;
	memoryMb: number | null;
}

export interface AiGpuStatus {
	gpuDetected: boolean;
	gpus?: AiGpuDeviceInfo[];
	cpuCores?: number;
	driverCudaVersion?: string | null;
	cudaVersion?: (typeof CUDA_VERSIONS)[number];
	installedCudaVersion?: string | null;
	computeMode?: (typeof COMPUTE_MODES)[number];
	gpuDeviceIndex?: number | null;
	cpuThreads?: number;
	installed: boolean;
	aiAllowed: boolean;
	status: "not_needed" | "not_installed" | "installing" | "ready" | "failed";
	progress: number;
	stage: string;
	error: string | null;
	requiresRestart: boolean;
}

@Injectable()
export class AiAdminService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	async configuration(): Promise<AiAdminConfiguration> {
		const rows = await runWithoutRls(() =>
			this.dataSource.getRepository(Setting).findBy({
				key: In(Object.values(AI_SETTING_KEYS)),
			}),
		);
		const values = new Map(rows.map(({ key, value }) => [key, value]));
		const profile = values.get(AI_SETTING_KEYS.profile);
		const enabled = values.get(AI_SETTING_KEYS.enabled);
		const allowDownloads = values.get(AI_SETTING_KEYS.allowDownloads);
		const cacheRefreshIntervalMinutes = values.get(AI_SETTING_KEYS.cacheRefreshIntervalMinutes);
		const karaokeEnabled = values.get(AI_SETTING_KEYS.karaokeEnabled);
		const karaokeModel = values.get(AI_SETTING_KEYS.karaokeModel);
		const karaokeCacheMaxGb = values.get(AI_SETTING_KEYS.karaokeCacheMaxGb);
		const computeMode = values.get(AI_SETTING_KEYS.computeMode);
		const gpuDeviceIndex = values.get(AI_SETTING_KEYS.gpuDeviceIndex);
		const cpuThreads = values.get(AI_SETTING_KEYS.cpuThreads);
		const cudaVersion = values.get(AI_SETTING_KEYS.cudaVersion);
		const karaokeStemFormat = values.get(AI_SETTING_KEYS.karaokeStemFormat);
		const karaokeIdleUnloadSeconds = values.get(AI_SETTING_KEYS.karaokeIdleUnloadSeconds);
		const lyricsSyncEnabled = values.get(AI_SETTING_KEYS.lyricsSyncEnabled);
		const lyricsSyncModel = values.get(AI_SETTING_KEYS.lyricsSyncModel);
		const lyricsSyncComputeType = values.get(AI_SETTING_KEYS.lyricsSyncComputeType);
		const lyricsSyncIdleUnloadSeconds = values.get(AI_SETTING_KEYS.lyricsSyncIdleUnloadSeconds);
		const radioDjIdleUnloadSeconds = values.get(AI_SETTING_KEYS.radioDjIdleUnloadSeconds);
		return {
			enabled: enabled === true,
			profile: typeof profile === "string" && PROFILE_NAMES.includes(profile as AiAdminConfiguration["profile"]) ? (profile as AiAdminConfiguration["profile"]) : "auto",
			allowDownloads: allowDownloads !== false,
			cacheRefreshIntervalMinutes: typeof cacheRefreshIntervalMinutes === "number" && Number.isInteger(cacheRefreshIntervalMinutes) && cacheRefreshIntervalMinutes >= 1 && cacheRefreshIntervalMinutes <= 1440 ? cacheRefreshIntervalMinutes : 10,
			karaokeEnabled: karaokeEnabled !== false,
			karaokeModel: typeof karaokeModel === "string" && karaokeModel.trim() ? karaokeModel.trim() : DEFAULT_KARAOKE_MODEL,
			karaokeCacheMaxGb: typeof karaokeCacheMaxGb === "number" && Number.isFinite(karaokeCacheMaxGb) && karaokeCacheMaxGb >= 1 && karaokeCacheMaxGb <= 500 ? karaokeCacheMaxGb : 10,
			karaokeStemFormat: typeof karaokeStemFormat === "string" && KARAOKE_STEM_FORMATS.includes(karaokeStemFormat as AiAdminConfiguration["karaokeStemFormat"]) ? (karaokeStemFormat as AiAdminConfiguration["karaokeStemFormat"]) : "opus",
			karaokeIdleUnloadSeconds: typeof karaokeIdleUnloadSeconds === "number" && Number.isInteger(karaokeIdleUnloadSeconds) && karaokeIdleUnloadSeconds >= 0 && karaokeIdleUnloadSeconds <= 86400 ? karaokeIdleUnloadSeconds : 0,
			lyricsSyncEnabled: lyricsSyncEnabled !== false,
			lyricsSyncModel: typeof lyricsSyncModel === "string" && LYRICS_SYNC_MODELS.includes(lyricsSyncModel as AiAdminConfiguration["lyricsSyncModel"]) ? (lyricsSyncModel as AiAdminConfiguration["lyricsSyncModel"]) : "base",
			lyricsSyncComputeType: typeof lyricsSyncComputeType === "string" && LYRICS_SYNC_COMPUTE_TYPES.includes(lyricsSyncComputeType as AiAdminConfiguration["lyricsSyncComputeType"]) ? (lyricsSyncComputeType as AiAdminConfiguration["lyricsSyncComputeType"]) : "auto",
			lyricsSyncIdleUnloadSeconds: typeof lyricsSyncIdleUnloadSeconds === "number" && Number.isInteger(lyricsSyncIdleUnloadSeconds) && lyricsSyncIdleUnloadSeconds >= 0 && lyricsSyncIdleUnloadSeconds <= 86400 ? lyricsSyncIdleUnloadSeconds : 0,
			radioDjIdleUnloadSeconds: typeof radioDjIdleUnloadSeconds === "number" && Number.isInteger(radioDjIdleUnloadSeconds) && radioDjIdleUnloadSeconds >= 0 && radioDjIdleUnloadSeconds <= 86400 ? radioDjIdleUnloadSeconds : 300,
			computeMode: typeof computeMode === "string" && COMPUTE_MODES.includes(computeMode as AiAdminConfiguration["computeMode"]) ? (computeMode as AiAdminConfiguration["computeMode"]) : "auto",
			gpuDeviceIndex: typeof gpuDeviceIndex === "number" && Number.isInteger(gpuDeviceIndex) && gpuDeviceIndex >= 0 ? gpuDeviceIndex : null,
			cpuThreads: typeof cpuThreads === "number" && Number.isInteger(cpuThreads) && cpuThreads >= 0 && cpuThreads <= 512 ? cpuThreads : 0,
			cudaVersion: typeof cudaVersion === "string" && CUDA_VERSIONS.includes(cudaVersion as AiAdminConfiguration["cudaVersion"]) ? (cudaVersion as AiAdminConfiguration["cudaVersion"]) : "auto",
		};
	}

	async saveConfiguration(request: UpdateAiConfigurationRequest): Promise<AiAdminConfiguration> {
		if (typeof request.enabled !== "boolean" || typeof request.allowDownloads !== "boolean" || !PROFILE_NAMES.includes(request.profile) || !Number.isInteger(request.cacheRefreshIntervalMinutes) || request.cacheRefreshIntervalMinutes < 1 || request.cacheRefreshIntervalMinutes > 1440) {
			throw new BadRequest("Invalid AI configuration.");
		}
		const current = await this.configuration();
		const next: AiAdminConfiguration = {
			enabled: request.enabled,
			profile: request.profile,
			allowDownloads: request.allowDownloads,
			cacheRefreshIntervalMinutes: request.cacheRefreshIntervalMinutes,
			karaokeEnabled: typeof request.karaokeEnabled === "boolean" ? request.karaokeEnabled : current.karaokeEnabled,
			karaokeModel: typeof request.karaokeModel === "string" && request.karaokeModel.trim() ? request.karaokeModel.trim() : current.karaokeModel,
			karaokeCacheMaxGb: typeof request.karaokeCacheMaxGb === "number" && Number.isFinite(request.karaokeCacheMaxGb) && request.karaokeCacheMaxGb >= 1 && request.karaokeCacheMaxGb <= 500 ? request.karaokeCacheMaxGb : current.karaokeCacheMaxGb,
			karaokeStemFormat: request.karaokeStemFormat && KARAOKE_STEM_FORMATS.includes(request.karaokeStemFormat) ? request.karaokeStemFormat : current.karaokeStemFormat,
			karaokeIdleUnloadSeconds: typeof request.karaokeIdleUnloadSeconds === "number" && Number.isInteger(request.karaokeIdleUnloadSeconds) && request.karaokeIdleUnloadSeconds >= 0 && request.karaokeIdleUnloadSeconds <= 86400 ? request.karaokeIdleUnloadSeconds : current.karaokeIdleUnloadSeconds,
			lyricsSyncEnabled: typeof request.lyricsSyncEnabled === "boolean" ? request.lyricsSyncEnabled : current.lyricsSyncEnabled,
			lyricsSyncModel: request.lyricsSyncModel && LYRICS_SYNC_MODELS.includes(request.lyricsSyncModel) ? request.lyricsSyncModel : current.lyricsSyncModel,
			lyricsSyncComputeType: request.lyricsSyncComputeType && LYRICS_SYNC_COMPUTE_TYPES.includes(request.lyricsSyncComputeType) ? request.lyricsSyncComputeType : current.lyricsSyncComputeType,
			lyricsSyncIdleUnloadSeconds: typeof request.lyricsSyncIdleUnloadSeconds === "number" && Number.isInteger(request.lyricsSyncIdleUnloadSeconds) && request.lyricsSyncIdleUnloadSeconds >= 0 && request.lyricsSyncIdleUnloadSeconds <= 86400 ? request.lyricsSyncIdleUnloadSeconds : current.lyricsSyncIdleUnloadSeconds,
			radioDjIdleUnloadSeconds: typeof request.radioDjIdleUnloadSeconds === "number" && Number.isInteger(request.radioDjIdleUnloadSeconds) && request.radioDjIdleUnloadSeconds >= 0 && request.radioDjIdleUnloadSeconds <= 86400 ? request.radioDjIdleUnloadSeconds : current.radioDjIdleUnloadSeconds,
			computeMode: request.computeMode && COMPUTE_MODES.includes(request.computeMode) ? request.computeMode : current.computeMode,
			gpuDeviceIndex: request.gpuDeviceIndex === null ? null : typeof request.gpuDeviceIndex === "number" && Number.isInteger(request.gpuDeviceIndex) && request.gpuDeviceIndex >= 0 ? request.gpuDeviceIndex : current.gpuDeviceIndex,
			cpuThreads: typeof request.cpuThreads === "number" && Number.isInteger(request.cpuThreads) && request.cpuThreads >= 0 && request.cpuThreads <= 512 ? request.cpuThreads : current.cpuThreads,
			cudaVersion: request.cudaVersion && CUDA_VERSIONS.includes(request.cudaVersion) ? request.cudaVersion : current.cudaVersion,
		};
		await this.dataSource.transaction(async (manager) => {
			const repository = manager.getRepository(Setting);
			for (const [field, key] of Object.entries(AI_SETTING_KEYS) as Array<[keyof AiAdminConfiguration, string]>) {
				let setting = await repository.findOneBy({ key });
				if (!setting) {
					if (field === "enabled" || field === "profile" || field === "allowDownloads" || field === "cacheRefreshIntervalMinutes") {
						throw new Error(`The ${key} setting is missing. Restart Flixer to synchronize settings.`);
					}
					setting = Object.assign(new Setting(), { key, value: next[field], isPublic: false });
				}
				setting.value = next[field];
				await repository.save(setting);
			}
		});
		return this.configuration();
	}

	async status(): Promise<Record<string, unknown>> {
		const configuration = await this.configuration();
		try {
			const serviceStatus = await this.callAi<Record<string, unknown>>("/api/v1/admin/status");
			const eventsRes = await this.callAi<{ items?: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>>; nextId?: number }>("/api/v1/admin/events");
			const eventList = Array.isArray(eventsRes?.items) ? eventsRes.items : (eventsRes?.events ?? []);
			return { configuration, available: true, service: serviceStatus, events: eventList, nextEventId: eventsRes?.nextId ?? 0 };
		} catch (error) {
			if (!(error instanceof ServiceUnavailable)) throw error;
			return { configuration, available: false, error: error.message, service: null, events: [], nextEventId: 0 };
		}
	}

	async applyConfiguration(request: UpdateAiConfigurationRequest): Promise<{ applied: boolean; configuration: AiAdminConfiguration }> {
		const configuration = await this.saveConfiguration(request);
		try {
			await this.callAi("/api/v1/admin/config", {
				enabled: configuration.enabled,
				profile: configuration.profile,
				allow_downloads: configuration.allowDownloads,
				cache_refresh_interval_minutes: configuration.cacheRefreshIntervalMinutes,
				karaoke_enabled: configuration.karaokeEnabled,
				karaoke_model: configuration.karaokeModel,
				karaoke_cache_max_gb: configuration.karaokeCacheMaxGb,
				karaoke_stem_format: configuration.karaokeStemFormat,
				karaoke_idle_unload_seconds: configuration.karaokeIdleUnloadSeconds,
				lyrics_sync_enabled: configuration.lyricsSyncEnabled,
				lyrics_sync_model: configuration.lyricsSyncModel,
				lyrics_sync_compute_type: configuration.lyricsSyncComputeType,
				lyrics_sync_idle_unload_seconds: configuration.lyricsSyncIdleUnloadSeconds,
				radio_dj_idle_unload_seconds: configuration.radioDjIdleUnloadSeconds,
				compute_mode: configuration.computeMode,
				gpu_device_index: configuration.gpuDeviceIndex,
				cpu_threads: configuration.cpuThreads,
				cuda_version: configuration.cudaVersion,
			});
			return { applied: true, configuration };
		} catch (error) {
			if (!(error instanceof ServiceUnavailable)) throw error;
			return { applied: false, configuration };
		}
	}

	async retry(): Promise<void> {
		if (!(await this.configuration()).enabled) {
			throw new BadRequest("Enable AI recommendations before retrying the model.");
		}
		await this.callAi("/api/v1/admin/jobs/retry", {});
	}

	async downloadModel(target: "radio_dj" | "karaoke" | "lyrics_sync" | "recommender"): Promise<{ accepted: boolean; target: string }> {
		return this.callAi<{ accepted: boolean; target: string }>("/api/v1/admin/models/download", { target }, 180_000);
	}

	async forceRefreshRecommendations(userId: string): Promise<{ items: Array<{ id: string; score: number; reason?: string | null }> }> {
		if (!(await this.configuration()).enabled) {
			throw new BadRequest("Enable AI recommendations before refreshing a user's recommendations.");
		}
		return this.callAi(`/api/v1/admin/users/${encodeURIComponent(userId)}/recommendations/refresh`, {}, 120_000);
	}

	async runtimeConfiguration(): Promise<AiAdminConfiguration> {
		return this.configuration();
	}

	async gpuStatus(): Promise<AiGpuStatus> {
		return this.callAi<AiGpuStatus>("/api/v1/admin/gpu/status");
	}

	async installGpuLibs(): Promise<AiGpuStatus> {
		return this.callAi<AiGpuStatus>("/api/v1/admin/gpu/install", {}, 30_000);
	}

	async clearRecommendationsCache(): Promise<{ cleared: boolean }> {
		return this.callAi<{ cleared: boolean }>("/api/v1/admin/recommendations/cache", {}, 30_000, "DELETE");
	}

	async clearKaraokeCache(): Promise<{ cleared: boolean; removedTracks: number }> {
		const baseUrl = appConfig().get("aiUrl") || "http://ai:8094";
		const secret = appConfig().get("appSecret");
		if (!secret || Buffer.byteLength(secret) < 32) {
			throw new ServiceUnavailable("AI service authentication is not configured.");
		}
		const url = new URL("/api/v1/karaoke/cache", `${baseUrl.replace(/\/+$/, "")}/`);
		const response = await fetch(url, {
			method: "DELETE",
			headers: { "x-flixer-internal-token": secret },
			signal: AbortSignal.timeout(15_000),
		}).catch(() => {
			throw new ServiceUnavailable("The AI service could not be reached.");
		});
		if (!response.ok) {
			const payload = (await response.json().catch(() => null)) as { error?: { message?: string }; detail?: unknown } | null;
			const msg = payload?.error?.message ?? (typeof payload?.detail === "string" ? payload.detail : "");
			const detail = msg.trim() ? ` ${msg.trim()}` : "";
			throw new ServiceUnavailable(`The AI service returned HTTP ${response.status}.${detail}`);
		}
		const parsed = (await response.json()) as { data?: { cleared: boolean; removedTracks: number } };
		return parsed.data ?? (parsed as unknown as { cleared: boolean; removedTracks: number });
	}

	private async callAi<T = void>(path: string, body?: Record<string, unknown>, timeoutMs = 8_000, methodOverride?: "GET" | "POST" | "PUT" | "DELETE"): Promise<T> {
		const baseUrl = appConfig().get("aiUrl") || "http://ai:8094";
		const secret = appConfig().get("appSecret");
		if (!secret || Buffer.byteLength(secret) < 32) {
			throw new ServiceUnavailable("AI service authentication is not configured.");
		}
		const normalizedPath = path.startsWith("/api/v1/") ? path : (path.startsWith("/admin/") ? `/api/v1${path}` : `/api/v1/admin${path}`);
		const method = methodOverride ?? (normalizedPath === "/api/v1/admin/config" ? "PUT" : body === undefined ? "GET" : "POST");
		const serializedBody = body === undefined || method === "DELETE" ? "" : JSON.stringify(body);
		const timestamp = Math.floor(Date.now() / 1000).toString();
		const signature = aiSignature(secret, timestamp, method, normalizedPath, Buffer.from(serializedBody));

		let response: Response;
		try {
			const url = new URL(normalizedPath, `${baseUrl.replace(/\/+$/, "")}/`);
			if (url.protocol !== "http:" && url.protocol !== "https:") {
				throw new Error("AI service URL must use HTTP or HTTPS.");
			}
			response = await fetch(url, {
				method,
				headers: {
					"x-flixer-ai-timestamp": timestamp,
					"x-flixer-ai-signature": signature,
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(serializedBody === "" ? {} : { body: serializedBody }),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch {
			throw new ServiceUnavailable("The AI service could not be reached.");
		}
		if (!response.ok) {
			const payload = (await response.json().catch(() => null)) as { error?: { message?: string }; detail?: unknown } | null;
			const msg = payload?.error?.message ?? (typeof payload?.detail === "string" ? payload.detail : "");
			const detail = msg.trim() ? ` ${msg.trim()}` : "";
			throw new ServiceUnavailable(`The AI service returned HTTP ${response.status}.${detail}`);
		}
		if (response.status === 204) return undefined as T;
		try {
			const parsed = (await response.json()) as { data?: T };
			return (parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed) as T;
		} catch {
			throw new ServiceUnavailable("The AI service returned an invalid response.");
		}
	}
}
