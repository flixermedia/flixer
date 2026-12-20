import { Inject, Injectable, logger } from "@tsed/di";
import { BadRequest, Conflict } from "@tsed/exceptions";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DataSource, IsNull } from "typeorm";
import { version as flixerVersion } from "../../config/config.js";
import { runtimeVersion } from "../../config/runtimeVersion.js";
import { dataPath } from "../../config/dataPath.js";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { Setting } from "../../entities/setting.entity.js";
import { User } from "../../entities/user.entity.js";
import { NotificationService } from "../notifications/notificationService.js";
import { CloudEntitlementService } from "../cloud/cloudEntitlementService.js";
import { UpdaterClient } from "./updaterClient.js";

export { deriveUpdaterToken } from "./updaterClient.js";

export type UpdateChannel = "stable" | "beta";
const UPDATES_CHANNEL_SETTING = "updates_channel";
const BETA_PROGRAM_FEATURE = "beta_program";
const DEV_TAG_PATTERN = /^(?:dev-[0-9a-f]{7,40}|\d+\.\d+\.\d+\+dev\.\d+\.[0-9a-f]{7,40})$/;

const COMPONENTS = [
	{ id: "flixer", label: "API", repo: "flixermedia/flixer", stableImage: "flixermedia/flixer", betaImage: "ghcr.io/flixermedia/flixer-dev" },
	{ id: "web", label: "Web", repo: "flixermedia/flixer-web", stableImage: "flixermedia/flixer-web", betaImage: "ghcr.io/flixermedia/flixer-web-dev" },
	{ id: "streamer", label: "Streamer", repo: "flixermedia/flixer-streamer", stableImage: "flixermedia/flixer-streamer", betaImage: "ghcr.io/flixermedia/flixer-streamer-dev" },
	{ id: "indexer", label: "Indexer", repo: "flixermedia/flixer-indexer", stableImage: "flixermedia/flixer-indexer", betaImage: "ghcr.io/flixermedia/flixer-indexer-dev" },
	{ id: "fetcher", label: "Fetcher", repo: "flixermedia/flixer-fetcher", stableImage: "flixermedia/flixer-fetcher", betaImage: "ghcr.io/flixermedia/flixer-fetcher-dev" },
	{ id: "ai", label: "AI", repo: "flixermedia/flixer-ai", stableImage: "flixermedia/flixer-ai", betaImage: "ghcr.io/flixermedia/flixer-ai-dev" },
	{ id: "logger", label: "Logger", repo: "flixermedia/flixer-logger", stableImage: "flixermedia/flixer-logger", betaImage: "ghcr.io/flixermedia/flixer-logger-dev" },
	{ id: "updater", label: "Updater", repo: "flixermedia/flixer-updater", stableImage: "flixermedia/flixer-updater", betaImage: "ghcr.io/flixermedia/flixer-updater-dev" },
] as const;
type ComponentId = (typeof COMPONENTS)[number]["id"];

const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const LATEST_CACHE_MS = 10 * 60_000;
const BACKUP_PATTERN = /^flixer-.*\.dump$/;

interface ComponentStatus {
	id: ComponentId;
	label: string;
	installed: string | null;
	latest: string | null;
	reachable: boolean;
	updateAvailable: boolean;
}

export interface UpdateRun {
	id: string;
	startedAt: string;
	finishedAt: string | null;
	status: "running" | "succeeded" | "failed" | "rolled_back" | "rollback_failed";
	step: string;
	targets: Partial<Record<ComponentId, string>>;
	previous: Partial<Record<ComponentId, string>>;
	backup: string | null;
	error: string | null;
	log: string[];
}

interface UpdateState {
	lastCheckedAt: string | null;
	notified: string | null;
}

export interface UpdateStatus {
	channel: UpdateChannel;
	betaEntitled: boolean;
	channelDowngradeWarning: string | null;
	components: ComponentStatus[];
	updatesAvailable: number;
	lastCheckedAt: string | null;
	canApply: boolean;
	updaterReachable: boolean;
	updaterMode: "compose" | "systemd" | "development" | null;
	run: UpdateRun | null;
	backups: Array<{ name: string; sizeBytes: number; createdAt: string }>;
}

