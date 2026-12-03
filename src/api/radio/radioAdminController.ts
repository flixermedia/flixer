import { Controller, Inject } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { BodyParams, Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Post, Put, Security } from "@tsed/schema";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { RadioStation } from "../../entities/radioStation.entity.js";
import { AuthService } from "../auth/authService.js";
import { RadioAiClient } from "./radioAiClient.js";
import { RadioBroadcastService } from "./radioBroadcastService.js";
import { RadioElevenLabsService } from "./radioElevenLabsService.js";
import { RadioPosterService } from "./radioPosterService.js";
import { RadioSettingsService } from "./radioSettingsService.js";

interface StationUpsertBody {
	name?: string;
	description?: string;
	enabled?: boolean;
	pauseWhenIdle?: boolean;
	idleGraceSeconds?: number;
	genres?: string[];
	artists?: string[];
	libraryIds?: string[];
	folderPrefixes?: string[];
	djEnabled?: boolean;
	djFrequencyTracks?: number;
	djPersona?: string;
	djCustomPrompt?: string;
	avoidRepeatArtist?: boolean;
	genreRotationMinutes?: number;
	crossfadeSeconds?: number;
	audioBitrateKbps?: number;
}

function cleanStringArray(val: unknown): string[] {
	return Array.isArray(val) ? val.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()) : [];
}

