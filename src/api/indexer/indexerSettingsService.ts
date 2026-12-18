import { BadRequest } from "@tsed/exceptions";
import { Inject, Injectable } from "@tsed/di";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { Setting } from "../../entities/setting.entity.js";
import { PluginInstallation } from "../../entities/pluginInstallation.entity.js";
import { SECRET_MASK } from "../settings/secretMask.js";
import { decryptCloudSecret } from "../cloud/cloudSecrets.js";
import { isRecord } from "../../utils/isRecord.js";

export const INDEXER_LANGUAGE_KEY = "indexer_language";
export const INDEXER_PROVIDERS_KEY = "indexer_providers";
export const INDEXER_CONCURRENCY_KEY = "indexer_concurrency";
export const INDEXER_FLIXER_DATABASE_KEY = "indexer_flixer_database";
const INDEXER_SUBTITLES_KEY = "indexer_subtitles";
const INDEXER_TRICKPLAY_KEY = "indexer_trickplay";
export const INDEXER_SETTING_KEYS = [INDEXER_LANGUAGE_KEY, INDEXER_PROVIDERS_KEY, INDEXER_CONCURRENCY_KEY, INDEXER_SUBTITLES_KEY, INDEXER_TRICKPLAY_KEY, INDEXER_FLIXER_DATABASE_KEY];

/** Providers that need an API key (or client name) and the ones that work without one. */
const KEYED_PROVIDERS = ["tmdb", "tvdb", "omdb", "fanart", "audiodb", "discogs", "anidb"];
const KEYLESS_PROVIDERS = ["musicbrainz", "anilist", "lrclib", "unison", "theintrodb", "introdb"];
const INDEXER_PROVIDERS = [...KEYED_PROVIDERS, ...KEYLESS_PROVIDERS];

/** Worker queues of the indexer pipeline and the highest concurrency it accepts. */
const INDEXER_QUEUES = ["scan", "identify", "metadata", "images", "probe", "refresh", "trickplay", "themes", "lyrics", "intro-movies", "intro-episodes"] as const;
export type IndexerQueueName = (typeof INDEXER_QUEUES)[number];
export const INDEXER_TASK_QUEUES = [...INDEXER_QUEUES, "identify-priority", "metadata-priority", "images-priority", "probe-priority", "refresh-priority"] as const;
export type IndexerTaskQueueName = (typeof INDEXER_TASK_QUEUES)[number];
const INDEXER_MAX_CONCURRENCY = 64;

export interface IndexerProviderSetting {
	enabled: boolean;
	apiKey?: string;
	appId?: string;
}

export interface IndexerSubtitleSetting {
	apiKey: string;
	username: string;
	password: string;
	languages: string[];
	autoFetch: boolean;
}

export type TrickplayHardwareMode = "auto" | "cpu" | "gpu";

export interface IndexerTrickplaySetting {
	enabled: boolean;
	intervalSeconds: number;
	width: number;
	columns: number;
	rows: number;
	jpegQuality: number;
	hardwareMode: TrickplayHardwareMode;
	hwAccel: string;
	gpuDevices: string[] | null;
}

export interface FlixerDatabaseSetting {
	contributeEnabled: boolean;
	readEnabled: boolean;
	endpointUrl?: string;
	entitlementsToken?: string;
	instanceId?: string;
}

export interface IndexerSettings {
	providers: Record<string, IndexerProviderSetting>;
	concurrency: Record<string, number>;
	language: string;
	subtitles: IndexerSubtitleSetting;
	themes: { enabled: boolean };
	trickplay: IndexerTrickplaySetting;
	transcoding: { hwAccel: string; gpuDevices: string[] | null };
	plugins: Array<{ id: string; version: string; entry: string; backendEntry?: string; streamerEntry?: string; capabilities: string[] }>;
	flixerDatabase: FlixerDatabaseSetting;
}

const DEFAULT_TRICKPLAY_SETTING: IndexerTrickplaySetting = {
	enabled: true,
	intervalSeconds: 10,
	width: 320,
	columns: 10,
	rows: 10,
	jpegQuality: 85,
	hardwareMode: "auto",
	hwAccel: "none",
	gpuDevices: null,
};