export function parseVersion(value: string | null | undefined): number[] | null {

	const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec((value ?? "").trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;

}

/** True when `latest` is a newer release than `installed`; development builds never count as outdated. */
export function isNewer(latest: string | null | undefined, installed: string | null | undefined, channel: UpdateChannel = "stable"): boolean {

	if (channel === "beta") {
		return Boolean(latest && DEV_TAG_PATTERN.test(latest.trim()) && installed?.trim() !== latest.trim());
	}
	const a = parseVersion(latest);
	if (!a) {
		return false;
	}
	if (installed && DEV_TAG_PATTERN.test(installed.trim())) {
		return true;
	}
	const b = parseVersion(installed);
	if (!b) {
		return false;
	}
	for (let i = 0; i < 3; i += 1) {
		if (a[i] !== b[i]) {
			return a[i] > b[i];
		}
	}
	return false;

}

/**
 * Knows which version of every Flixer component is running and which is the newest release, and applies updates by asking
 * the flixer-updater sidecar (which holds the Docker socket) to back up, pin, recreate and, if needed, roll back. Flixer
 * itself never touches Docker.
 */
@Injectable()
export class UpdateService {

	private latestCache: { channel: UpdateChannel; mode: string; at: number; versions: Partial<Record<ComponentId, string>>; debAssets?: Partial<Record<ComponentId, Partial<Record<"amd64" | "arm64", string>>>> } | null = null;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly notifications: NotificationService,
		private readonly updater: UpdaterClient,
		private readonly cloudEntitlements?: CloudEntitlementService,
	) {}

	$onReady(): void {
		this.timer = setInterval(() => void this.scheduledCheck(), CHECK_INTERVAL_MS);
		this.timer.unref?.();
		setTimeout(() => void this.scheduledCheck(), 60_000).unref?.();
	}

	$onDestroy(): void {
		clearInterval(this.timer);
	}

	async getChannel(): Promise<UpdateChannel> {
		const raw = await this.settingValue(UPDATES_CHANNEL_SETTING);
		return raw === "beta" ? "beta" : "stable";
	}

	async setChannel(channel: UpdateChannel): Promise<{ channel: UpdateChannel; warning: string | null }> {
		if (channel !== "stable" && channel !== "beta") {
			throw new BadRequest("Update channel must be 'stable' or 'beta'.");
		}
		const previous = await this.getChannel();
		if (channel === "beta") {
			if (!this.cloudEntitlements) {
				throw new BadRequest("Flixer Cloud is not available to verify Beta Program enrollment.");
			}
			await this.cloudEntitlements.requireFeature(BETA_PROGRAM_FEATURE);
		}
		await this.upsertSetting(UPDATES_CHANNEL_SETTING, channel);
		this.latestCache = null;
		const warning =
			previous === "beta" && channel === "stable"
				? "Switched back to stable. If database migrations ran on dev, restore a pre-beta backup before downgrading."
				: null;
		return { channel, warning };
	}

	async status(forceCheck = false): Promise<UpdateStatus> {
		const configuredChannel = await this.getChannel();
		const betaEntitled = this.cloudEntitlements ? await this.cloudEntitlements.hasFeature(BETA_PROGRAM_FEATURE).catch(() => false) : false;
		const effectiveChannel: UpdateChannel = configuredChannel;
		const updaterState = await this.updaterStatus();
		const updaterMode = updaterState?.mode ?? "compose";
		const [installed, latest] = await Promise.all([
			this.installedVersions(updaterState?.version),
			this.latestVersions(forceCheck, effectiveChannel, updaterMode),
		]);
		const visibleComponents = effectiveChannel === "beta" ? COMPONENTS : COMPONENTS.filter((c) => c.id !== "updater");
		const components = visibleComponents.map((component): ComponentStatus => {
			const current = installed[component.id];
			const newest = latest[component.id] ?? null;
			return {
				id: component.id,
				label: component.label,
				installed: current ?? null,
				latest: newest,
				reachable: current !== undefined,
				updateAvailable: isNewer(newest, current, effectiveChannel) || (component.id === "fetcher" && current === undefined && Boolean(newest)),
			};
		});
		const state = await this.readState();
		const hasDevInstalled = components.some((c) => Boolean(c.installed && DEV_TAG_PATTERN.test(c.installed)));
		return {
			channel: effectiveChannel,
			betaEntitled,
			channelDowngradeWarning:
				effectiveChannel === "stable" && hasDevInstalled
					? "Running dev builds while on the stable channel. Applying updates will switch to stable images; restore a pre-beta backup if database migrations ran on dev."
					: null,
			components,
			updatesAvailable: components.filter((component) => component.updateAvailable).length,
			lastCheckedAt: state.lastCheckedAt,
			canApply: this.updater.token() !== undefined && updaterState?.mode !== "development",
			updaterReachable: updaterState !== null,
			updaterMode: updaterState?.mode ?? null,
			run: updaterState?.run ?? null,
			backups: await this.listBackups(),
		};
	}

	/** Asks the updater to move every outdated component to its newest release. It backs up, updates and rolls back. */
	async apply(): Promise<UpdateRun> {
		if (!this.updater.token()) {
			throw new BadRequest("Updates are not available yet: Flixer has no app secret to authenticate with the updater. Finish the setup wizard first.");
		}
		const status = await this.status(true);
		if (!status.updaterReachable) {
			throw new BadRequest("The updater is not reachable. Check that the flixer-updater container is running.");
		}
		if (status.updaterMode === "development") {
			throw new BadRequest("Native development checkouts cannot be updated by the Compose updater.");
		}
		if (status.run?.status === "running") {
			throw new Conflict("An update is already in progress.");
		}
		const outdated = status.components.filter((component) => component.updateAvailable);
		if (outdated.length === 0) {
			throw new BadRequest("Everything is already up to date.");
		}
		const targets = Object.fromEntries(outdated.map((component) => [component.id, component.latest as string]));
		const current = Object.fromEntries(
			status.components.flatMap((component) => {
				if (component.installed && DEV_TAG_PATTERN.test(component.installed)) {
					return [[component.id, component.installed]];
				}
				const parsed = parseVersion(component.installed);
				return parsed ? [[component.id, parsed.join(".")]] : [];
			}),
		);
		const images = Object.fromEntries(
			outdated.map((component) => {
				const def = COMPONENTS.find((c) => c.id === component.id)!;
				return [component.id, status.channel === "beta" ? def.betaImage : def.stableImage];
			}),
		);
		const tokenInfo =
			status.channel === "beta" && this.cloudEntitlements
				? await this.cloudEntitlements.fetchBetaRegistryToken(status.updaterMode === "systemd" ? "systemd" : "compose")
				: undefined;
		const registryAuth = tokenInfo
			? { registry: tokenInfo.registry, username: tokenInfo.username, token: tokenInfo.token }
			: undefined;
		const debAssets =
			status.channel === "beta" && status.updaterMode === "systemd" && this.latestCache?.debAssets
				? Object.fromEntries(
						outdated.flatMap((component) => {
							const assets = this.latestCache?.debAssets?.[component.id];
							return assets ? [[component.id, assets]] : [];
						}),
					)
				: undefined;
		logger().info(`Starting ${status.channel} update: ${outdated.map((component) => `${component.id} ${component.installed} -> ${component.latest}`).join(", ")}.`);
		const databaseUrl = appConfig().get("databaseUrl");
		if (!databaseUrl) {
			throw new BadRequest("DATABASE_URL is not configured, so the database cannot be backed up.");
		}
		const response = await this.updater.call("/api/v1/system/updates", {
			method: "POST",
			body: JSON.stringify({
				channel: status.channel,
				targets,
				current,
				images,
				...(debAssets && Object.keys(debAssets).length > 0 ? { debAssets } : {}),
				...(registryAuth ? { registryAuth } : {}),
				databaseUrl,
			}),
		});
		const body = (await response.json().catch(() => ({}))) as { data?: UpdateRun; error?: { code?: string; message?: string } };
		if (response.status === 409) {
			throw new Conflict("An update is already in progress.");
		}
		if (!response.ok) {
			throw new BadRequest(body.error?.message ?? `The updater answered ${response.status}.`);
		}
		return body.data as UpdateRun;
	}

	/** The latest run as the updater reports it, or null when the updater is not configured or not reachable. */
	private async updaterStatus(): Promise<{ version?: string; run: UpdateRun | null; mode: "compose" | "systemd" | "development" } | null> {
		if (!this.updater.token()) {
			return null;
		}
		try {
			const response = await this.updater.call("/api/v1/system/status");
			if (!response.ok) {
				return null;
			}
			const raw = (await response.json()) as { data?: { version?: string; mode?: string; state?: { run?: (UpdateRun & { kind?: string }) | null } } };
			const body = raw.data ?? {};
			const run = body.state?.run ?? null;
			const mode = body.mode === "development" ? "development" : body.mode === "systemd" ? "systemd" : "compose";
			return { version: body.version, run: run && (run.kind === undefined || run.kind === "update") ? run : null, mode };
		} catch {
			return null;
		}
	}

	private async scheduledCheck(): Promise<void> {
		try {
			if ((await this.settingValue("updates_check_enabled")) === false) {
				return;
			}
			const status = await this.status(true);
			const outdated = status.components.filter((component) => component.updateAvailable);
			if (outdated.length === 0) {
				return;
			}
			const signature = outdated.map((component) => `${component.id}@${component.latest}`).join(",");
			const state = await this.readState();
			if (state.notified !== signature) {
				await this.writeState({ ...state, notified: signature });
				await this.notifyAdmins(outdated);
			}
			if ((await this.settingValue("updates_auto_update")) === true && status.canApply && status.updaterReachable && status.run?.status !== "running") {
				await this.apply();
			}
		} catch (error) {
			logger().warn("The scheduled update check failed.", error);
		}
	}

	private async notifyAdmins(outdated: ComponentStatus[]): Promise<void> {
		const admins = await this.dataSource.getRepository(User).find({ where: { role: "admin", disabledAt: IsNull() }, select: { id: true } });
		if (admins.length === 0) {
			return;
		}
		const list = outdated.map((component) => `${component.label} ${component.latest}`).join(", ");
		await this.notifications
			.send(
				{ kind: "admin", title: "Flixer update available", body: list, url: "/admin?tab=updates" },
				admins.map((admin) => admin.id),
			)
			.catch((error) => logger().warn("Could not notify admins about an update.", error));
	}

	private async installedVersions(updaterVersion?: string): Promise<Partial<Record<ComponentId, string>>> {
		const config = appConfig();
		const webUrl = (process.env.WEB_INTERNAL_URL?.trim() || "http://web").replace(/\/+$/, "");
		const read = async (url: string): Promise<string | undefined> => {
			try {
				const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
				const payload = (await response.json()) as { version?: unknown; data?: { version?: unknown } };
				const version = payload.data?.version ?? payload.version;
				return response.ok && typeof version === "string" ? version : undefined;
			} catch {
				return undefined;
			}
		};
		const aiUrl = config.get("aiUrl")?.replace(/\/+$/, "");
		const fetcherUrl = config.get("fetcherUrl")?.replace(/\/+$/, "");
		const loggerUrl = (process.env.FLIXER_LOGGER_LOCAL_ENDPOINT?.trim() || (process.env.FLIXER_LOGGER_LOCAL_OWNER_FILE?.trim() ? "http://127.0.0.1:8098" : "")).replace(/\/+$/, "");
		const [web, streamer, indexer, fetcher, ai, loggerVersion] = await Promise.all([
			read(`${webUrl}/version.json`),
			config.get("streamerInternalUrl") ? read(`${config.get("streamerInternalUrl")!.replace(/\/+$/, "")}/healthz`) : Promise.resolve(undefined),
			read(`${config.get("indexerUrl")}/healthz`),
			fetcherUrl ? read(`${fetcherUrl}/healthz`) : Promise.resolve(undefined),
			aiUrl ? read(`${aiUrl}/healthz`) : Promise.resolve(undefined),
			loggerUrl ? read(`${loggerUrl}/healthz`) : Promise.resolve(undefined),
		]);
		return { flixer: runtimeVersion(), ...(web ? { web } : {}), ...(streamer ? { streamer } : {}), ...(indexer ? { indexer } : {}), ...(fetcher ? { fetcher } : {}), ...(ai ? { ai } : {}), ...(loggerVersion ? { logger: loggerVersion } : {}), ...(updaterVersion ? { updater: updaterVersion } : {}) };
	}

	private async latestVersions(force: boolean, channel: UpdateChannel = "stable", mode = "compose"): Promise<Partial<Record<ComponentId, string>>> {
		if (!force && this.latestCache && this.latestCache.channel === channel && this.latestCache.mode === mode && Date.now() - this.latestCache.at < LATEST_CACHE_MS) {
			return this.latestCache.versions;
		}
		if (channel === "beta" && this.cloudEntitlements) {
			try {
				const manifest = await this.cloudEntitlements.fetchBetaManifest();
				const versions: Partial<Record<ComponentId, string>> = {};
				const debAssets: Partial<Record<ComponentId, Partial<Record<"amd64" | "arm64", string>>>> = {};
				for (const component of COMPONENTS) {
					const entry = manifest.components[component.id];
					if (mode === "systemd") {
						if (entry?.deb?.version && DEV_TAG_PATTERN.test(entry.deb.version)) {
							versions[component.id] = entry.deb.version;
							debAssets[component.id] = entry.deb.assets;
						}
					} else if (entry?.tag && DEV_TAG_PATTERN.test(entry.tag)) {
						versions[component.id] = entry.tag;
					}
				}
				this.latestCache = { channel, mode, at: Date.now(), versions, ...(mode === "systemd" ? { debAssets } : {}) };
				await this.writeState({ ...(await this.readState()), lastCheckedAt: new Date().toISOString() });
				return versions;
			} catch (error) {
				logger().warn("Could not fetch beta update manifest from Flixer Cloud.", error);
				return this.latestCache?.channel === "beta" && this.latestCache.mode === mode ? this.latestCache.versions : {};
			}
		}
		const versions: Partial<Record<ComponentId, string>> = {};
		await Promise.all(
			COMPONENTS.filter((c) => c.id !== "updater").map(async (component) => {
				try {
					const response = await fetch(`https://api.github.com/repos/${component.repo}/releases/latest`, {
						headers: { accept: "application/vnd.github+json", "user-agent": `flixer/${flixerVersion}` },
						signal: AbortSignal.timeout(8_000),
					});
					if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
						const fallback = await fetch(`https://github.com/${component.repo}/releases/latest`, {
							redirect: "manual",
							headers: { "user-agent": `flixer/${flixerVersion}` },
							signal: AbortSignal.timeout(8_000),
						});
						const location = fallback.headers.get("location");
						if (fallback.status !== 302 || !location) {
							throw new Error(`release redirect returned status ${fallback.status}`);
						}
						const target = new URL(location, "https://github.com");
						const base = `/${component.repo}/releases`;
						if (target.origin !== "https://github.com" || target.search || target.hash) {
							throw new Error("invalid release redirect");
						}
						if (target.pathname === base) {
							return;
						}
						const prefix = `${base}/tag/`;
						if (!target.pathname.startsWith(prefix)) {
							throw new Error("invalid release redirect");
						}
						const parsed = parseVersion(target.pathname.slice(prefix.length));
						if (!parsed) {
							throw new Error("invalid release version");
						}
						versions[component.id] = parsed.join(".");
						return;
					}
					if (response.status === 404) {
						return;
					}
					if (!response.ok) {
						throw new Error(`GitHub returned status ${response.status}`);
					}
					const parsed = parseVersion(((await response.json()) as { tag_name?: string }).tag_name);
					if (!parsed) {
						throw new Error("invalid release version");
					}
					versions[component.id] = parsed.join(".");
				} catch (error) {
					logger().warn(`Could not check the latest ${component.label} release.`, error);
					const cached = this.latestCache?.versions[component.id];
					if (cached) {
						versions[component.id] = cached;
					}
				}
			}),
		);
		this.latestCache = { channel, mode, at: Date.now(), versions };
		await this.writeState({ ...(await this.readState()), lastCheckedAt: new Date().toISOString() });
		return versions;
	}

	private backupDirectory(): string {
		return dataPath("backups");
	}

	private async listBackups(): Promise<UpdateStatus["backups"]> {
		try {
			const directory = this.backupDirectory();
			const names = (await readdir(directory))
				.filter((entry) => BACKUP_PATTERN.test(entry))
				.sort()
				.reverse();
			return await Promise.all(
				names.map(async (name) => {
					const info = await stat(join(directory, name));
					return { name, sizeBytes: info.size, createdAt: info.mtime.toISOString() };
				}),
			);
		} catch {
			return [];
		}
	}

	private async settingValue(key: string): Promise<unknown> {
		return (await this.dataSource.getRepository(Setting).findOneBy({ key }))?.value;
	}

	private async readState(): Promise<UpdateState> {
		const value = (await this.settingValue("updates_state")) as Partial<UpdateState> | null;
		return { lastCheckedAt: value?.lastCheckedAt ?? null, notified: value?.notified ?? null };
	}

	private async writeState(state: UpdateState): Promise<void> {
		await this.dataSource.getRepository(Setting).update({ key: "updates_state" }, { value: state as never });
	}

	private async upsertSetting(key: string, value: unknown): Promise<void> {
		const repo = this.dataSource.getRepository(Setting);
		const existing = await repo.findOneBy({ key });
		if (existing) {
			existing.value = value;
			await repo.save(existing);
			return;
		}
		await repo.insert({ key, value: value as never, isPublic: false });
	}
}