@Controller("/admin/radio")
@Security("BearerAuth")
export class RadioAdminController {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly auth: AuthService,
		private readonly settings: RadioSettingsService,
		private readonly broadcast: RadioBroadcastService,
		private readonly elevenLabs: RadioElevenLabsService,
		private readonly aiClient: RadioAiClient,
		private readonly posters: RadioPosterService,
	) {}

	@Get("/stations")
	async listStations(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const stations = await this.dataSource.getRepository(RadioStation).find({ order: { createdAt: "ASC" } });
		return {
			stations: stations.map((s) => ({
				...s,
				posterUrl: `/api/radio/stations/${encodeURIComponent(s.id)}/poster?v=${s.updatedAt.getTime()}`,
				nowPlaying: this.broadcast.getNowPlaying(s.id, s.name, s.description),
			})),
		};
	}

	@Post("/stations")
	async createStation(@BodyParams() body: StationUpsertBody, @HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const name = body?.name?.trim();
		if (!name) throw new BadRequest("Station name is required.");

		const repo = this.dataSource.getRepository(RadioStation);
		const created = await repo.save(
			repo.create({
				name: name.slice(0, 120),
				description: (body.description?.trim() || "Your AI-Curated Music Station").slice(0, 280),
				enabled: body.enabled === true,
				pauseWhenIdle: body.pauseWhenIdle !== false,
				idleGraceSeconds: Math.min(300, Math.max(2, Math.round(body.idleGraceSeconds ?? 10))),
				genres: cleanStringArray(body.genres),
				artists: cleanStringArray(body.artists),
				libraryIds: cleanStringArray(body.libraryIds),
				folderPrefixes: cleanStringArray(body.folderPrefixes),
				djEnabled: body.djEnabled !== false,
				djFrequencyTracks: Math.min(20, Math.max(1, Math.round(body.djFrequencyTracks ?? 2))),
				djPersona: (body.djPersona?.trim() || "energetic").slice(0, 32),
				djCustomPrompt: body.djCustomPrompt?.trim() || "",
				avoidRepeatArtist: body.avoidRepeatArtist !== false,
				genreRotationMinutes: Math.min(120, Math.max(0, Math.round(body.genreRotationMinutes ?? 5))),
				crossfadeSeconds: Math.min(12, Math.max(0, Math.round(body.crossfadeSeconds ?? 4))),
				audioBitrateKbps: Math.min(320, Math.max(96, Math.round(body.audioBitrateKbps ?? 192))),
			}),
		);
		await this.broadcast.syncPermanentStations();
		return {
			...created,
			posterUrl: `/api/radio/stations/${encodeURIComponent(created.id)}/poster?v=${created.updatedAt.getTime()}`,
			nowPlaying: this.broadcast.getNowPlaying(created.id, created.name, created.description),
		};
	}

	@Put("/stations/:id")
	async updateStation(
		@PathParams("id") id: string,
		@BodyParams() body: StationUpsertBody,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const repo = this.dataSource.getRepository(RadioStation);
		const existing = await repo.findOneBy({ id: id.toLowerCase() });
		if (!existing) throw new NotFound("Station not found.");

		if (typeof body.name === "string" && body.name.trim()) existing.name = body.name.trim().slice(0, 120);
		if (typeof body.description === "string") existing.description = (body.description.trim() || "Your AI-Curated Music Station").slice(0, 280);
		if (typeof body.enabled === "boolean") existing.enabled = body.enabled;
		if (typeof body.pauseWhenIdle === "boolean") existing.pauseWhenIdle = body.pauseWhenIdle;
		if (typeof body.idleGraceSeconds === "number") existing.idleGraceSeconds = Math.min(300, Math.max(2, Math.round(body.idleGraceSeconds)));
		if (body.genres !== undefined) existing.genres = cleanStringArray(body.genres);
		if (body.artists !== undefined) existing.artists = cleanStringArray(body.artists);
		if (body.libraryIds !== undefined) existing.libraryIds = cleanStringArray(body.libraryIds);
		if (body.folderPrefixes !== undefined) existing.folderPrefixes = cleanStringArray(body.folderPrefixes);
		if (typeof body.djEnabled === "boolean") existing.djEnabled = body.djEnabled;
		if (typeof body.djFrequencyTracks === "number") existing.djFrequencyTracks = Math.min(20, Math.max(1, Math.round(body.djFrequencyTracks)));
		if (typeof body.djPersona === "string") existing.djPersona = (body.djPersona.trim() || "energetic").slice(0, 32);
		if (typeof body.djCustomPrompt === "string") existing.djCustomPrompt = body.djCustomPrompt.trim();
		if (typeof body.avoidRepeatArtist === "boolean") existing.avoidRepeatArtist = body.avoidRepeatArtist;
		if (typeof body.genreRotationMinutes === "number") existing.genreRotationMinutes = Math.min(120, Math.max(0, Math.round(body.genreRotationMinutes)));
		if (typeof body.crossfadeSeconds === "number") existing.crossfadeSeconds = Math.min(12, Math.max(0, Math.round(body.crossfadeSeconds)));
		if (typeof body.audioBitrateKbps === "number") existing.audioBitrateKbps = Math.min(320, Math.max(96, Math.round(body.audioBitrateKbps)));

		const saved = await repo.save(existing);
		await this.broadcast.syncPermanentStations();
		return {
			...saved,
			posterUrl: `/api/radio/stations/${encodeURIComponent(saved.id)}/poster?v=${saved.updatedAt.getTime()}`,
			nowPlaying: this.broadcast.getNowPlaying(saved.id, saved.name, saved.description),
		};
	}

	@Delete("/stations/:id")
	async deleteStation(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const repo = this.dataSource.getRepository(RadioStation);
		const existing = await repo.findOneBy({ id: id.toLowerCase() });
		if (!existing) throw new NotFound("Station not found.");
		this.broadcast.stopNow(existing.id);
		await this.posters.deleteCustomPoster(existing.posterPath);
		await repo.delete({ id: existing.id });
		return { ok: true };
	}

	@Post("/stations/:id/poster")
	async uploadPoster(
		@PathParams("id") id: string,
		@BodyParams() body: { dataUrl?: string; reset?: boolean },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const repo = this.dataSource.getRepository(RadioStation);
		const station = await repo.findOneBy({ id: id.toLowerCase() });
		if (!station) throw new NotFound("Station not found.");

		if (body?.reset) {
			await this.posters.deleteCustomPoster(station.posterPath);
			station.posterPath = null;
			const saved = await repo.save(station);
			return { posterUrl: `/api/radio/stations/${encodeURIComponent(saved.id)}/poster?v=${saved.updatedAt.getTime()}` };
		}

		const match = /^data:image\/(png|jpe?g|webp|svg\+xml);base64,(.+)$/i.exec(body?.dataUrl ?? "");
		if (!match) throw new BadRequest("Provide a valid base64 image dataUrl (png, jpg, webp, svg).");
		const ext = match[1].toLowerCase().includes("svg") ? "svg" : match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
		const buf = Buffer.from(match[2], "base64");
		if (buf.byteLength > 5 * 1024 * 1024) throw new BadRequest("Poster image must be under 5 MB.");

		await this.posters.deleteCustomPoster(station.posterPath);
		station.posterPath = await this.posters.saveCustomPoster(station.id, buf, ext);
		const saved = await repo.save(station);
		return { posterUrl: `/api/radio/stations/${encodeURIComponent(saved.id)}/poster?v=${saved.updatedAt.getTime()}` };
	}

	@Post("/stations/:id/control")
	async controlStation(
		@PathParams("id") id: string,
		@BodyParams() body: { action?: string },
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const stationId = id.toLowerCase();
		switch (body?.action) {
			case "start":
				await this.broadcast.startNow(stationId);
				return { ok: true, action: "start" };
			case "skip":
				this.broadcast.skipCurrentTrack(stationId);
				return { ok: true, action: "skip" };
			case "dj_break":
				this.broadcast.triggerDjBreak(stationId);
				return { ok: true, action: "dj_break" };
			case "skip_to_dj_cue":
				this.broadcast.skipToBeforeDj(stationId, 20);
				return { ok: true, action: "skip_to_dj_cue" };
			case "stop":
				this.broadcast.stopNow(stationId);
				return { ok: true, action: "stop" };
			default:
				throw new BadRequest("Invalid radio control action.");
		}
	}

	@Get("/status")
	async status(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const [stations, cacheStats] = await Promise.all([
			this.dataSource.getRepository(RadioStation).find({ order: { createdAt: "ASC" } }),
			this.elevenLabs.getCacheStats(),
		]);
		const first = stations[0];
		return {
			enabled: stations.some((s) => s.enabled),
			nowPlaying: first ? this.broadcast.getNowPlaying(first.id, first.name, first.description) : this.broadcast.getNowPlaying("default"),
			cacheStats,
		};
	}

	@Post("/control")
	async control(@BodyParams() body: { action?: string; stationId?: string }, @HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		let targetId = body?.stationId;
		if (!targetId) {
			const first = await this.dataSource.getRepository(RadioStation).findOne({ where: {}, order: { createdAt: "ASC" } });
			targetId = first?.id;
		}
		if (!targetId) throw new NotFound("No radio station found.");
		return this.controlStation(targetId, body, authorization);
	}

	@Get("/ai-tts/voices")
	async listAiTtsVoices(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const voices = await this.aiClient.listTtsVoices();
		return { voices };
	}

	@Post("/ai-tts/test")
	async testAiTtsVoice(
		@BodyParams() body: { text?: string; voiceId?: string; voiceSpeed?: number },
		@Context() ctx: PlatformContext,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		const config = await this.settings.getConfig();
		const voiceId = body?.voiceId?.trim() || config.aiVoiceId;
		const speed = typeof body?.voiceSpeed === "number" && Number.isFinite(body.voiceSpeed) ? Math.min(1.5, Math.max(0.7, body.voiceSpeed)) : config.djVoiceSpeed;
		const text = body?.text?.trim() || `You're listening to ${config.stationName}!`;
		const wav = await this.aiClient.synthesizeTts(text, voiceId, true);
		let audio = await this.elevenLabs.wavToMp3(wav);
		if (Math.abs(speed - 1.0) > 0.01) {
			audio = await new Promise<Buffer>((resolvePromise, rejectPromise) => {
				const proc = spawn("ffmpeg", ["-i", "pipe:0", "-filter:a", `atempo=${speed.toFixed(2)}`, "-f", "mp3", "-ar", "44100", "-ac", "2", "-b:a", "192k", "pipe:1"]);
				const chunks: Buffer[] = [];
				proc.stdout.on("data", (c: Buffer) => chunks.push(c));
				proc.on("error", rejectPromise);
				proc.on("exit", (code) => (code === 0 ? resolvePromise(Buffer.concat(chunks)) : rejectPromise(new Error(`ffmpeg exited ${code}`))));
				proc.stdin.end(audio);
			});
		}
		ctx.response.setHeader("Content-Type", "audio/mpeg");
		ctx.response.setHeader("Cache-Control", "no-store");
		return audio;
	}

	@Get("/elevenlabs/voices")
	async listVoices(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const config = await this.settings.getConfig();
		const voices = await this.elevenLabs.listVoices(config.elevenLabsApiKey);
		return { voices };
	}

	@Post("/elevenlabs/test")
	async testVoice(
		@BodyParams() body: { text?: string; voiceId?: string; modelId?: string; voiceSpeed?: number },
		@Context() ctx: PlatformContext,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		const config = await this.settings.getConfig();
		const apiKey = config.elevenLabsApiKey;
		const voiceId = body?.voiceId?.trim() || config.elevenLabsVoiceId;
		const modelId = body?.modelId?.trim() || config.elevenLabsModelId;
		const speed = typeof body?.voiceSpeed === "number" && Number.isFinite(body.voiceSpeed) ? Math.min(1.5, Math.max(0.7, body.voiceSpeed)) : config.djVoiceSpeed;
		const text = body?.text?.trim() || `You're listening to ${config.stationName}!`;
		if (!apiKey || !voiceId) {
			throw new BadRequest("Configure ElevenLabs API key and voice ID first.");
		}
		let audio = await this.elevenLabs.callElevenLabsTts({
			apiKey,
			voiceId,
			modelId,
			text,
			stability: config.elevenLabsStability,
			similarityBoost: config.elevenLabsSimilarityBoost,
		});
		if (Math.abs(speed - 1.0) > 0.01) {
			audio = await new Promise<Buffer>((resolvePromise, rejectPromise) => {
				const proc = spawn("ffmpeg", ["-i", "pipe:0", "-filter:a", `atempo=${speed.toFixed(2)}`, "-f", "mp3", "-ar", "44100", "-ac", "2", "-b:a", "192k", "pipe:1"]);
				const chunks: Buffer[] = [];
				proc.stdout.on("data", (c: Buffer) => chunks.push(c));
				proc.on("error", rejectPromise);
				proc.on("exit", (code) => (code === 0 ? resolvePromise(Buffer.concat(chunks)) : rejectPromise(new Error(`ffmpeg exited ${code}`))));
				proc.stdin.end(audio);
			});
		}
		ctx.response.setHeader("Content-Type", "audio/mpeg");
		ctx.response.setHeader("Cache-Control", "no-store");
		return audio;
	}

	@Get("/cache")
	async listCache(
		@QueryParams("phraseType") phraseType?: string,
		@QueryParams("search") search?: string,
		@QueryParams("voiceId") voiceId?: string,
		@QueryParams("reusedOnly") reusedOnly?: string,
		@QueryParams("sortBy") sortBy?: string,
		@QueryParams("sortDir") sortDir?: string,
		@QueryParams("limit") limit?: number,
		@QueryParams("offset") offset?: number,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		return this.elevenLabs.listCache({
			phraseType,
			search,
			voiceId,
			reusedOnly: reusedOnly === "true",
			sortBy,
			sortDir,
			limit,
			offset,
		});
	}

	@Get("/cache/:id/audio")
	async streamCachedAudio(
		@PathParams("id") id: string,
		@Context() ctx: PlatformContext,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		const file = await this.elevenLabs.getCacheEntryFile(id);
		ctx.response.setHeader("Content-Type", "audio/mpeg");
		return createReadStream(file.path);
	}

	@Delete("/cache/:id")
	async deleteCacheEntry(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		await this.elevenLabs.deleteCacheEntry(id);
		return { ok: true };
	}

	@Delete("/cache")
	async clearCache(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		await this.elevenLabs.clearCache();
		return { ok: true };
	}

	@Post("/cache/prune")
	async pruneCache(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const config = await this.settings.getConfig();
		const removedCount = await this.elevenLabs.enforceCachePolicy(config);
		const cacheStats = await this.elevenLabs.getCacheStats();
		return { removedCount, cacheStats };
	}
}
