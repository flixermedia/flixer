import { Inject, Injectable } from "@tsed/di";
import { NotFound } from "@tsed/exceptions";
import { $log } from "@tsed/logger";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { RadioStation } from "../../entities/radioStation.entity.js";
import { MediaRootsService, parseRelativePath } from "../mediaLibraries/mediaRootsService.js";
import { RadioAiClient, type RadioTrackCandidateDto } from "./radioAiClient.js";
import { RadioElevenLabsService, type CachedPhraseClip } from "./radioElevenLabsService.js";
import { RadioSettingsService, type RadioConfig, type RadioDjPersona } from "./radioSettingsService.js";

const execFileAsync = promisify(execFile);
const PCM_BYTES_PER_SEC = 44_100 * 2 * 2;
const SILENCE_FILTER = "silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=1.2:stop_threshold=-50dB";

export interface RadioNowPlaying {
	stationId: string;
	stationName: string;
	stationTagline: string;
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
	relativePath: string;
	filePath: string;
	hasCover: boolean;
}

interface StationRuntime {
	stationId: string;
	httpListeners: Set<PassThrough>;
	running: boolean;
	stopRequested: boolean;
	skipRequested: boolean;
	forceDjBreak: boolean;
	pendingSeekTailSeconds: number | null;
	idleTimer: NodeJS.Timeout | null;
	encoderProc: ChildProcess | null;
	activeDecoder: ChildProcess | null;
	loopPromise: Promise<void> | null;
	currentTrack: PlayableRadioTrack | null;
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
		httpListeners: new Set(),
		running: false,
		stopRequested: false,
		skipRequested: false,
		forceDjBreak: false,
		pendingSeekTailSeconds: null,
		idleTimer: null,
		encoderProc: null,
		activeDecoder: null,
		loopPromise: null,
		currentTrack: null,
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

/**
 * Multi-station Flixer Radio broadcast engine.
 * Each station has an independent runtime, single real-time MP3 encoder,
 * smooth crossfading + ducking, and optional zero-listener idle shutdown.
 */
@Injectable()
export class RadioBroadcastService {

