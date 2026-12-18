import { Controller, Inject } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { BodyParams, Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Delete, Get, Post, Put, Security } from "@tsed/schema";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { MediaLibrary } from "../../entities/mediaLibrary.entity.js";
import { Playlist } from "../../entities/playlist.entity.js";
import { PlaylistItem } from "../../entities/playlistItem.entity.js";
import { RadioStation } from "../../entities/radioStation.entity.js";
import { AuthService } from "../auth/authService.js";
import { RadioAiClient } from "./radioAiClient.js";
import { RadioBroadcastService } from "./radioBroadcastService.js";
import { signRadioStreamToken } from "./radioController.js";
import { RadioElevenLabsService } from "./radioElevenLabsService.js";
import { RadioPosterService } from "./radioPosterService.js";
import { RadioSettingsService } from "./radioSettingsService.js";

interface StationUpsertBody {
	name?: string;
	description?: string;
	enabled?: boolean;
	mode?: "auto" | "manual";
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
				posterUrl: `/api/v1/radio/stations/${encodeURIComponent(s.id)}/poster?v=${s.updatedAt.getTime()}`,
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
				mode: body.mode === "manual" ? "manual" : "auto",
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
			posterUrl: `/api/v1/radio/stations/${encodeURIComponent(created.id)}/poster?v=${created.updatedAt.getTime()}`,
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
		if (body.mode === "manual" || body.mode === "auto") existing.mode = body.mode;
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
			posterUrl: `/api/v1/radio/stations/${encodeURIComponent(saved.id)}/poster?v=${saved.updatedAt.getTime()}`,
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
			return { posterUrl: `/api/v1/radio/stations/${encodeURIComponent(saved.id)}/poster?v=${saved.updatedAt.getTime()}` };
		}

		const match = /^data:image\/(png|jpe?g|webp|svg\+xml);base64,(.+)$/i.exec(body?.dataUrl ?? "");
		if (!match) throw new BadRequest("Provide a valid base64 image dataUrl (png, jpg, webp, svg).");
		const ext = match[1].toLowerCase().includes("svg") ? "svg" : match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
		const buf = Buffer.from(match[2], "base64");
		if (buf.byteLength > 5 * 1024 * 1024) throw new BadRequest("Poster image must be under 5 MB.");

		await this.posters.deleteCustomPoster(station.posterPath);
		station.posterPath = await this.posters.saveCustomPoster(station.id, buf, ext);
		const saved = await repo.save(station);
		return { posterUrl: `/api/v1/radio/stations/${encodeURIComponent(saved.id)}/poster?v=${saved.updatedAt.getTime()}` };
	}

	@Get("/stations/:id/connect-info")
	async getConnectInfo(@PathParams("id") id: string, @Context() ctx: PlatformContext, @HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: id.toLowerCase() });
		if (!station) throw new NotFound("Station not found.");

		const [streamKey, rtmpPublicUrl] = await Promise.all([
			this.settings.getOrCreateManualStreamKey(),
			this.settings.getRtmpPublicUrl(),
		]);
		const hostHeader = (ctx.request.get("host") || "localhost").split(":")[0];
		const baseRtmp = rtmpPublicUrl || `rtmp://${hostHeader}:8091`;
		const rtmpUrl = `${baseRtmp}/live`;
		const streamPath = `${station.id}?key=${streamKey}`;
		return {
			stationId: station.id,
			stationName: station.name,
			rtmpUrl,
			streamKey,
			streamPath,
			fullRtmpUrl: `${rtmpUrl}/${streamPath}`,
		};
	}

	@Post("/stream-key/regenerate")
	async regenerateStreamKey(@HeaderParams("authorization") authorization?: string) {
		await this.auth.requireAdmin(authorization);
		const streamKey = await this.settings.regenerateManualStreamKey();
		return { streamKey };
	}

	@Post("/stations/:id/dj-session")
	async createDjSession(@PathParams("id") id: string, @HeaderParams("authorization") authorization?: string) {
		const auth = await this.auth.requireAdminSession(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		return this.broadcast.getDjIngestSession(id.toLowerCase(), auth.user.id);
	}

	@Get("/dj/crates")
	async listDjCrates(
		@QueryParams("stationId") stationId?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		const crates: Array<{ id: string; name: string; trackCount?: number }> = [];

		if (stationId && AuthService.isUuid(stationId)) {
			const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId.toLowerCase() });
			if (station && (station.libraryIds.length > 0 || station.genres.length > 0 || station.artists.length > 0)) {
				crates.push({ id: `station:${station.id}`, name: `${station.name} Filter` });
			}
		}

		const libraries = await this.dataSource.getRepository(MediaLibrary).find({
			where: { type: In(["music", "mixed"]) },
			order: { name: "ASC" },
		});
		if (libraries.length > 0) {
			const countsRaw = (await this.dataSource.query(
				`SELECT library_id, COUNT(*)::int AS cnt FROM media_items WHERE type = 'track' AND is_placeholder = false GROUP BY library_id`,
			)) as Array<{ library_id: string; cnt: number }>;
			const countMap = new Map(countsRaw.map((r) => [r.library_id, Number(r.cnt)]));
			for (const lib of libraries) {
				crates.push({
					id: `lib:${lib.id}`,
					name: lib.name,
					trackCount: countMap.get(lib.id) ?? 0,
				});
			}
		}

		const playlists = await this.dataSource.getRepository(Playlist).find({ order: { updatedAt: "DESC" } });
		if (playlists.length > 0) {
			const plCounts = (await this.dataSource.query(
				`SELECT pi.playlist_id, COUNT(*)::int AS cnt
				 FROM playlist_items pi
				 INNER JOIN media_items mi ON mi.id = pi.item_id AND mi.type = 'track' AND mi.is_placeholder = false
				 GROUP BY pi.playlist_id`,
			)) as Array<{ playlist_id: string; cnt: number }>;
			const plMap = new Map(plCounts.map((r) => [r.playlist_id, Number(r.cnt)]));
			for (const pl of playlists) {
				const cnt = plMap.get(pl.id) ?? 0;
				if (cnt > 0) {
					crates.push({ id: `pl:${pl.id}`, name: pl.name, trackCount: cnt });
				}
			}
		}

		return { crates };
	}

	@Get("/dj/tracks")
	async listDjTracks(
		@QueryParams("crateId") crateId?: string,
		@QueryParams("search") search?: string,
		@QueryParams("limit", Number) limit?: number,
		@QueryParams("offset", Number) offset?: number,
		@HeaderParams("authorization") authorization?: string,
	) {
		const auth = await this.auth.requireAdminSession(authorization);
		const safeLimit = Math.min(500, Math.max(1, Number.isFinite(limit) ? Number(limit) : 250));
		const safeOffset = Math.max(0, Number.isFinite(offset) ? Number(offset) : 0);
		const streamToken = signRadioStreamToken(auth.user.id);

		const qb = this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.select([
				"item.id",
				"item.parentId",
				"item.libraryId",
				"item.title",
				"item.year",
				"item.metadata",
				"item.technical",
				"item.images",
			])
			.where("item.type = :type", { type: "track" })
			.andWhere("item.isPlaceholder = false");

		let allowedGenres: Set<string> | null = null;
		let allowedArtists: Set<string> | null = null;

		if (crateId?.startsWith("lib:")) {
			const libId = crateId.slice(4).toLowerCase();
			if (AuthService.isUuid(libId)) {
				qb.andWhere("item.libraryId = :libId", { libId });
			}
		} else if (crateId?.startsWith("pl:")) {
			const plId = crateId.slice(3).toLowerCase();
			if (AuthService.isUuid(plId)) {
				qb.innerJoin(PlaylistItem, "pi", "pi.itemId = item.id AND pi.playlistId = :plId", { plId }).orderBy("pi.position", "ASC");
			}
		} else if (crateId?.startsWith("station:")) {
			const stId = crateId.slice(8).toLowerCase();
			if (AuthService.isUuid(stId)) {
				const st = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stId });
				if (st) {
					if (st.libraryIds.length > 0) {
						qb.andWhere("item.libraryId IN (:...stLibs)", { stLibs: st.libraryIds });
					}
					if (st.genres.length > 0) {
						allowedGenres = new Set(st.genres.map((g) => g.trim().toLowerCase()).filter(Boolean));
					}
					if (st.artists.length > 0) {
						allowedArtists = new Set(st.artists.map((a) => a.trim().toLowerCase()).filter(Boolean));
					}
				}
			}
		}

		const q = search?.trim();
		if (q) {
			qb.andWhere(
				`(
					item.title ILIKE :q
					OR COALESCE(item.metadata->>'artist', '') ILIKE :q
					OR COALESCE(item.metadata->>'albumArtist', '') ILIKE :q
					OR COALESCE(item.metadata->>'album', '') ILIKE :q
					OR EXISTS (
						SELECT 1 FROM media_items album
						WHERE album.id = item.parent_id AND (
							album.title ILIKE :q
							OR COALESCE(album.metadata->>'artist', '') ILIKE :q
							OR COALESCE(album.metadata->>'albumArtist', '') ILIKE :q
						)
					)
				)`,
				{ q: `%${q}%` },
			);
		}

		if (!crateId?.startsWith("pl:")) {
			qb.orderBy("item.title", "ASC");
		}

		const [rows, totalCount] = await qb.skip(safeOffset).take(safeLimit).getManyAndCount();

		// Batch-resolve parent Album & Grandparent Artist items for complete metadata & album cover fallback
		const parentMap = new Map<string, MediaItem>();
		const parentIds = Array.from(new Set(rows.map((r) => r.parentId).filter((id): id is string => Boolean(id))));
		if (parentIds.length > 0) {
			const parents = await this.dataSource.getRepository(MediaItem).findBy({ id: In(parentIds) });
			for (const p of parents) parentMap.set(p.id, p);
			const grandIds = Array.from(
				new Set(parents.map((p) => p.parentId).filter((id): id is string => Boolean(id) && !parentMap.has(id))),
			);
			if (grandIds.length > 0) {
				const grands = await this.dataSource.getRepository(MediaItem).findBy({ id: In(grandIds) });
				for (const gp of grands) parentMap.set(gp.id, gp);
			}
		}

		const readGenres = (m: Record<string, unknown> | null | undefined): string[] => {
			if (!m) return [];
			const out: string[] = [];
			if (Array.isArray(m.genres)) {
				for (const g of m.genres) if (typeof g === "string" && g.trim()) out.push(g.trim());
			}
			if (typeof m.genre === "string" && m.genre.trim()) out.push(m.genre.trim());
			return out;
		};

		const tracks = [];
		for (const row of rows) {
			const meta = (row.metadata ?? {}) as Record<string, unknown>;
			const tech = (row.technical ?? {}) as Record<string, unknown>;
			const parent = row.parentId ? parentMap.get(row.parentId) : undefined;
			const parentMeta = (parent?.metadata ?? {}) as Record<string, unknown>;
			const grand = parent?.parentId ? parentMap.get(parent.parentId) : undefined;
			const grandMeta = (grand?.metadata ?? {}) as Record<string, unknown>;

			const genres = [
				...readGenres(meta),
				...readGenres(parentMeta),
				...readGenres(grandMeta),
			];
			const artist =
				(typeof meta.artist === "string" && meta.artist.trim()) ||
				(typeof meta.albumArtist === "string" && meta.albumArtist.trim()) ||
				(typeof parentMeta.artist === "string" && parentMeta.artist.trim()) ||
				(typeof parentMeta.albumArtist === "string" && parentMeta.albumArtist.trim()) ||
				grand?.title ||
				"Unknown Artist";
			const album =
				(typeof meta.album === "string" && meta.album.trim()) ||
				(parent?.type === "album" ? parent.title : "") ||
				"";

			if (allowedGenres && allowedGenres.size > 0 && !genres.some((g) => allowedGenres!.has(g.toLowerCase()))) {
				continue;
			}
			if (allowedArtists && allowedArtists.size > 0 && !allowedArtists.has(artist.toLowerCase())) {
				continue;
			}

			const durationSeconds =
				typeof tech.durationMs === "number"
					? Math.round(tech.durationMs / 1000)
					: typeof tech.duration === "number"
						? Math.round(tech.duration)
						: typeof meta.duration === "number"
							? Math.round(meta.duration)
							: 0;

			const bpmRaw = meta.bpm ?? tech.bpm;
			const bpm =
				typeof bpmRaw === "number" && bpmRaw > 0
					? bpmRaw
					: typeof bpmRaw === "string" && Number(bpmRaw) > 0
						? Number(bpmRaw)
						: null;

			const keyRaw = meta.initialKey ?? meta.musicalKey ?? meta.key;
			const musicalKey = typeof keyRaw === "string" && keyRaw.trim() ? keyRaw.trim() : null;

			const hasDownloadedImage = (entry: MediaItem | undefined) =>
				Boolean(
					entry &&
					Array.isArray(entry.images) &&
					(entry.images as Array<Record<string, unknown>>).some((i) => typeof i?.path === "string" && i.path.length > 0),
				);
			const hasAnyImages = hasDownloadedImage(row) || hasDownloadedImage(parent) || hasDownloadedImage(grand);

			tracks.push({
				id: row.id,
				title: row.title,
				artist,
				album,
				genre: genres[0] ?? "",
				durationSeconds,
				bpm,
				musicalKey,
				coverUrl: hasAnyImages
					? `/api/v1/radio/tracks/${encodeURIComponent(row.id)}/cover?token=${encodeURIComponent(streamToken)}`
					: null,
			});
		}

		return {
			tracks,
			total: allowedGenres || allowedArtists ? tracks.length : totalCount,
		};
	}

	@Post("/stations/:id/now-playing")
	async updateManualNowPlaying(
		@PathParams("id") id: string,
		@BodyParams() body: { id?: string; title?: string; artist?: string | null; album?: string | null; year?: number | null; durationSeconds?: number | null; hasCover?: boolean } | null,
		@HeaderParams("authorization") authorization?: string,
	) {
		await this.auth.requireAdmin(authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const title = body?.title?.trim();
		await this.broadcast.updateManualNowPlaying(
			id.toLowerCase(),
			title
				? {
						id: body?.id,
						title,
						artist: body?.artist ?? null,
						album: body?.album ?? null,
						year: body?.year ?? null,
						durationSeconds: body?.durationSeconds ?? null,
						hasCover: Boolean(body?.hasCover),
					}
				: null,
		);
		return { ok: true };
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
