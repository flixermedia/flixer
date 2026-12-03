import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { $log } from "@tsed/logger";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { DataSource } from "typeorm";
import { dataPath } from "../../config/dataPath.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { RadioPhraseCache, type RadioPhraseType } from "../../entities/radioPhraseCache.entity.js";
import { RadioAiClient } from "./radioAiClient.js";
import type { RadioConfig } from "./radioSettingsService.js";

const execFileAsync = promisify(execFile);
const ELEVENLABS_BASE = "https://api.elevenlabs.io/v1";
const GENERIC_POOL_REUSE_THRESHOLD = 2;

export interface CachedPhraseClip {
	id: string;
	phraseType: RadioPhraseType;
	text: string;
	absolutePath: string;
	durationMs: number;
	cacheHit: boolean;
}

export interface ElevenLabsVoiceSummary {
	voiceId: string;
	name: string;
	category: string;
	previewUrl: string | null;
	labels: Record<string, string>;
}

export function normalizePhraseText(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

export function phraseCacheKey(voiceId: string, modelId: string, text: string): string {
	const normalized = normalizePhraseText(text);
	return createHash("sha256").update(`${voiceId}:${modelId}:${normalized}`).digest("hex");
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

async function probeDurationMs(filePath: string, fallbackBytes: number): Promise<number> {
	try {
		const { stdout } = await execFileAsync(
			"ffprobe",
			["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
			{ timeout: 5000 },
		);
		const seconds = Number.parseFloat(stdout.trim());
		if (Number.isFinite(seconds) && seconds > 0) {
			return Math.round(seconds * 1000);
		}
	} catch {
		// Fallback estimate for 128kbps MP3 (~16 KB/s)
	}
	return Math.max(500, Math.round((fallbackBytes / 16_000) * 1000));
}

/** Synthesizes ElevenLabs DJ speech and caches individual reusable phrase clips on disk + PostgreSQL. */
@Injectable()
export class RadioElevenLabsService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly aiClient?: RadioAiClient,
	) {}

	private cacheDir(): string {
		return dataPath("radio", "tts-cache");
	}

	async getOrSynthesizePhrase(params: {
		phraseType: RadioPhraseType;
		text: string;
		trackId?: string | null;
		config: RadioConfig;
	}): Promise<CachedPhraseClip | null> {
		const normalized = normalizePhraseText(params.text);
		if (!normalized) return null;

		const isFlixerAi = params.config.ttsProvider === "flixer_ai";
		const voiceId = isFlixerAi ? params.config.aiVoiceId || "en_US-lessac-medium" : params.config.elevenLabsVoiceId;
		const modelId = isFlixerAi ? "piper-onnx" : params.config.elevenLabsModelId;
		const hasProviderCreds = isFlixerAi ? Boolean(this.aiClient) : Boolean(params.config.elevenLabsApiKey);
		const { cacheReuseGenericPhrases } = params.config;
		if (!voiceId) return null;

		const repo = this.dataSource.getRepository(RadioPhraseCache);
		const key = phraseCacheKey(voiceId, modelId, normalized);

		// 1. Exact phrase cache hit
		const exact = await repo.findOneBy({ cacheKey: key });
		if (exact) {
			const abs = join(this.cacheDir(), exact.filePath);
			if (await fileExists(abs)) {
				await repo.update({ id: exact.id }, { useCount: exact.useCount + 1, lastUsedAt: new Date() });
				return {
					id: exact.id,
					phraseType: exact.phraseType,
					text: exact.text,
					absolutePath: abs,
					durationMs: exact.durationMs,
					cacheHit: true,
				};
			}
		}

		// 2. Per-track intro/outro reuse (ElevenLabs token-saving; skipped for local flixer_ai so fresh scripts are spoken)
		if (!isFlixerAi && params.trackId && (params.phraseType === "track_intro" || params.phraseType === "track_outro")) {
			const trackCached = await repo.findOne({
				where: { trackId: params.trackId, phraseType: params.phraseType, voiceId },
				order: { lastUsedAt: "ASC" },
			});
			if (trackCached) {
				const abs = join(this.cacheDir(), trackCached.filePath);
				if (await fileExists(abs)) {
					await repo.update({ id: trackCached.id }, { useCount: trackCached.useCount + 1, lastUsedAt: new Date() });
					$log.debug("Flixer Radio TTS cache hit (track %s %s): %s", params.trackId, params.phraseType, trackCached.text);
					return {
						id: trackCached.id,
						phraseType: trackCached.phraseType,
						text: trackCached.text,
						absolutePath: abs,
						durationMs: trackCached.durationMs,
						cacheHit: true,
					};
				}
			}
		}

		// 3. Generic phrase pool reuse (ElevenLabs token-saving; skipped for local flixer_ai)
		const isGeneric = params.phraseType === "station_opener" || params.phraseType === "station_closer" || params.phraseType === "bridge";
		if (!isFlixerAi && isGeneric && cacheReuseGenericPhrases) {
			const pool = await repo.find({
				where: { phraseType: params.phraseType, voiceId },
				order: { lastUsedAt: "ASC" },
				take: GENERIC_POOL_REUSE_THRESHOLD,
			});
			if (pool.length >= GENERIC_POOL_REUSE_THRESHOLD || !hasProviderCreds) {
				for (const candidate of pool) {
					const abs = join(this.cacheDir(), candidate.filePath);
					if (await fileExists(abs)) {
						await repo.update({ id: candidate.id }, { useCount: candidate.useCount + 1, lastUsedAt: new Date() });
						$log.debug("Flixer Radio TTS cache hit (generic %s): %s", params.phraseType, candidate.text);
						return {
							id: candidate.id,
							phraseType: candidate.phraseType,
							text: candidate.text,
							absolutePath: abs,
							durationMs: candidate.durationMs,
							cacheHit: true,
						};
					}
				}
			}
		}

		if (!hasProviderCreds) {
			return null;
		}

		// 4. Cache miss -> synthesize via configured TTS provider (flixer-ai Piper or ElevenLabs)
		let audioBuffer: Buffer;
		if (isFlixerAi && this.aiClient) {
			const wavBuffer = await this.aiClient.synthesizeTts(normalized, voiceId, true);
			audioBuffer = await this.wavToMp3(wavBuffer);
		} else {
			audioBuffer = await this.callElevenLabsTts({
				apiKey: params.config.elevenLabsApiKey,
				voiceId,
				modelId,
				text: normalized,
				stability: params.config.elevenLabsStability,
				similarityBoost: params.config.elevenLabsSimilarityBoost,
			});
		}

		const dir = this.cacheDir();
		await mkdir(dir, { recursive: true });
		const fileName = `${key}.mp3`;
		const absPath = join(dir, fileName);
		await writeFile(absPath, audioBuffer);
		const durationMs = await probeDurationMs(absPath, audioBuffer.byteLength);

		const saved = await repo.save(
			repo.create({
				cacheKey: key,
				phraseType: params.phraseType,
				text: normalized,
				voiceId,
				modelId,
				trackId: params.trackId ?? null,
				filePath: fileName,
				durationMs,
				characterCount: normalized.length,
				useCount: 1,
				lastUsedAt: new Date(),
			}),
		);

		if (params.config.cacheAutoPruneEnabled) {
			void this.enforceCachePolicy(params.config).catch(() => undefined);
		}

		return {
			id: saved.id,
			phraseType: saved.phraseType,
			text: saved.text,
			absolutePath: absPath,
			durationMs,
			cacheHit: false,
		};
	}

	wavToMp3(wavBuffer: Buffer): Promise<Buffer> {
		return new Promise((resolvePromise, rejectPromise) => {
			const proc = spawn("ffmpeg", ["-f", "wav", "-i", "pipe:0", "-f", "mp3", "-ar", "44100", "-ac", "2", "-b:a", "192k", "pipe:1"]);
			const chunks: Buffer[] = [];
			proc.stdout.on("data", (c: Buffer) => chunks.push(c));
			proc.on("error", rejectPromise);
			proc.on("exit", (code) => (code === 0 ? resolvePromise(Buffer.concat(chunks)) : rejectPromise(new Error(`ffmpeg wav->mp3 exited ${code}`))));
			proc.stdin.end(wavBuffer);
		});
	}

	async callElevenLabsTts(params: {
		apiKey: string;
		voiceId: string;
		modelId: string;
		text: string;
		stability: number;
		similarityBoost: number;
	}): Promise<Buffer> {
		const url = `${ELEVENLABS_BASE}/text-to-speech/${encodeURIComponent(params.voiceId)}`;
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"xi-api-key": params.apiKey,
				"content-type": "application/json",
				accept: "audio/mpeg",
			},
			body: JSON.stringify({
				text: params.text,
				model_id: params.modelId,
				voice_settings: {
					stability: params.stability,
					similarity_boost: params.similarityBoost,
				},
			}),
			signal: AbortSignal.timeout(25_000),
		});

		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			$log.warn("ElevenLabs TTS failed (%d): %s", response.status, detail.slice(0, 300));
			let parsedMessage = "";
			try {
				const json = JSON.parse(detail) as { detail?: { message?: string } | string };
				parsedMessage = typeof json.detail === "string" ? json.detail : json.detail?.message ?? "";
			} catch {
				// ignore non-JSON error body
			}
			throw new BadRequest(parsedMessage || `ElevenLabs TTS returned ${response.status}`);
		}
		return Buffer.from(await response.arrayBuffer());
	}

	async listVoices(apiKey: string): Promise<ElevenLabsVoiceSummary[]> {
		if (!apiKey) {
			throw new BadRequest("Configure an ElevenLabs API key first.");
		}
		const response = await fetch(`${ELEVENLABS_BASE}/voices`, {
			headers: { "xi-api-key": apiKey },
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			$log.warn("ElevenLabs voices API failed (%d): %s", response.status, detail.slice(0, 300));
			let parsedMessage = "";
			try {
				const json = JSON.parse(detail) as { detail?: { message?: string } | string };
				parsedMessage = typeof json.detail === "string" ? json.detail : json.detail?.message ?? "";
			} catch {
				// ignore non-JSON error body
			}
			throw new BadRequest(parsedMessage || `ElevenLabs voices API returned ${response.status}`);
		}
		const data = (await response.json()) as { voices?: Array<Record<string, unknown>> };
		return (data.voices ?? []).map((voice) => ({
			voiceId: String(voice.voice_id ?? ""),
			name: String(voice.name ?? "Unnamed Voice"),
			category: String(voice.category ?? "premade"),
			previewUrl: typeof voice.preview_url === "string" ? voice.preview_url : null,
			labels: typeof voice.labels === "object" && voice.labels !== null ? (voice.labels as Record<string, string>) : {},
		}));
	}

	async listCache(options: {
		phraseType?: string;
		search?: string;
		voiceId?: string;
		reusedOnly?: boolean;
		sortBy?: string;
		sortDir?: string;
		limit?: number;
		offset?: number;
	}) {
		const repo = this.dataSource.getRepository(RadioPhraseCache);
		const qb = repo.createQueryBuilder("c");

		if (options.phraseType && options.phraseType !== "all") {
			qb.andWhere("c.phraseType = :phraseType", { phraseType: options.phraseType });
		}
		if (options.voiceId && options.voiceId !== "all") {
			qb.andWhere("c.voiceId = :voiceId", { voiceId: options.voiceId });
		}
		if (options.reusedOnly) {
			qb.andWhere("c.useCount > 1");
		}
		if (options.search?.trim()) {
			qb.andWhere("LOWER(c.text) LIKE :search", { search: `%${options.search.trim().toLowerCase()}%` });
		}

		const dir = options.sortDir?.toUpperCase() === "ASC" ? "ASC" : "DESC";
		switch (options.sortBy) {
			case "useCount":
				qb.orderBy("c.useCount", dir).addOrderBy("c.lastUsedAt", "DESC");
				break;
			case "durationMs":
				qb.orderBy("c.durationMs", dir).addOrderBy("c.lastUsedAt", "DESC");
				break;
			case "createdAt":
				qb.orderBy("c.createdAt", dir);
				break;
			case "savedChars":
				qb.orderBy("(c.characterCount * GREATEST(c.useCount - 1, 0))", dir).addOrderBy("c.useCount", "DESC");
				break;
			default:
				qb.orderBy("c.lastUsedAt", dir);
				break;
		}

		const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
		const offset = Math.max(0, options.offset ?? 0);
		const [items, total, voiceRows] = await Promise.all([
			qb.take(limit).skip(offset).getManyAndCount().then(([rows]) => rows),
			qb.getCount(),
			repo.createQueryBuilder("c").select("DISTINCT c.voiceId", "voiceId").getRawMany<{ voiceId: string }>(),
		]);
		return {
			items,
			total,
			voices: voiceRows.map((v) => v.voiceId).filter(Boolean),
		};
	}

	async getCacheStats() {
		const rows = await this.dataSource
			.getRepository(RadioPhraseCache)
			.createQueryBuilder("c")
			.select("COUNT(*)", "totalPhrases")
			.addSelect("COUNT(*) FILTER (WHERE c.useCount > 1)", "reusedPhrases")
			.addSelect("COALESCE(SUM(c.useCount), 0)", "totalUses")
			.addSelect("COALESCE(SUM(c.characterCount), 0)", "synthesizedChars")
			.addSelect("COALESCE(SUM(c.characterCount * GREATEST(c.useCount - 1, 0)), 0)", "savedChars")
			.getRawOne<Record<string, string>>();

		const totalPhrases = Number(rows?.totalPhrases ?? 0);
		const totalUses = Number(rows?.totalUses ?? 0);
		const reuseHits = Math.max(0, totalUses - totalPhrases);
		const reuseRatePercent = totalUses > 0 ? Math.round((reuseHits / totalUses) * 100) : 0;
		const totalSizeBytes = await this.getCacheDiskBytes();

		return {
			totalPhrases,
			reusedPhrases: Number(rows?.reusedPhrases ?? 0),
			totalUses,
			reuseHits,
			reuseRatePercent,
			synthesizedChars: Number(rows?.synthesizedChars ?? 0),
			savedChars: Number(rows?.savedChars ?? 0),
			totalSizeBytes,
		};
	}

	async getCacheDiskBytes(): Promise<number> {
		const dir = this.cacheDir();
		try {
			const files = await readdir(dir);
			let total = 0;
			for (const file of files) {
				const st = await stat(join(dir, file)).catch(() => null);
				if (st?.isFile()) total += st.size;
			}
			return total;
		} catch {
			return 0;
		}
	}

	async enforceCachePolicy(config: RadioConfig): Promise<number> {
		const repo = this.dataSource.getRepository(RadioPhraseCache);
		const dir = this.cacheDir();
		let removed = 0;

		if (config.cacheAutoDeleteDays > 0) {
			const cutoff = new Date(Date.now() - config.cacheAutoDeleteDays * 86_400_000);
			const expired = await repo
				.createQueryBuilder("c")
				.where("c.lastUsedAt < :cutoff", { cutoff })
				.getMany();
			for (const entry of expired) {
				await repo.delete({ id: entry.id });
				await unlink(join(dir, entry.filePath)).catch(() => undefined);
				removed += 1;
			}
		}

		if (config.cacheMaxSizeMb > 0) {
			const maxBytes = config.cacheMaxSizeMb * 1024 * 1024;
			const all = await repo.find({ order: { lastUsedAt: "ASC" } });
			const sizes = await Promise.all(
				all.map(async (entry) => {
					const st = await stat(join(dir, entry.filePath)).catch(() => null);
					return { entry, bytes: st?.isFile() ? st.size : 0 };
				}),
			);
			let totalBytes = sizes.reduce((sum, item) => sum + item.bytes, 0);
			for (const item of sizes) {
				if (totalBytes <= maxBytes) break;
				await repo.delete({ id: item.entry.id });
				await unlink(join(dir, item.entry.filePath)).catch(() => undefined);
				totalBytes -= item.bytes;
				removed += 1;
			}
		}

		return removed;
	}

	async getCacheEntryFile(id: string): Promise<{ path: string; text: string }> {
		const entry = await this.dataSource.getRepository(RadioPhraseCache).findOneBy({ id });
		if (!entry) throw new NotFound("Cached phrase not found.");
		const abs = join(this.cacheDir(), entry.filePath);
		if (!(await fileExists(abs))) throw new NotFound("Cached audio file is missing on disk.");
		return { path: abs, text: entry.text };
	}

	async deleteCacheEntry(id: string): Promise<void> {
		const repo = this.dataSource.getRepository(RadioPhraseCache);
		const entry = await repo.findOneBy({ id });
		if (!entry) throw new NotFound("Cached phrase not found.");
		await repo.delete({ id });
		await unlink(join(this.cacheDir(), entry.filePath)).catch(() => undefined);
	}

	async clearCache(): Promise<void> {
		await this.dataSource.getRepository(RadioPhraseCache).clear();
		await rm(this.cacheDir(), { recursive: true, force: true }).catch(() => undefined);
	}
}
