import { Inject, Injectable } from "@tsed/di";
import { NotFound, ServiceUnavailable } from "@tsed/exceptions";
import { $log } from "@tsed/logger";
import { execFile, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { DataSource } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { RadioStation } from "../../entities/radioStation.entity.js";
import { MediaRootsService, parseRelativePath } from "../mediaLibraries/mediaRootsService.js";
import { RadioAiClient, type RadioTrackCandidateDto } from "./radioAiClient.js";
import { RadioElevenLabsService, type CachedPhraseClip } from "./radioElevenLabsService.js";
import { RadioSettingsService, type RadioConfig, type RadioDjPersona } from "./radioSettingsService.js";

const execFileAsync = promisify(execFile);
const STREAM_TOKEN_TTL_SECONDS = 4 * 60 * 60;
const DJ_AUDIO_TTL_MS = 10 * 60 * 1000;
const MANUAL_DISCONNECT_GRACE_MS = 10 * 1000;

export interface StreamerNextTrack {
	id: string;
	title: string;
	rootId: string;
	relativePath: string;
	startOffsetSeconds: number;
}

export interface StreamerNextDjBreak {
	audioUrl: string;
	durationMs: number;
	transcript: string;
	generator: "llm" | "template";
}

export interface StreamerNextInstruction {
	stop: boolean;
	stationName: string;
	stationTagline: string;
	audioBitrateKbps: number;
	crossfadeSeconds: number;
	duckingVolume: number;
	djVoiceVolume: number;
	idleGraceSeconds: number;
	pauseWhenIdle: boolean;
	track: StreamerNextTrack | null;
	djBreak: StreamerNextDjBreak | null;
}

export interface StreamerRadioEvent {
	type: "track-started" | "dj-started" | "dj-ended" | "listeners" | "stopped" | "ingest-started" | "ingest-stopped";
	listenerCount?: number;
}

export interface ManualTrackMetadata {
	id?: string;
	title: string;
	artist?: string | null;
	album?: string | null;
	year?: number | null;
	durationSeconds?: number | null;
	hasCover?: boolean;
}

export interface RadioNowPlaying {
	stationId: string;
	stationName: string;
	stationTagline: string;
	mode?: "auto" | "manual";
	isLive: boolean;
	listenerCount: number;
	djSpeaking: boolean;
	djTranscript: string | null;
	djGenerator: "llm" | "template" | null;
	startedAt: string | null;
	track: {
		id: string;
		title: string;
		artist: string | null;
		album: string | null;
		year: number | null;
		durationSeconds: number | null;
		hasCover: boolean;
	} | null;
}

interface PlayableRadioTrack {
	dto: RadioTrackCandidateDto;
	libraryId: string;
	rootId: string;
	relativePath: string;
	filePath: string;
	hasCover: boolean;
}

interface PendingTransition {
	track: PlayableRadioTrack;
	djTranscript: string | null;
	djGenerator: "llm" | "template" | null;
}

interface StationRuntime {
	stationId: string;
	mode: "auto" | "manual";
	running: boolean;
	ingestActive: boolean;
	manualGraceTimer: NodeJS.Timeout | null;
	manualTrack: ManualTrackMetadata | null;
	listenerCount: number;
	forceDjBreak: boolean;
	pendingSeekTailSeconds: number | null;
	currentTrack: PlayableRadioTrack | null;
	pendingTransition: PendingTransition | null;
	recentTracks: PlayableRadioTrack[];
	activeGenre: string | null;
	genreStartedAt: number;
	tracksSinceDj: number;
	djSpeaking: boolean;
	djTranscript: string | null;
	djGenerator: "llm" | "template" | null;
	trackStartedAt: string | null;
	stationName: string;
	stationTagline: string;
}

function createRuntime(stationId: string, name = "Flixer Radio", tagline = "Your AI-Curated Music Station"): StationRuntime {
	return {
		stationId,
		mode: "auto",
		running: false,
		ingestActive: false,
		manualGraceTimer: null,
		manualTrack: null,
		listenerCount: 0,
		forceDjBreak: false,
		pendingSeekTailSeconds: null,
		currentTrack: null,
		pendingTransition: null,
		recentTracks: [],
		activeGenre: null,
		genreStartedAt: 0,
		tracksSinceDj: 0,
		djSpeaking: false,
		djTranscript: null,
		djGenerator: null,
		trackStartedAt: null,
		stationName: name,
		stationTagline: tagline,
	};
}

function base64Url(input: string): string {
	return Buffer.from(input, "utf8").toString("base64url");
}

/**
 * Multi-station Flixer Radio broadcast engine.
 * Each station has an independent runtime, single real-time MP3 encoder,
 * smooth crossfading + ducking, and optional zero-listener idle shutdown.
 */
@Injectable()
export class RadioBroadcastService {

	private readonly events = new EventEmitter();
	private readonly runtimes = new Map<string, StationRuntime>();
	private readonly pendingDjAudio = new Map<string, { filePath: string; timer: NodeJS.Timeout }>();
	private wsListenerCount = 0;

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly roots: MediaRootsService,
		private readonly settings: RadioSettingsService,
		private readonly aiClient: RadioAiClient,
		private readonly elevenLabs: RadioElevenLabsService,
	) {}

	onStateChange(listener: (state: RadioNowPlaying) => void): () => void {
		this.events.on("state", listener);
		return () => this.events.off("state", listener);
	}

	incrementWsListeners(): void {
		this.wsListenerCount += 1;
	}

	decrementWsListeners(): void {
		this.wsListenerCount = Math.max(0, this.wsListenerCount - 1);
	}

	private getOrCreateRuntime(stationId: string, name?: string, tagline?: string): StationRuntime {
		let rt = this.runtimes.get(stationId);
		if (!rt) {
			rt = createRuntime(stationId, name, tagline);
			this.runtimes.set(stationId, rt);
		} else {
			if (name) rt.stationName = name;
			if (tagline) rt.stationTagline = tagline;
		}
		return rt;
	}

	async syncPermanentStations(): Promise<void> {
		const stations = await this.dataSource.getRepository(RadioStation).find();
		for (const station of stations) {
			const rt = this.getOrCreateRuntime(station.id, station.name, station.description);
			rt.mode = station.mode === "manual" ? "manual" : "auto";
			if (!station.enabled) {
				if (rt.running) this.stopNow(station.id);
				continue;
			}
			if (rt.mode === "manual") {
				// Manual stations only broadcast when an admin connects via RTMP or Flixer DJ.
				continue;
			}
			if (!station.pauseWhenIdle && !rt.running) {
				try {
					await this.callStreamerRadioAdmin(station.id, "start");
				} catch (error) {
					$log.warn(
						"Flixer Radio [%s] failed to auto-start on flixer-streamer: %s",
						station.name,
						error instanceof Error ? error.message : String(error),
					);
				}
			}
		}
	}

	async getStreamerStreamUrl(stationId: string, userId: string): Promise<string> {
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId });
		if (!station) throw new NotFound("Radio station not found.");

		const secret = Buffer.from(appConfig().get("appSecret") ?? "");
		if (secret.length < 32) {
			throw new ServiceUnavailable("APP_SECRET must be set to at least 32 bytes to issue radio stream tokens.");
		}

		await this.assertStreamerReachable();

		const now = Math.floor(Date.now() / 1000);
		const claims = {
			iss: "flixer",
			aud: "flixer-streamer",
			sub: userId,
			userId,
			mediaItemId: station.id,
			mediaSourceId: station.id,
			playSessionId: randomUUID(),
			mediaLocator: `radio:${station.id}`,
			iat: now,
			exp: now + STREAM_TOKEN_TTL_SECONDS,
			jti: randomUUID(),
		};
		const signingInput = `${base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
		const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
		const streamerPublicUrl = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");
		return `${streamerPublicUrl}/streamer/api/v1/radio/${signingInput}.${signature}`;
	}

	getNowPlaying(stationId: string, fallbackName = "Flixer Radio", fallbackTagline = "Your AI-Curated Music Station"): RadioNowPlaying {
		const rt = this.runtimes.get(stationId);
		if (!rt) {
			return {
				stationId,
				stationName: fallbackName,
				stationTagline: fallbackTagline,
				mode: "auto",
				isLive: false,
				listenerCount: 0,
				djSpeaking: false,
				djTranscript: null,
				djGenerator: null,
				startedAt: null,
				track: null,
			};
		}
		const track = rt.currentTrack
			? {
					id: rt.currentTrack.dto.id,
					title: rt.currentTrack.dto.title,
					artist: rt.currentTrack.dto.artist ?? null,
					album: rt.currentTrack.dto.album ?? null,
					year: rt.currentTrack.dto.year ?? null,
					durationSeconds: rt.currentTrack.dto.duration_seconds ?? null,
					hasCover: rt.currentTrack.hasCover,
				}
			: rt.manualTrack
				? {
						id: rt.manualTrack.id || "manual",
						title: rt.manualTrack.title,
						artist: rt.manualTrack.artist ?? null,
						album: rt.manualTrack.album ?? null,
						year: rt.manualTrack.year ?? null,
						durationSeconds: rt.manualTrack.durationSeconds ?? null,
						hasCover: Boolean(rt.manualTrack.hasCover),
					}
				: null;
		return {
			stationId: rt.stationId,
			stationName: rt.stationName,
			stationTagline: rt.stationTagline,
			mode: rt.mode,
			isLive: rt.running,
			listenerCount: rt.listenerCount,
			djSpeaking: rt.djSpeaking,
			djTranscript: rt.djTranscript,
			djGenerator: rt.djGenerator,
			startedAt: rt.trackStartedAt,
			track,
		};
	}

	getAllNowPlaying(): RadioNowPlaying[] {
		return [...this.runtimes.values()].map((rt) => this.getNowPlaying(rt.stationId));
	}

	skipCurrentTrack(stationId: string): void {
		const rt = this.runtimes.get(stationId);
		if (!rt || !rt.running) return;
		void this.callStreamerRadioAdmin(stationId, "skip").catch((error) => {
			$log.warn("Flixer Radio [%s] skip failed: %s", rt.stationName, error instanceof Error ? error.message : String(error));
		});
	}

	triggerDjBreak(stationId: string): void {
		const rt = this.runtimes.get(stationId);
		if (!rt) return;
		rt.forceDjBreak = true;
		if (rt.running) {
			this.skipCurrentTrack(stationId);
		}
	}

	skipToBeforeDj(stationId: string, secondsBeforeEnd = 20): void {
		const rt = this.runtimes.get(stationId);
		if (!rt || !rt.running || !rt.currentTrack) return;
		rt.forceDjBreak = true;
		rt.pendingSeekTailSeconds = Math.max(3, secondsBeforeEnd);
		void this.callStreamerRadioAdmin(stationId, "seek-tail").catch((error) => {
			$log.warn("Flixer Radio [%s] seek-tail failed: %s", rt.stationName, error instanceof Error ? error.message : String(error));
		});
	}

	async startNow(stationId: string): Promise<void> {
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId });
		if (!station) throw new NotFound("Radio station not found.");
		this.getOrCreateRuntime(station.id, station.name, station.description);
		await this.callStreamerRadioAdmin(station.id, "start");
	}

	stopNow(stationId: string): void {
		const rt = this.runtimes.get(stationId);
		if (rt) {
			rt.running = false;
			rt.listenerCount = 0;
			rt.currentTrack = null;
			rt.pendingTransition = null;
			rt.activeGenre = null;
			rt.genreStartedAt = 0;
			rt.djSpeaking = false;
			rt.djTranscript = null;
			rt.trackStartedAt = null;
			this.emitState(rt);
		}
		void this.callStreamerRadioAdmin(stationId, "stop").catch((error) => {
			$log.warn("Flixer Radio [%s] stop failed: %s", rt?.stationName ?? stationId, error instanceof Error ? error.message : String(error));
		});
	}

	stopAll(): void {
		for (const stationId of this.runtimes.keys()) {
			this.stopNow(stationId);
		}
	}

	async nextForStreamer(stationId: string, listenerCount: number, seekTail = false): Promise<StreamerNextInstruction> {
		const [station, globalConfig] = await Promise.all([
			this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId }),
			this.settings.getConfig(),
		]);
		if (!station || !station.enabled || station.mode === "manual" || (station.pauseWhenIdle && listenerCount === 0)) {
			const rt = this.runtimes.get(stationId);
			if (rt) {
				rt.pendingTransition = null;
			}
			return {
				stop: true,
				stationName: station?.name ?? "Flixer Radio",
				stationTagline: station?.description ?? "",
				audioBitrateKbps: station?.audioBitrateKbps ?? globalConfig.audioBitrateKbps,
				crossfadeSeconds: station?.crossfadeSeconds ?? globalConfig.crossfadeSeconds,
				duckingVolume: globalConfig.duckingVolume,
				djVoiceVolume: globalConfig.djVoiceVolume,
				idleGraceSeconds: station?.idleGraceSeconds ?? globalConfig.idleGraceSeconds,
				pauseWhenIdle: station?.pauseWhenIdle ?? true,
				track: null,
				djBreak: null,
			};
		}

		const rt = this.getOrCreateRuntime(station.id, station.name, station.description);
		rt.listenerCount = listenerCount;
		const config = this.mergeStationConfig(globalConfig, station);
		const pool = await this.loadEligibleTracks(config, station.genres, station.artists);
		if (pool.length === 0) {
			$log.warn("Flixer Radio [%s] found no eligible music tracks; stopping.", rt.stationName);
			return {
				stop: true,
				stationName: station.name,
				stationTagline: station.description,
				audioBitrateKbps: config.audioBitrateKbps,
				crossfadeSeconds: config.crossfadeSeconds,
				duckingVolume: config.duckingVolume,
				djVoiceVolume: config.djVoiceVolume,
				idleGraceSeconds: config.idleGraceSeconds,
				pauseWhenIdle: station.pauseWhenIdle,
				track: null,
				djBreak: null,
			};
		}

		let nextTrack: PlayableRadioTrack;
		let startOffsetSeconds = 0;
		let djBreak: { filePath: string; durationMs: number; transcript: string; generator: "llm" | "template" } | null = null;

		if (seekTail && rt.currentTrack) {
			nextTrack = rt.currentTrack;
			const tailSec = rt.pendingSeekTailSeconds ?? 20;
			rt.pendingSeekTailSeconds = null;
			const dur = await this.resolveTrackDurationSeconds(nextTrack);
			startOffsetSeconds = dur && dur > tailSec ? Math.max(0, dur - tailSec) : 0;
			rt.pendingTransition = {
				track: nextTrack,
				djTranscript: rt.djTranscript,
				djGenerator: rt.djGenerator,
			};
		} else {
			const anchorTrack = rt.pendingTransition?.track ?? rt.currentTrack;
			const lastTranscript = rt.pendingTransition?.djTranscript ?? rt.djTranscript;
			const prepared = await this.prepareNextTransition(rt, config, pool, anchorTrack, lastTranscript);
			nextTrack = prepared.track;
			djBreak = prepared.djBreak;
			rt.pendingTransition = {
				track: nextTrack,
				djTranscript: djBreak?.transcript ?? null,
				djGenerator: djBreak?.generator ?? null,
			};
		}

		let djInstruction: StreamerNextDjBreak | null = null;
		if (djBreak) {
			const audioId = this.registerPendingDjAudio(djBreak.filePath);
			djInstruction = {
				audioUrl: `/api/v1/streamer/radio/dj-audio/${audioId}`,
				durationMs: djBreak.durationMs,
				transcript: djBreak.transcript,
				generator: djBreak.generator,
			};
		}

		return {
			stop: false,
			stationName: station.name,
			stationTagline: station.description,
			audioBitrateKbps: config.audioBitrateKbps,
			crossfadeSeconds: config.crossfadeSeconds,
			duckingVolume: config.duckingVolume,
			djVoiceVolume: config.djVoiceVolume,
			idleGraceSeconds: config.idleGraceSeconds,
			pauseWhenIdle: station.pauseWhenIdle,
			track: {
				id: nextTrack.dto.id,
				title: nextTrack.dto.title,
				rootId: nextTrack.rootId,
				relativePath: nextTrack.relativePath,
				startOffsetSeconds,
			},
			djBreak: djInstruction,
		};
	}

	async takeDjAudio(audioId: string): Promise<Buffer> {
		const entry = this.pendingDjAudio.get(audioId);
		if (!entry) {
			throw new NotFound("DJ audio not found.");
		}
		this.pendingDjAudio.delete(audioId);
		clearTimeout(entry.timer);
		try {
			return await readFile(entry.filePath);
		} finally {
			await unlink(entry.filePath).catch(() => undefined);
		}
	}

	async handleStreamerEvent(stationId: string, event: StreamerRadioEvent): Promise<void> {
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId }).catch(() => null);
		const rt = this.getOrCreateRuntime(stationId, station?.name, station?.description);
		if (station) {
			rt.mode = station.mode === "manual" ? "manual" : "auto";
		}
		if (typeof event.listenerCount === "number" && event.listenerCount >= 0) {
			rt.listenerCount = event.listenerCount;
		}

		switch (event.type) {
			case "ingest-started": {
				if (rt.manualGraceTimer) {
					clearTimeout(rt.manualGraceTimer);
					rt.manualGraceTimer = null;
				}
				rt.ingestActive = true;
				rt.running = true;
				rt.trackStartedAt = rt.trackStartedAt || new Date().toISOString();
				break;
			}
			case "ingest-stopped": {
				rt.ingestActive = false;
				if (!rt.manualGraceTimer) {
					rt.manualGraceTimer = setTimeout(() => {
						rt.manualGraceTimer = null;
						if (!rt.ingestActive) {
							rt.running = false;
							rt.listenerCount = 0;
							rt.manualTrack = null;
							rt.trackStartedAt = null;
							this.emitState(rt);
						}
					}, MANUAL_DISCONNECT_GRACE_MS);
					rt.manualGraceTimer.unref?.();
				}
				break;
			}
			case "track-started": {
				if (rt.pendingTransition) {
					if (rt.currentTrack && rt.currentTrack.dto.id !== rt.pendingTransition.track.dto.id) {
						rt.recentTracks = [...rt.recentTracks.slice(-14), rt.currentTrack];
					}
					rt.currentTrack = rt.pendingTransition.track;
					rt.djTranscript = rt.pendingTransition.djTranscript;
					rt.djGenerator = rt.pendingTransition.djGenerator;
					rt.pendingTransition = null;
				}
				rt.running = true;
				rt.trackStartedAt = new Date().toISOString();
				rt.djSpeaking = false;
				break;
			}
			case "dj-started": {
				rt.running = true;
				rt.djSpeaking = true;
				break;
			}
			case "dj-ended": {
				rt.djSpeaking = false;
				break;
			}
			case "listeners": {
				break;
			}
			case "stopped": {
				if (rt.manualGraceTimer) {
					clearTimeout(rt.manualGraceTimer);
					rt.manualGraceTimer = null;
				}
				rt.ingestActive = false;
				rt.running = false;
				rt.listenerCount = 0;
				rt.currentTrack = null;
				rt.manualTrack = null;
				rt.pendingTransition = null;
				rt.activeGenre = null;
				rt.genreStartedAt = 0;
				rt.djSpeaking = false;
				rt.djTranscript = null;
				rt.trackStartedAt = null;
				break;
			}
		}

		this.emitState(rt);
	}

	async updateManualNowPlaying(stationId: string, metadata: ManualTrackMetadata | null): Promise<void> {
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId }).catch(() => null);
		const rt = this.getOrCreateRuntime(stationId, station?.name, station?.description);
		if (station) {
			rt.mode = station.mode === "manual" ? "manual" : "auto";
		}
		rt.manualTrack = metadata;
		rt.trackStartedAt = metadata ? new Date().toISOString() : rt.trackStartedAt;
		this.emitState(rt);
	}

	async getDjIngestSession(stationId: string, userId: string): Promise<{
		ingestWsUrl: string;
		stationId: string;
		stationName: string;
		audioBitrateKbps: number;
	}> {
		const repo = this.dataSource.getRepository(RadioStation);
		const station = await repo.findOneBy({ id: stationId });
		if (!station) throw new NotFound("Radio station not found.");

		// Ensure the station is enabled and runtime mode is registered so listeners immediately see it once live
		if (!station.enabled) {
			station.enabled = true;
			await repo.save(station);
		}
		const rt = this.getOrCreateRuntime(station.id, station.name, station.description);
		rt.mode = station.mode === "manual" ? "manual" : "auto";

		const secret = Buffer.from(appConfig().get("appSecret") ?? "");
		if (secret.length < 32) {
			throw new ServiceUnavailable("APP_SECRET must be set to at least 32 bytes to issue DJ ingest tokens.");
		}

		await this.assertStreamerReachable();

		const now = Math.floor(Date.now() / 1000);
		const claims = {
			iss: "flixer",
			aud: "flixer-streamer",
			sub: userId,
			userId,
			mediaItemId: station.id,
			mediaSourceId: station.id,
			playSessionId: randomUUID(),
			mediaLocator: `radio-ingest:${station.id}`,
			iat: now,
			exp: now + STREAM_TOKEN_TTL_SECONDS,
			jti: randomUUID(),
		};
		const signingInput = `${base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
		const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
		const streamerPublicUrl = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");
		const bitrate = station.audioBitrateKbps || 192;
		const ingestWsUrl = `${streamerPublicUrl}/streamer/api/v1/radio/ingest/${signingInput}.${signature}?bitrate=${bitrate}`;

		return {
			ingestWsUrl,
			stationId: station.id,
			stationName: station.name,
			audioBitrateKbps: bitrate,
		};
	}

	async verifyRtmpPublish(streamKey: string, stationId: string): Promise<{
		allowed: boolean;
		stationId: string;
		stationName: string;
		audioBitrateKbps: number;
	}> {
		const keyOk = await this.settings.verifyManualStreamKey(streamKey);
		if (!keyOk) {
			return { allowed: false, stationId, stationName: "", audioBitrateKbps: 192 };
		}
		const normalizedId = stationId.trim().toLowerCase();
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: normalizedId }).catch(() => null);
		if (!station || !station.enabled || station.mode !== "manual") {
			return { allowed: false, stationId: normalizedId, stationName: "", audioBitrateKbps: 192 };
		}
		return {
			allowed: true,
			stationId: station.id,
			stationName: station.name,
			audioBitrateKbps: station.audioBitrateKbps || 192,
		};
	}

	private registerPendingDjAudio(filePath: string): string {
		const audioId = randomUUID();
		const timer = setTimeout(() => {
			this.pendingDjAudio.delete(audioId);
			void unlink(filePath).catch(() => undefined);
		}, DJ_AUDIO_TTL_MS);
		timer.unref?.();
		this.pendingDjAudio.set(audioId, { filePath, timer });
		return audioId;
	}

	private async assertStreamerReachable(): Promise<void> {
		const baseUrl = (appConfig().get("streamerInternalUrl") || "http://localhost:8091").replace(/\/+$/, "");
		try {
			const response = await fetch(`${baseUrl}/healthz`, {
				method: "GET",
				signal: AbortSignal.timeout(2000),
			});
			if (!response.ok) {
				throw new ServiceUnavailable(`flixer-streamer health check returned ${response.status}.`);
			}
		} catch (error) {
			if (error instanceof ServiceUnavailable) throw error;
			throw new ServiceUnavailable("flixer-streamer is unavailable for radio streaming.");
		}
	}

	private async callStreamerRadioAdmin(stationId: string, action: "start" | "skip" | "seek-tail" | "stop"): Promise<void> {
		const baseUrl = (appConfig().get("streamerInternalUrl") || "http://localhost:8091").replace(/\/+$/, "");
		let response: Response;
		try {
			response = await fetch(`${baseUrl}/api/v1/admin/radio/stations/${encodeURIComponent(stationId)}/${action}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${this.adminKey()}`,
				},
				signal: AbortSignal.timeout(5000),
			});
		} catch {
			throw new ServiceUnavailable("flixer-streamer is unavailable for radio streaming.");
		}
		if (!response.ok) {
			throw new ServiceUnavailable(`flixer-streamer returned ${response.status} for radio ${action}.`);
		}
	}

	private adminKey(): string {
		const secret = appConfig().get("appSecret") ?? "";
		if (Buffer.byteLength(secret) < 32) {
			throw new ServiceUnavailable("APP_SECRET must be set to at least 32 bytes to manage radio streams.");
		}
		return createHmac("sha256", secret).update("flixer-streamer:admin:v1").digest("hex");
	}

	private emitState(rt: StationRuntime): void {
		this.events.emit("state", this.getNowPlaying(rt.stationId));
	}

	private mergeStationConfig(globalConfig: RadioConfig, station: RadioStation): RadioConfig {
		const personaRaw = station.djPersona;
		const djPersona: RadioDjPersona =
			personaRaw === "chill" || personaRaw === "classic_fm" || personaRaw === "custom" ? personaRaw : "energetic";
		return {
			...globalConfig,
			enabled: station.enabled,
			stationName: station.name,
			stationTagline: station.description,
			libraryIds: station.libraryIds.length > 0 ? station.libraryIds : globalConfig.libraryIds,
			folderPrefixes: station.folderPrefixes.length > 0 ? station.folderPrefixes : globalConfig.folderPrefixes,
			idleGraceSeconds: station.idleGraceSeconds,
			audioBitrateKbps: station.audioBitrateKbps,
			djEnabled: station.djEnabled,
			djFrequencyTracks: station.djFrequencyTracks,
			djPersona,
			djCustomPrompt: station.djCustomPrompt || globalConfig.djCustomPrompt,
			avoidRepeatArtist: station.avoidRepeatArtist,
			genreRotationMinutes: station.genreRotationMinutes,
			crossfadeSeconds: station.crossfadeSeconds,
		};
	}

	private async prepareNextTransition(
		rt: StationRuntime,
		config: RadioConfig,
		pool: PlayableRadioTrack[],
		anchorTrack: PlayableRadioTrack | null,
		lastTranscript: string | null,
	): Promise<{
		track: PlayableRadioTrack;
		djBreak: { filePath: string; durationMs: number; transcript: string; generator: "llm" | "template" } | null;
	}> {
		const targetGenre = this.resolveTargetGenre(rt, config, pool);
		const track = await this.pickNextTrack(rt, pool, anchorTrack, config.avoidRepeatArtist, targetGenre);
		const shouldDjSpeak =
			config.djEnabled &&
			(rt.forceDjBreak || rt.tracksSinceDj >= config.djFrequencyTracks || anchorTrack === null);
		rt.forceDjBreak = false;

		const ttsReady =
			config.ttsProvider === "flixer_ai"
				? Boolean(config.aiVoiceId)
				: Boolean(config.elevenLabsVoiceId && (config.elevenLabsApiKey || config.cacheReuseGenericPhrases));

		let djBreak: { filePath: string; durationMs: number; transcript: string; generator: "llm" | "template" } | null = null;
		if (shouldDjSpeak && ttsReady) {
			djBreak = await this.prepareDjBreak(config, anchorTrack, track, lastTranscript);
			if (djBreak) rt.tracksSinceDj = 0;
		} else {
			rt.tracksSinceDj += 1;
		}
		return { track, djBreak };
	}

	private async resolveTrackDurationSeconds(track: PlayableRadioTrack): Promise<number | null> {
		if (track.dto.duration_seconds && track.dto.duration_seconds > 0) return track.dto.duration_seconds;
		try {
			const { stdout } = await execFileAsync(
				"ffprobe",
				["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", track.filePath],
				{ timeout: 5000 },
			);
			const parsed = Number.parseFloat(stdout.trim());
			if (Number.isFinite(parsed) && parsed > 0) {
				track.dto.duration_seconds = parsed;
				return parsed;
			}
		} catch {
			// ignore
		}
		return null;
	}

	private async loadEligibleTracks(config: RadioConfig, stationGenres: string[], stationArtists: string[]): Promise<PlayableRadioTrack[]> {
		const rootMap = new Map(this.roots.list().map((r) => [r.id, r.path]));
		const qb = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.select(["item.id", "item.parentId", "item.libraryId", "item.title", "item.year", "item.rootId", "item.relativePath", "item.metadata", "item.technical", "item.images"])
			.where("item.type = :type", { type: "track" })
			.andWhere("item.isPlaceholder = false")
			.andWhere("item.rootId IS NOT NULL")
			.andWhere("item.relativePath IS NOT NULL");

		if (config.libraryIds.length > 0) {
			qb.andWhere("item.libraryId IN (:...libraryIds)", { libraryIds: config.libraryIds });
		}

		const rows = await qb.orderBy("item.updatedAt", "DESC").take(10000).getMany();
		const allowedGenres = new Set(stationGenres.map((g) => g.trim().toLowerCase()).filter(Boolean));
		const allowedArtists = new Set(stationArtists.map((a) => a.trim().toLowerCase()).filter(Boolean));
		const parentMap = new Map<string, { id: string; parentId: string | null; title: string; metadata: Record<string, unknown> | null }>();
		if (allowedGenres.size > 0 || allowedArtists.size > 0) {
			const parentIds = Array.from(new Set(rows.map((r) => r.parentId).filter((id): id is string => Boolean(id))));
			if (parentIds.length > 0) {
				const parents = await this.dataSource
					.getRepository(MediaItem)
					.createQueryBuilder("p")
					.select(["p.id", "p.parentId", "p.title", "p.metadata"])
					.where("p.id IN (:...ids)", { ids: parentIds })
					.getMany();
				for (const p of parents) {
					parentMap.set(p.id, { id: p.id, parentId: p.parentId ?? null, title: p.title, metadata: (p.metadata ?? null) as Record<string, unknown> | null });
				}
				const grandParentIds = Array.from(new Set(parents.map((p) => p.parentId).filter((id): id is string => Boolean(id) && !parentMap.has(id))));
				if (grandParentIds.length > 0) {
					const grandParents = await this.dataSource
						.getRepository(MediaItem)
						.createQueryBuilder("gp")
						.select(["gp.id", "gp.parentId", "gp.title", "gp.metadata"])
						.where("gp.id IN (:...ids)", { ids: grandParentIds })
						.getMany();
					for (const gp of grandParents) {
						parentMap.set(gp.id, { id: gp.id, parentId: gp.parentId ?? null, title: gp.title, metadata: (gp.metadata ?? null) as Record<string, unknown> | null });
					}
				}
			}
		}
		const tracks: PlayableRadioTrack[] = [];

		for (const row of rows) {
			if (!row.rootId || !row.relativePath) continue;
			if (config.folderPrefixes.length > 0) {
				const relLower = row.relativePath.toLowerCase();
				if (!config.folderPrefixes.some((prefix) => relLower.startsWith(prefix.toLowerCase()))) continue;
			}
			const rootPath = rootMap.get(row.rootId);
			if (!rootPath) continue;
			try {
				const segments = parseRelativePath(row.relativePath);
				const abs = resolve(rootPath, ...segments);
				const resolvedRoot = resolve(rootPath);
				if (!abs.startsWith(`${resolvedRoot}${sep}`)) continue;

				const meta = (row.metadata ?? {}) as Record<string, unknown>;
				const tech = (row.technical ?? {}) as Record<string, unknown>;
				const parentItem = row.parentId ? parentMap.get(row.parentId) : undefined;
				const grandParentItem = parentItem?.parentId ? parentMap.get(parentItem.parentId) : undefined;

				const readGenres = (m: Record<string, unknown> | null | undefined): string[] => {
					if (!m) return [];
					const out: string[] = [];
					if (Array.isArray(m.genres)) {
						for (const g of m.genres) if (typeof g === "string" && g.trim()) out.push(g.trim());
					}
					if (typeof m.genre === "string" && m.genre.trim()) out.push(m.genre.trim());
					return out;
				};

				const trackGenres = readGenres(meta);
				const genres = trackGenres.length > 0
					? trackGenres
					: Array.from(new Set([...readGenres(parentItem?.metadata), ...readGenres(grandParentItem?.metadata)]));
				const artist = typeof meta.artist === "string" ? meta.artist : typeof meta.albumArtist === "string" ? meta.albumArtist : grandParentItem?.title ?? null;

				if (allowedGenres.size > 0 && !genres.some((g) => allowedGenres.has(g.trim().toLowerCase()))) continue;
				if (allowedArtists.size > 0) {
					const artistCandidates = new Set<string>();
					if (artist) artistCandidates.add(artist.trim().toLowerCase());
					if (Array.isArray(meta.artists)) {
						for (const a of meta.artists) if (typeof a === "string" && a.trim()) artistCandidates.add(a.trim().toLowerCase());
					}
					if (grandParentItem?.title) artistCandidates.add(grandParentItem.title.trim().toLowerCase());
					if (!Array.from(artistCandidates).some((a) => allowedArtists.has(a))) continue;
				}

				const album = typeof meta.album === "string" ? meta.album : null;
				const lufs = typeof tech.lufs === "number" ? tech.lufs : null;
				const durationSeconds = typeof tech.duration === "number" ? tech.duration : typeof meta.duration === "number" ? meta.duration : null;

				tracks.push({
					dto: { id: row.id, title: row.title, artist, album, year: row.year ?? null, genres, lufs, duration_seconds: durationSeconds },
					libraryId: row.libraryId,
					rootId: row.rootId,
					relativePath: row.relativePath,
					filePath: abs,
					hasCover: Boolean(row.images && Object.keys(row.images).length > 0),
				});
			} catch {
				// Skip invalid relative paths
			}
		}
		return tracks;
	}

	private resolveTargetGenre(rt: StationRuntime, config: RadioConfig, pool: PlayableRadioTrack[]): string | null {
		if (config.genreRotationMinutes <= 0) {
			rt.activeGenre = null;
			return null;
		}
		const genres = new Set<string>();
		for (const item of pool) {
			for (const g of item.dto.genres) {
				if (g.trim()) genres.add(g.trim());
			}
		}
		if (genres.size === 0) return null;

		const now = Date.now();
		const rotationMs = config.genreRotationMinutes * 60_000;
		if (!rt.activeGenre || now - rt.genreStartedAt >= rotationMs || !genres.has(rt.activeGenre)) {
			const others = [...genres].filter((g) => g.toLowerCase() !== rt.activeGenre?.toLowerCase());
			const choices = others.length > 0 ? others : [...genres];
			rt.activeGenre = choices[Math.floor(Math.random() * choices.length)];
			rt.genreStartedAt = now;
		}
		return rt.activeGenre;
	}

	private async pickNextTrack(
		rt: StationRuntime,
		pool: PlayableRadioTrack[],
		anchorTrack: PlayableRadioTrack | null,
		avoidRepeatArtist: boolean,
		targetGenre: string | null,
	): Promise<PlayableRadioTrack> {
		const recentIds = new Set(rt.recentTracks.map((t) => t.dto.id));
		if (anchorTrack) recentIds.add(anchorTrack.dto.id);
		let source = pool.filter((t) => !recentIds.has(t.dto.id));
		if (source.length === 0) source = pool;

		const anchorArtist = anchorTrack?.dto.artist?.trim().toLowerCase();
		if (avoidRepeatArtist && anchorArtist) {
			const nonRepeat = source.filter((t) => t.dto.artist?.trim().toLowerCase() !== anchorArtist);
			if (nonRepeat.length > 0) source = nonRepeat;
		}
		if (targetGenre) {
			const tg = targetGenre.trim().toLowerCase();
			const genreMatches = source.filter((t) => t.dto.genres.some((g) => g.trim().toLowerCase() === tg));
			if (genreMatches.length > 0) source = genreMatches;
		}

		const sampled = source.length <= 80 ? source : [...source].sort(() => Math.random() - 0.5).slice(0, 80);
		const aiResult = await this.aiClient.selectNextTracks(
			anchorTrack?.dto ?? null,
			rt.recentTracks.map((t) => t.dto),
			sampled.map((t) => t.dto),
			5,
			{ avoidRepeatArtist, targetGenre },
		);
		if (aiResult && aiResult.items.length > 0) {
			const topId = aiResult.items[0].id;
			const match = source.find((t) => t.dto.id === topId);
			if (match) return match;
		}
		return source[Math.floor(Math.random() * source.length)];
	}

	private async prepareDjBreak(
		config: RadioConfig,
		prevTrack: PlayableRadioTrack | null,
		nextTrack: PlayableRadioTrack,
		lastTranscript: string | null = null,
	): Promise<{ filePath: string; durationMs: number; transcript: string; generator: "llm" | "template" } | null> {
		const mentionChance = config.djStationMentionChance;
		const includeOpener = prevTrack === null ? mentionChance > 0 : Math.random() < mentionChance;
		const includeCloser = !includeOpener && Math.random() < mentionChance * 0.8;
		const script = await this.aiClient.generateDjScript({
			stationName: config.stationName,
			previousTrack: prevTrack?.dto ?? null,
			nextTrack: nextTrack.dto,
			previousDjScript: lastTranscript,
			persona: config.djPersona,
			customPrompt: config.djCustomPrompt,
			systemPrompt: config.djSystemPrompt,
			temperature: config.djTemperature,
			maxTokens: config.djMaxTokens,
			useLlm: config.djUseLlm,
			allowDownloads: true,
			includeOpener,
			includeCloser,
		});
		if (!script) return null;

		const slots: Array<{ type: "station_opener" | "track_outro" | "bridge" | "track_intro" | "station_closer"; text: string | null; trackId?: string | null }> = [
			{ type: "station_opener", text: script.station_opener },
			{ type: "track_outro", text: script.track_outro, trackId: prevTrack?.dto.id ?? null },
			{ type: "bridge", text: script.bridge },
			{ type: "track_intro", text: script.track_intro, trackId: nextTrack.dto.id },
			{ type: "station_closer", text: script.station_closer },
		];

		const clips: CachedPhraseClip[] = [];
		for (const slot of slots) {
			if (!slot.text) continue;
			try {
				const clip = await this.elevenLabs.getOrSynthesizePhrase({
					phraseType: slot.type,
					text: slot.text,
					trackId: slot.trackId ?? null,
					config,
				});
				if (clip) clips.push(clip);
			} catch (error) {
				$log.warn("TTS synthesis failed for slot %s: %s", slot.type, error instanceof Error ? error.message : String(error));
			}
		}

		if (clips.length === 0) return null;

		const outDir = join(tmpdir(), "flixer-radio");
		await mkdir(outDir, { recursive: true });
		const outPath = join(outDir, `dj-break-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
		const listPath = `${outPath}.txt`;
		const listContent = clips.map((c) => `file '${c.absolutePath.replace(/'/g, "'\\''")}'`).join("\n");
		await writeFile(listPath, listContent, "utf8");

		const speed = config.djVoiceSpeed;
		const speedArgs = Math.abs(speed - 1.0) > 0.01 ? ["-filter:a", `atempo=${speed.toFixed(2)}`] : [];

		try {
			await new Promise<void>((resolvePromise, rejectPromise) => {
				const concat = spawn("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", listPath, ...speedArgs, "-c:a", "libmp3lame", "-ar", "44100", "-ac", "2", "-b:a", "192k", outPath]);
				concat.on("exit", (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(`concat exited ${code}`))));
				concat.on("error", rejectPromise);
			});
		} finally {
			await unlink(listPath).catch(() => undefined);
		}

		const rawDurationMs = clips.reduce((acc, c) => acc + c.durationMs, 0);
		const durationMs = Math.round(rawDurationMs / speed);
		return {
			filePath: outPath,
			durationMs,
			transcript: clips.map((c) => c.text).join(" "),
			generator: script.generator,
		};
	}
}