const TRICKPLAY_HARDWARE_MODES = new Set<string>(["auto", "cpu", "gpu"]);
const TRICKPLAY_HW_ACCELS = new Set<string>(["none", "nvenc", "vaapi", "qsv", "videotoolbox"]);

const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

/** The indexer's dynamic configuration: metadata providers, worker concurrency and the metadata language. */
@Injectable()
export class IndexerSettingsService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	/** Validates a new value for an indexer setting; masked secrets keep the stored value. */
	validate(key: string, value: unknown, current: unknown): unknown {
		switch (key) {
			case INDEXER_LANGUAGE_KEY:
				if (typeof value !== "string" || !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(value)) {
					throw new BadRequest("The indexer_language setting must be a language code such as en or pt-BR.");
				}
				return value;
			case INDEXER_PROVIDERS_KEY:
				return this.validateProviders(value, isRecord(current) ? current : {});
			case INDEXER_CONCURRENCY_KEY:
				return this.validateConcurrency(value);
			case INDEXER_SUBTITLES_KEY:
				return this.validateSubtitles(value, isRecord(current) ? current : {});
			case INDEXER_TRICKPLAY_KEY:
				return this.validateTrickplay(value);
			case INDEXER_FLIXER_DATABASE_KEY:
				return this.validateFlixerDatabase(value);
			default:
				return value;
		}
	}

	/** Hides provider API keys and the OpenSubtitles credentials. */
	mask(key: string, value: unknown): unknown {
		if (key === INDEXER_SUBTITLES_KEY && isRecord(value)) {
			return { ...value, apiKey: value.apiKey ? SECRET_MASK : "", password: value.password ? SECRET_MASK : "" };
		}
		if (key !== INDEXER_PROVIDERS_KEY || !isRecord(value)) {
			return value;
		}
		const masked: Record<string, unknown> = {};
		for (const [name, provider] of Object.entries(value)) {
			masked[name] = isRecord(provider) ? { ...provider, apiKey: provider.apiKey ? SECRET_MASK : "" } : provider;
		}
		return masked;
	}

	/** What flixer-indexer fetches from /api/indexer/settings. */
	async forIndexer(): Promise<IndexerSettings> {
		const rows = await runWithoutRls(() => this.dataSource.getRepository(Setting).find());
		const value = (key: string) => rows.find((row) => row.key === key)?.value;

		const providers: Record<string, IndexerProviderSetting> = {};
		const stored = value(INDEXER_PROVIDERS_KEY);
		for (const [name, provider] of Object.entries(isRecord(stored) ? stored : {})) {
			if (isRecord(provider)) {
				providers[name] = {
					enabled: provider.enabled !== false,
					apiKey: typeof provider.apiKey === "string" ? provider.apiKey : "",
					...(typeof provider.appId === "string" ? { appId: provider.appId } : {}),
				};
			}
		}
		providers.theintrodb ??= { enabled: true, apiKey: "" };
		providers.introdb ??= { enabled: true, apiKey: "" };

		const concurrency: Record<string, number> = {};
		const storedConcurrency = value(INDEXER_CONCURRENCY_KEY);
		for (const [queue, count] of Object.entries(isRecord(storedConcurrency) ? storedConcurrency : {})) {
			if (typeof count === "number") {
				concurrency[queue] = count;
			}
		}

		const language = value(INDEXER_LANGUAGE_KEY);
		const storedSubtitles = value(INDEXER_SUBTITLES_KEY);
		const subs = isRecord(storedSubtitles) ? storedSubtitles : {};
		const subtitles: IndexerSubtitleSetting = {
			apiKey: typeof subs.apiKey === "string" ? subs.apiKey : "",
			username: typeof subs.username === "string" ? subs.username : "",
			password: typeof subs.password === "string" ? subs.password : "",
			languages: Array.isArray(subs.languages) ? subs.languages.filter((item): item is string => typeof item === "string") : [],
			autoFetch: subs.autoFetch !== false,
		};
		const themes = { enabled: value("themes_enabled") === true };
		const trickplay = this.normalizeTrickplay(value("indexer_trickplay"));
		const hwAccel = value("transcode_hw_accel");
		const gpuDevices = value("transcode_gpu_devices");
		const transcoding = {
			hwAccel: typeof hwAccel === "string" ? hwAccel : "none",
			gpuDevices: Array.isArray(gpuDevices) ? gpuDevices.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : null,
		};
		const installations = await this.dataSource.getRepository(PluginInstallation).find({ where: { enabled: true } });
		const plugins = installations.flatMap((installation) => {
			const indexerTarget = installation.manifest.targets["flixer-indexer"];
			const backendTarget = installation.manifest.targets.flixer;
			const streamerTarget = installation.manifest.targets["flixer-streamer"];
			const entry = indexerTarget?.entry ?? backendTarget?.entry ?? streamerTarget?.entry;
			if (!entry) return [];
			const canOverride = installation.manifest.permissions.includes("indexer.provider.override") && installation.approvedPermissions.includes("indexer.provider.override");
			return [
				{
					id: installation.pluginId,
					version: installation.version,
					entry,
					...(backendTarget ? { backendEntry: backendTarget.entry } : {}),
					...(streamerTarget ? { streamerEntry: streamerTarget.entry } : {}),
					capabilities: installation.manifest.capabilities.filter((capability) => (indexerTarget || !capability.startsWith("indexer.provider.")) && (streamerTarget || !capability.startsWith("streamer.")) && (canOverride || !/^indexer\.provider\.(movie|series|season|episode|album|images)\.replace$/.test(capability))),
				},
			];
		});
		const flixerDatabase = this.buildFlixerDatabaseSetting(value(INDEXER_FLIXER_DATABASE_KEY), value("cloud_link"), value("cloud_instance_id"));
		return {
			providers,
			concurrency,
			language: typeof language === "string" ? language : "en",
			subtitles,
			themes,
			trickplay,
			transcoding,
			plugins,
			flixerDatabase,
		};
	}

	private validateFlixerDatabase(value: unknown): { contributeEnabled: boolean; readEnabled: boolean; endpointUrl?: string } {
		if (!isRecord(value)) {
			throw new BadRequest("The indexer_flixer_database setting must be an object.");
		}
		const out: { contributeEnabled: boolean; readEnabled: boolean; endpointUrl?: string } = {
			contributeEnabled: value.contributeEnabled !== false,
			readEnabled: value.readEnabled !== false,
		};
		if (typeof value.endpointUrl === "string" && value.endpointUrl.trim()) {
			try {
				const parsed = new URL(value.endpointUrl.trim());
				if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
					throw new Error("invalid protocol");
				}
				out.endpointUrl = parsed.toString().replace(/\/+$/, "");
			} catch {
				throw new BadRequest("Flixer Database endpointUrl must be a valid HTTP or HTTPS URL.");
			}
		}
		return out;
	}

	private buildFlixerDatabaseSetting(raw: unknown, cloudLinkRaw: unknown, instanceIdRaw: unknown): FlixerDatabaseSetting {
		const cfg = isRecord(raw) ? raw : {};
		let entitlementsToken: string | undefined;
		if (isRecord(cloudLinkRaw) && typeof cloudLinkRaw.entitlementsTokenEncrypted === "string" && cloudLinkRaw.entitlementsTokenEncrypted) {
			try {
				entitlementsToken = decryptCloudSecret(cloudLinkRaw.entitlementsTokenEncrypted);
			} catch {
				entitlementsToken = undefined;
			}
		}
		const instanceId = typeof instanceIdRaw === "string" && instanceIdRaw.trim() ? instanceIdRaw.trim() : undefined;
		const connected = Boolean(entitlementsToken);
		return {
			contributeEnabled: cfg.contributeEnabled !== false,
			readEnabled: connected && cfg.readEnabled !== false,
			...(typeof cfg.endpointUrl === "string" && cfg.endpointUrl.trim() ? { endpointUrl: cfg.endpointUrl.trim() } : {}),
			...(entitlementsToken ? { entitlementsToken } : {}),
			...(instanceId ? { instanceId } : {}),
		};
	}

	private normalizeTrickplay(raw: unknown): IndexerTrickplaySetting {
		if (!isRecord(raw)) {
			return { ...DEFAULT_TRICKPLAY_SETTING };
		}
		const intInRange = (v: unknown, min: number, max: number, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback);
		const hardwareMode = typeof raw.hardwareMode === "string" && TRICKPLAY_HARDWARE_MODES.has(raw.hardwareMode) ? (raw.hardwareMode as TrickplayHardwareMode) : DEFAULT_TRICKPLAY_SETTING.hardwareMode;
		const hwAccel = typeof raw.hwAccel === "string" && TRICKPLAY_HW_ACCELS.has(raw.hwAccel) ? raw.hwAccel : DEFAULT_TRICKPLAY_SETTING.hwAccel;
		const gpuDevices = Array.isArray(raw.gpuDevices) ? raw.gpuDevices.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : null;
		return {
			enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_TRICKPLAY_SETTING.enabled,
			intervalSeconds: intInRange(raw.intervalSeconds, 1, 60, DEFAULT_TRICKPLAY_SETTING.intervalSeconds),
			width: intInRange(raw.width, 160, 640, DEFAULT_TRICKPLAY_SETTING.width),
			columns: intInRange(raw.columns, 1, 20, DEFAULT_TRICKPLAY_SETTING.columns),
			rows: intInRange(raw.rows, 1, 20, DEFAULT_TRICKPLAY_SETTING.rows),
			jpegQuality: intInRange(raw.jpegQuality, 20, 100, DEFAULT_TRICKPLAY_SETTING.jpegQuality),
			hardwareMode,
			hwAccel,
			gpuDevices: gpuDevices && gpuDevices.length > 0 ? gpuDevices : null,
		};
	}

	private validateTrickplay(value: unknown): IndexerTrickplaySetting {
		if (!isRecord(value)) {
			throw new BadRequest("The indexer_trickplay setting must be an object.");
		}
		const intField = (field: string, min: number, max: number, fallback: number): number => {
			const raw = value[field];
			if (raw === undefined) return fallback;
			if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
				throw new BadRequest(`Trickplay ${field} must be an integer between ${min} and ${max}.`);
			}
			return raw;
		};
		if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
			throw new BadRequest("Trickplay enabled must be a boolean.");
		}
		const hardwareMode = value.hardwareMode ?? DEFAULT_TRICKPLAY_SETTING.hardwareMode;
		if (typeof hardwareMode !== "string" || !TRICKPLAY_HARDWARE_MODES.has(hardwareMode)) {
			throw new BadRequest("Trickplay hardwareMode must be auto, cpu, or gpu.");
		}
		const hwAccel = value.hwAccel ?? DEFAULT_TRICKPLAY_SETTING.hwAccel;
		if (typeof hwAccel !== "string" || !TRICKPLAY_HW_ACCELS.has(hwAccel)) {
			throw new BadRequest("Trickplay hwAccel must be none, nvenc, vaapi, qsv, or videotoolbox.");
		}
		const rawGpus = value.gpuDevices;
		if (rawGpus !== undefined && rawGpus !== null && (!Array.isArray(rawGpus) || !rawGpus.every((entry) => typeof entry === "string"))) {
			throw new BadRequest("Trickplay gpuDevices must be an array of device strings or null.");
		}
		const gpuDevices = Array.isArray(rawGpus) ? rawGpus.map((entry) => entry.trim()).filter(Boolean) : null;
		return {
			enabled: value.enabled ?? DEFAULT_TRICKPLAY_SETTING.enabled,
			intervalSeconds: intField("intervalSeconds", 1, 60, DEFAULT_TRICKPLAY_SETTING.intervalSeconds),
			width: intField("width", 160, 640, DEFAULT_TRICKPLAY_SETTING.width),
			columns: intField("columns", 1, 20, DEFAULT_TRICKPLAY_SETTING.columns),
			rows: intField("rows", 1, 20, DEFAULT_TRICKPLAY_SETTING.rows),
			jpegQuality: intField("jpegQuality", 20, 100, DEFAULT_TRICKPLAY_SETTING.jpegQuality),
			hardwareMode: hardwareMode as TrickplayHardwareMode,
			hwAccel,
			gpuDevices: gpuDevices && gpuDevices.length > 0 ? gpuDevices : null,
		};
	}

	private validateSubtitles(value: unknown, current: Record<string, unknown>): IndexerSubtitleSetting {
		if (!isRecord(value)) {
			throw new BadRequest("The indexer_subtitles setting must be an object.");
		}
		const text = (field: string, max: number, secret: boolean): string => {
			const raw = value[field];
			if (raw === undefined || raw === null) {
				return "";
			}
			if (typeof raw !== "string" || raw.length > max) {
				throw new BadRequest(`The OpenSubtitles ${field} must be text up to ${max} characters.`);
			}
			if (secret && raw === SECRET_MASK) {
				return typeof current[field] === "string" ? (current[field] as string) : "";
			}
			return secret ? raw : raw.trim();
		};
		const languages = value.languages ?? [];
		if (!Array.isArray(languages) || languages.length > 10 || !languages.every((item) => typeof item === "string" && LANGUAGE_PATTERN.test(item))) {
			throw new BadRequest("Subtitle languages must be a list of up to 10 language codes such as en or pt-BR.");
		}
		if (value.autoFetch !== undefined && typeof value.autoFetch !== "boolean") {
			throw new BadRequest("The OpenSubtitles autoFetch flag must be a boolean.");
		}
		return {
			apiKey: text("apiKey", 256, true).trim(),
			username: text("username", 128, false),
			password: text("password", 256, true),
			languages: [...new Set(languages as string[])],
			autoFetch: value.autoFetch !== false,
		};
	}

	private validateProviders(value: unknown, current: Record<string, unknown>): Record<string, IndexerProviderSetting> {
		if (!isRecord(value)) {
			throw new BadRequest("The indexer_providers setting must be an object keyed by provider name.");
		}
		const result: Record<string, IndexerProviderSetting> = {};
		for (const [name, provider] of Object.entries(value)) {
			if (!INDEXER_PROVIDERS.includes(name)) {
				throw new BadRequest(`Unknown metadata provider "${name}".`);
			}
			if (!isRecord(provider) || typeof provider.enabled !== "boolean") {
				throw new BadRequest(`Provider "${name}" needs an enabled flag.`);
			}
			const entry: IndexerProviderSetting = { enabled: provider.enabled };
			const previous = current[name];
			const previousKey = isRecord(previous) && typeof previous.apiKey === "string" ? previous.apiKey : "";
			if (name === "lrclib") {
				const appId = provider.appId;
				if (appId !== undefined) {
					if (typeof appId !== "string" || appId.length > 128) {
						throw new BadRequest('The App ID for "lrclib" must be text up to 128 characters.');
					}
					entry.appId = appId.trim();
				} else if (isRecord(previous) && typeof previous.appId === "string") {
					entry.appId = previous.appId;
				}
			}
			if (provider.apiKey !== undefined) {
				if (typeof provider.apiKey !== "string" || provider.apiKey.length > 512) {
					throw new BadRequest(`The API key for "${name}" must be text up to 512 characters.`);
				}
				entry.apiKey = provider.apiKey === SECRET_MASK ? previousKey : provider.apiKey.trim();
			} else if (previousKey) {
				entry.apiKey = previousKey;
			}
			result[name] = entry;
		}
		for (const name of INDEXER_PROVIDERS) {
			if (result[name]) {
				continue;
			}
			const previous = current[name];
			if (isRecord(previous) && typeof previous.enabled === "boolean") {
				result[name] = {
					enabled: previous.enabled,
					...(typeof previous.apiKey === "string" ? { apiKey: previous.apiKey } : {}),
					...(typeof previous.appId === "string" ? { appId: previous.appId } : {}),
				};
			} else if (name === "theintrodb") {
				result[name] = { enabled: true };
			} else if (name === "introdb") {
				result[name] = { enabled: true };
			}
		}
		return result;
	}

	private validateConcurrency(value: unknown): Record<string, number> {
		if (!isRecord(value)) {
			throw new BadRequest("The indexer_concurrency setting must be an object keyed by queue name.");
		}
		const result: Record<string, number> = {};
		for (const [queue, count] of Object.entries(value)) {
			if (!(INDEXER_QUEUES as readonly string[]).includes(queue)) {
				throw new BadRequest(`Unknown indexer queue "${queue}".`);
			}
			if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > INDEXER_MAX_CONCURRENCY) {
				throw new BadRequest(`Concurrency for "${queue}" must be a whole number between 1 and ${INDEXER_MAX_CONCURRENCY}.`);
			}
			result[queue] = count;
		}
		return result;
	}
}