	private readonly events = new EventEmitter();
	private readonly runtimes = new Map<string, StationRuntime>();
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
			if (!station.enabled) {
				if (rt.running) this.stopNow(station.id);
				continue;
			}
			if (!station.pauseWhenIdle && !rt.running) {
				await this.ensureStarted(station);
			}
		}
	}

	async subscribeHttpStream(stationId: string): Promise<PassThrough> {
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId });
		if (!station) throw new NotFound("Radio station not found.");

		const rt = this.getOrCreateRuntime(station.id, station.name, station.description);
		const stream = new PassThrough({ highWaterMark: 64 * 1024 });
		rt.httpListeners.add(stream);
		this.cancelIdleTimer(rt);

		const cleanup = () => {
			if (rt.httpListeners.delete(stream)) {
				$log.info("Flixer Radio [%s] listener disconnected (active=%d).", station.name, rt.httpListeners.size);
				this.emitState(rt);
				void this.scheduleIdleShutdownIfEmpty(rt);
			}
		};
		stream.once("close", cleanup);
		stream.once("error", cleanup);

		if (!rt.running) {
			await this.ensureStarted(station);
		} else {
			this.emitState(rt);
		}
		$log.info("Flixer Radio [%s] listener connected (active=%d).", station.name, rt.httpListeners.size);
		return stream;
	}

	getNowPlaying(stationId: string, fallbackName = "Flixer Radio", fallbackTagline = "Your AI-Curated Music Station"): RadioNowPlaying {
		const rt = this.runtimes.get(stationId);
		if (!rt) {
			return {
				stationId,
				stationName: fallbackName,
				stationTagline: fallbackTagline,
				isLive: false,
				listenerCount: 0,
				djSpeaking: false,
				djTranscript: null,
				djGenerator: null,
				startedAt: null,
				track: null,
			};
		}
		return {
			stationId: rt.stationId,
			stationName: rt.stationName,
			stationTagline: rt.stationTagline,
			isLive: rt.running,
			listenerCount: rt.httpListeners.size,
			djSpeaking: rt.djSpeaking,
			djTranscript: rt.djTranscript,
			djGenerator: rt.djGenerator,
			startedAt: rt.trackStartedAt,
			track: rt.currentTrack
				? {
						id: rt.currentTrack.dto.id,
						title: rt.currentTrack.dto.title,
						artist: rt.currentTrack.dto.artist ?? null,
						album: rt.currentTrack.dto.album ?? null,
						year: rt.currentTrack.dto.year ?? null,
						durationSeconds: rt.currentTrack.dto.duration_seconds ?? null,
						hasCover: rt.currentTrack.hasCover,
					}
				: null,
		};
	}

	getAllNowPlaying(): RadioNowPlaying[] {
		return [...this.runtimes.values()].map((rt) => this.getNowPlaying(rt.stationId));
	}

	skipCurrentTrack(stationId: string): void {
		const rt = this.runtimes.get(stationId);
		if (!rt || !rt.running) return;
		rt.skipRequested = true;
		rt.activeDecoder?.kill("SIGTERM");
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
		this.skipCurrentTrack(stationId);
	}

	async startNow(stationId: string): Promise<void> {
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId });
		if (!station) throw new NotFound("Radio station not found.");
		await this.ensureStarted(station);
	}

	stopNow(stationId: string): void {
		const rt = this.runtimes.get(stationId);
		if (!rt) return;
		this.cancelIdleTimer(rt);
		rt.stopRequested = true;
		rt.running = false;
		rt.activeDecoder?.kill("SIGTERM");
		rt.activeDecoder = null;
		rt.encoderProc?.stdin?.end();
		rt.encoderProc?.kill("SIGTERM");
		rt.encoderProc = null;
		for (const listener of rt.httpListeners) {
			listener.end();
		}
		rt.httpListeners.clear();
		rt.currentTrack = null;
		rt.activeGenre = null;
		rt.genreStartedAt = 0;
		rt.djSpeaking = false;
		rt.djTranscript = null;
		rt.trackStartedAt = null;
		this.emitState(rt);
	}

	stopAll(): void {
		for (const stationId of this.runtimes.keys()) {
			this.stopNow(stationId);
		}
	}

	private cancelIdleTimer(rt: StationRuntime): void {
		if (rt.idleTimer) {
			clearTimeout(rt.idleTimer);
			rt.idleTimer = null;
		}
	}

	private async scheduleIdleShutdownIfEmpty(rt: StationRuntime): Promise<void> {
		if (rt.httpListeners.size > 0 || !rt.running) return;
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: rt.stationId }).catch(() => null);
		if (station && !station.pauseWhenIdle) return;

		this.cancelIdleTimer(rt);
		const graceMs = (station?.idleGraceSeconds ?? 10) * 1000;
		rt.idleTimer = setTimeout(() => {
			if (rt.httpListeners.size === 0 && rt.running) {
				$log.info("Flixer Radio [%s] has 0 listeners after idle grace period; stopping.", rt.stationName);
				this.stopNow(rt.stationId);
			}
		}, graceMs);
	}

	private async ensureStarted(station: RadioStation): Promise<void> {
		const rt = this.getOrCreateRuntime(station.id, station.name, station.description);
		if (rt.running) return;
		rt.stopRequested = false;
		rt.running = true;
		rt.loopPromise = this.runBroadcastLoop(rt)
			.catch((error) => {
				$log.error("Flixer Radio [%s] loop error: %s", rt.stationName, error instanceof Error ? error.stack || error.message : String(error));
				this.stopNow(rt.stationId);
			})
			.finally(() => {
				rt.running = false;
				rt.loopPromise = null;
				this.emitState(rt);
			});
	}

	private emitState(rt: StationRuntime): void {
		this.events.emit("state", this.getNowPlaying(rt.stationId));
	}

	private ensureEncoder(rt: StationRuntime, bitrateKbps: number): ChildProcess {
		if (rt.encoderProc && !rt.encoderProc.killed) {
			return rt.encoderProc;
		}
		const proc = spawn(
			"ffmpeg",
			["-re", "-f", "s16le", "-ar", "44100", "-ac", "2", "-i", "pipe:0", "-f", "mp3", "-ar", "44100", "-ac", "2", "-b:a", `${bitrateKbps}k`, "pipe:1"],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		rt.encoderProc = proc;
		proc.stdout?.on("data", (chunk: Buffer) => {
			for (const listener of rt.httpListeners) {
				if (listener.destroyed || listener.writableLength > 512 * 1024) {
					if (!listener.destroyed) listener.destroy();
					continue;
				}
				listener.write(chunk);
			}
		});
		proc.on("exit", () => {
			if (rt.encoderProc === proc) rt.encoderProc = null;
		});
		return proc;
	}

	private writePcmWithBackpressure(rt: StationRuntime, encoder: ChildProcess, chunk: Buffer, sourceStdout: NodeJS.ReadableStream): void {
		if (!encoder.stdin || encoder.stdin.destroyed || rt.stopRequested) return;
		const ok = encoder.stdin.write(chunk);
		if (!ok) {
			sourceStdout.pause();
			encoder.stdin.once("drain", () => {
				if (!rt.stopRequested) sourceStdout.resume();
			});
		}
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

	private async runBroadcastLoop(rt: StationRuntime): Promise<void> {
		$log.info("Flixer Radio [%s] broadcast started.", rt.stationName);
		let prevTailPcm: Buffer | null = null;
		let preloaded: Promise<{
			track: PlayableRadioTrack;
			djBreak: { filePath: string; durationMs: number; transcript: string; generator: "llm" | "template" } | null;
		}> | null = null;

		while (!rt.stopRequested) {
			const [station, globalConfig] = await Promise.all([
				this.dataSource.getRepository(RadioStation).findOneBy({ id: rt.stationId }),
				this.settings.getConfig(),
			]);
			if (!station || !station.enabled || (station.pauseWhenIdle && rt.httpListeners.size === 0)) {
				if (preloaded) {
					const unused = await preloaded.catch(() => null);
					if (unused?.djBreak) await unlink(unused.djBreak.filePath).catch(() => undefined);
					preloaded = null;
				}
				this.stopNow(rt.stationId);
				break;
			}

			rt.stationName = station.name;
			rt.stationTagline = station.description;
			const config = this.mergeStationConfig(globalConfig, station);
			const pool = await this.loadEligibleTracks(config, station.genres, station.artists);
			if (pool.length === 0) {
				$log.warn("Flixer Radio [%s] found no eligible music tracks; stopping.", rt.stationName);
				this.stopNow(rt.stationId);
				break;
			}

			const encoder = this.ensureEncoder(rt, config.audioBitrateKbps);
			const seekTail = rt.pendingSeekTailSeconds;
			rt.pendingSeekTailSeconds = null;

			let nextTrack: PlayableRadioTrack;
			let startOffsetSeconds = 0;
			let djBreak: { filePath: string; durationMs: number; transcript: string; generator: "llm" | "template" } | null = null;

			if (seekTail !== null && rt.currentTrack) {
				if (preloaded) {
					const unused = await preloaded.catch(() => null);
					if (unused?.djBreak) await unlink(unused.djBreak.filePath).catch(() => undefined);
					preloaded = null;
				}
				nextTrack = rt.currentTrack;
				const dur = await this.resolveTrackDurationSeconds(nextTrack);
				startOffsetSeconds = dur && dur > seekTail ? Math.max(0, dur - seekTail) : 0;
				prevTailPcm = null;
			} else if (preloaded) {
				const ready = await preloaded;
				preloaded = null;
				nextTrack = ready.track;
				djBreak = ready.djBreak;
			} else {
				const prepared = await this.prepareNextTransition(rt, config, pool, rt.currentTrack, rt.djTranscript);
				nextTrack = prepared.track;
				djBreak = prepared.djBreak;
			}

			const djBreakPath = djBreak?.filePath ?? null;
			const djDurationMs = djBreak?.durationMs ?? 0;
			const djTranscript = djBreak?.transcript ?? null;
			const djGenerator = djBreak?.generator ?? null;

			if (rt.currentTrack && rt.currentTrack.dto.id !== nextTrack.dto.id) {
				rt.recentTracks = [...rt.recentTracks.slice(-14), rt.currentTrack];
			}
			rt.currentTrack = nextTrack;
			rt.trackStartedAt = new Date().toISOString();
			rt.djSpeaking = Boolean(djBreakPath);
			rt.djTranscript = djTranscript;
			rt.djGenerator = djGenerator;
			this.emitState(rt);

			if (seekTail === null) {
				preloaded = this.prepareNextTransition(rt, config, pool, nextTrack, djTranscript);
			}

			let djDoneTimer: NodeJS.Timeout | null = null;
			if (djBreakPath && djDurationMs > 0) {
				djDoneTimer = setTimeout(() => {
					rt.djSpeaking = false;
					this.emitState(rt);
				}, djDurationMs + 2000);
			}

			rt.skipRequested = false;
			try {
				prevTailPcm = await this.streamSinglePassTrack(
					rt,
					encoder,
					nextTrack.filePath,
					prevTailPcm,
					djBreakPath,
					djDurationMs,
					config,
					startOffsetSeconds,
				);
			} catch (error) {
				if (!rt.stopRequested && !rt.skipRequested) {
					$log.warn("Flixer Radio [%s] decoder error on %s: %s", rt.stationName, nextTrack.dto.title, error instanceof Error ? error.message : String(error));
				}
				prevTailPcm = null;
			} finally {
				if (djDoneTimer) clearTimeout(djDoneTimer);
				if (djBreakPath) await unlink(djBreakPath).catch(() => undefined);
			}
		}

		if (preloaded) {
			const unused = await preloaded.catch(() => null);
			if (unused?.djBreak) await unlink(unused.djBreak.filePath).catch(() => undefined);
		}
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

	private async streamSinglePassTrack(
		rt: StationRuntime,
		encoder: ChildProcess,
		trackPath: string,
		prevTailPcm: Buffer | null,
		djBreakPath: string | null,
		djDurationMs: number,
		config: RadioConfig,
		startOffsetSeconds: number,
	): Promise<Buffer | null> {
		const fadeSec = config.crossfadeSeconds;
		const fadeBytes = Math.max(0, Math.round(fadeSec * PCM_BYTES_PER_SEC) - (Math.round(fadeSec * PCM_BYTES_PER_SEC) % 4));
		const djSec = djBreakPath && djDurationMs > 0 ? djDurationMs / 1000 : 0;
		const hasTail = Boolean(startOffsetSeconds <= 0 && prevTailPcm && prevTailPcm.length >= PCM_BYTES_PER_SEC && fadeSec > 0);

		const args: string[] = [];
		let tailFile: string | null = null;

		try {
			if (hasTail && prevTailPcm) {
				const dir = join(tmpdir(), "flixer-radio");
				await mkdir(dir, { recursive: true });
				tailFile = join(dir, `tail-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.pcm`);
				await writeFile(tailFile, prevTailPcm);
				args.push("-f", "s16le", "-ar", "44100", "-ac", "2", "-i", tailFile);
			}
			if (startOffsetSeconds > 0) args.push("-ss", startOffsetSeconds.toFixed(2));
			args.push("-i", trackPath);
			if (djBreakPath && djSec > 0) args.push("-i", djBreakPath);

			const filters: string[] = [];
			const nextInputIdx = hasTail ? 1 : 0;
			filters.push(`[${nextInputIdx}:a]${SILENCE_FILTER},aformat=sample_rates=44100:channel_layouts=stereo[next_clean]`);

			let musicLabel = "[next_clean]";
			if (hasTail) {
				const actualFade = Math.min(fadeSec, (prevTailPcm!.length / PCM_BYTES_PER_SEC) * 0.9);
				filters.push(`[0:a][next_clean]acrossfade=d=${actualFade.toFixed(2)}:c1=qsin:c2=qsin[xfaded]`);
				musicLabel = "[xfaded]";
			}

			let outLabel = musicLabel;
			if (djBreakPath && djSec > 0) {
				const djIdx = hasTail ? 2 : 1;
				const rampDown = 1.6;
				const djDelaySec = 1.9;
				const djDelayMs = Math.round(djDelaySec * 1000);
				const holdEnd = (djDelaySec + djSec + 0.15).toFixed(2);
				const rampUpEnd = (djDelaySec + djSec + 0.15 + 2.0).toFixed(2);
				const d = config.duckingVolume.toFixed(2);
				const djVol = config.djVoiceVolume.toFixed(2);
				const volExpr = `if(lt(t,${rampDown}),1-(1-${d})*(t/${rampDown}),if(lt(t,${holdEnd}),${d},if(lt(t,${rampUpEnd}),${d}+(1-${d})*((t-${holdEnd})/2.0),1)))`;
				filters.push(`${musicLabel}volume='${volExpr}':eval=frame[ducked]`);
				filters.push(`[${djIdx}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${djVol},adelay=${djDelayMs}|${djDelayMs}[dj]`);
				filters.push(`[ducked][dj]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[mixed]`);
				outLabel = "[mixed]";
			}

			args.push("-filter_complex", filters.join(";"), "-map", outLabel, "-vn", "-f", "s16le", "-ar", "44100", "-ac", "2", "pipe:1");
			return await this.decodeWithTailHold(rt, encoder, args, fadeBytes);
		} finally {
			if (tailFile) await unlink(tailFile).catch(() => undefined);
		}
	}

	private decodeWithTailHold(rt: StationRuntime, encoder: ChildProcess, args: string[], fadeBytes: number): Promise<Buffer | null> {
		return new Promise((resolvePromise, rejectPromise) => {
			const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
			rt.activeDecoder = proc;

			let tail = Buffer.alloc(0);
			proc.stdout.on("data", (chunk: Buffer) => {
				if (fadeBytes <= 0) {
					this.writePcmWithBackpressure(rt, encoder, chunk, proc.stdout);
					return;
				}
				const combined = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;
				if (combined.length > fadeBytes) {
					const emitLen = combined.length - fadeBytes;
					const alignedEmitLen = emitLen - (emitLen % 4);
					if (alignedEmitLen > 0) {
						this.writePcmWithBackpressure(rt, encoder, combined.subarray(0, alignedEmitLen), proc.stdout);
						tail = Buffer.from(combined.subarray(alignedEmitLen));
					} else {
						tail = combined;
					}
				} else {
					tail = combined;
				}
			});

			let stderr = "";
			proc.stderr.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-800);
			});
			proc.on("error", (err) => {
				if (rt.activeDecoder === proc) rt.activeDecoder = null;
				rejectPromise(err);
			});
			proc.on("exit", (code) => {
				if (rt.activeDecoder === proc) rt.activeDecoder = null;
				if (code === 0 || rt.stopRequested || rt.skipRequested) resolvePromise(tail.length > 0 ? tail : null);
				else rejectPromise(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`));
			});
		});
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
			.select(["item.id", "item.libraryId", "item.title", "item.year", "item.rootId", "item.relativePath", "item.metadata", "item.technical", "item.images"])
			.where("item.type = :type", { type: "track" })
			.andWhere("item.isPlaceholder = false")
			.andWhere("item.rootId IS NOT NULL")
			.andWhere("item.relativePath IS NOT NULL");

		if (config.libraryIds.length > 0) {
			qb.andWhere("item.libraryId IN (:...libraryIds)", { libraryIds: config.libraryIds });
		}

		const rows = await qb.orderBy("item.updatedAt", "DESC").take(1000).getMany();
		const allowedGenres = new Set(stationGenres.map((g) => g.trim().toLowerCase()).filter(Boolean));
		const allowedArtists = new Set(stationArtists.map((a) => a.trim().toLowerCase()).filter(Boolean));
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
				const genres = Array.isArray(meta.genres) ? meta.genres.filter((g): g is string => typeof g === "string") : [];
				const artist = typeof meta.artist === "string" ? meta.artist : typeof meta.albumArtist === "string" ? meta.albumArtist : null;

				if (allowedGenres.size > 0 && !genres.some((g) => allowedGenres.has(g.trim().toLowerCase()))) continue;
				if (allowedArtists.size > 0 && (!artist || !allowedArtists.has(artist.trim().toLowerCase()))) continue;

				const album = typeof meta.album === "string" ? meta.album : null;
				const lufs = typeof tech.lufs === "number" ? tech.lufs : null;
				const durationSeconds = typeof tech.duration === "number" ? tech.duration : typeof meta.duration === "number" ? meta.duration : null;

				tracks.push({
					dto: { id: row.id, title: row.title, artist, album, year: row.year ?? null, genres, lufs, duration_seconds: durationSeconds },
					libraryId: row.libraryId,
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
