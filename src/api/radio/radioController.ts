import { Controller, Inject } from "@tsed/di";
import { NotFound, ServiceUnavailable, Unauthorized } from "@tsed/exceptions";
import type { PlatformContext } from "@tsed/platform-http";
import { Context, HeaderParams, PathParams, QueryParams } from "@tsed/platform-params";
import { Get, Security } from "@tsed/schema";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { DataSource } from "typeorm";
import { appConfig } from "../../config/store/appConfig.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { MediaSearchLyrics } from "../../entities/mediaSearch.entity.js";
import { RadioStation } from "../../entities/radioStation.entity.js";
import { AuthService } from "../auth/authService.js";
import { AdminMediaService } from "../media/adminMediaService.js";
import { imageCacheResponse } from "../media/imageCacheResponse.js";
import { MediaRootsService, parseRelativePath } from "../mediaLibraries/mediaRootsService.js";
import { RadioBroadcastService } from "./radioBroadcastService.js";
import { RadioPosterService } from "./radioPosterService.js";

const STREAM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export function signRadioStreamToken(userId: string): string {
	const secret = appConfig().get("appSecret") || "flixer-radio-fallback";
	const exp = Date.now() + STREAM_TOKEN_TTL_MS;
	const payload = Buffer.from(JSON.stringify({ u: userId, e: exp })).toString("base64url");
	const sig = createHmac("sha256", secret).update(payload).digest("base64url");
	return `${payload}.${sig}`;
}

function verifyRadioStreamToken(token: string): string | null {
	const parts = token.split(".");
	if (parts.length !== 2) return null;
	const [payload, sig] = parts;
	const secret = appConfig().get("appSecret") || "flixer-radio-fallback";
	const expected = createHmac("sha256", secret).update(payload).digest("base64url");
	const a = Buffer.from(sig);
	const b = Buffer.from(expected);
	if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
	try {
		const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { u?: string; e?: number };
		if (typeof decoded.e === "number" && decoded.e > Date.now() && typeof decoded.u === "string" && decoded.u) {
			return decoded.u;
		}
		return null;
	} catch {
		return null;
	}
}

@Controller("/radio")
export class RadioController {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly auth: AuthService,
		private readonly broadcast: RadioBroadcastService,
		private readonly posters: RadioPosterService,
		private readonly roots: MediaRootsService,
		private readonly media: AdminMediaService,
	) {}

	@Get("/stations")
	@Security("BearerAuth")
	async listStations(@HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		const stations = await this.dataSource.getRepository(RadioStation).find({
			where: { enabled: true },
			order: { createdAt: "ASC" },
		});
		const visibleStations = stations.filter((s) => {
			if (s.mode !== "manual") return true;
			return this.broadcast.getNowPlaying(s.id, s.name, s.description).isLive;
		});
		const streamToken = signRadioStreamToken(user.id);
		return {
			streamToken,
			stations: visibleStations.map((s) => ({
				id: s.id,
				name: s.name,
				description: s.description,
				mode: s.mode,
				genres: s.genres,
				artists: s.artists,
				pauseWhenIdle: s.pauseWhenIdle,
				posterUrl: `/api/v1/radio/stations/${encodeURIComponent(s.id)}/poster?v=${s.updatedAt.getTime()}`,
				nowPlaying: this.broadcast.getNowPlaying(s.id, s.name, s.description),
			})),
		};
	}

	@Get("/stations/:id/poster")
	async getPoster(@PathParams("id") id: string, @Context() ctx: PlatformContext) {
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: id.toLowerCase() });
		if (!station) throw new NotFound("Station not found.");

		const custom = await this.posters.readCustomPoster(station.posterPath);
		if (custom) {
			ctx.response.setHeader("Content-Type", custom.contentType);
			ctx.response.setHeader("Cache-Control", "public, max-age=300");
			return custom.buffer;
		}
		const svg = this.posters.generatePastelSvg({ id: station.id, name: station.name, genres: station.genres });
		ctx.response.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
		ctx.response.setHeader("Cache-Control", "public, max-age=300");
		return svg;
	}

	@Get("/stations/:id/stream")
	async streamStation(
		@PathParams("id") id: string,
		@Context() ctx: PlatformContext,
		@QueryParams("token") token?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const userId = await this.verifyStreamAuth(token, authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: id.toLowerCase() });
		if (!station || !station.enabled) {
			throw new ServiceUnavailable("This radio station is currently disabled.");
		}
		if (station.mode === "manual" && !this.broadcast.getNowPlaying(station.id, station.name, station.description).isLive) {
			throw new ServiceUnavailable("This manual radio station is currently offline.");
		}
		const streamUrl = await this.broadcast.getStreamerStreamUrl(station.id, userId);
		ctx.response.setHeader("Cache-Control", "no-store");
		ctx.response.redirect(302, streamUrl);
	}

	@Get("/tracks/:trackId/cover")
	async getTrackCover(
		@PathParams("trackId") trackId: string,
		@Context() ctx: PlatformContext,
		@QueryParams("token") token?: string,
		@QueryParams("w", Number) width?: number,
		@HeaderParams("authorization") authorization?: string,
		@HeaderParams("if-none-match") validator?: string,
	) {
		await this.verifyStreamAuth(token, authorization);
		if (!AuthService.isUuid(trackId)) throw new NotFound("Cover not found.");
		const id = trackId.toLowerCase();
		const repo = this.dataSource.getRepository(MediaItem);
		const item = await repo.findOneBy({ id });
		if (!item) throw new NotFound("Cover not found.");

		const candidates: Array<{ id: string; index: number }> = [];
		const pushItem = (entry: MediaItem | null | undefined) => {
			if (!entry) return;
			const imgs = Array.isArray(entry.images) ? (entry.images as Array<Record<string, unknown>>) : [];
			const hasPath = (i: Record<string, unknown> | undefined) => typeof i?.path === "string" && i.path.length > 0;
			const posterIdx = imgs.findIndex((i) => i?.type === "poster" && hasPath(i));
			if (posterIdx !== -1) {
				candidates.push({ id: entry.id, index: posterIdx });
				return;
			}
			const thumbIdx = imgs.findIndex((i) => i?.type === "thumb" && hasPath(i));
			if (thumbIdx !== -1) {
				candidates.push({ id: entry.id, index: thumbIdx });
				return;
			}
			const anyIdx = imgs.findIndex((i) => hasPath(i));
			if (anyIdx !== -1) {
				candidates.push({ id: entry.id, index: anyIdx });
			}
		};

		pushItem(item);
		if (item.parentId) {
			const parent = await repo.findOneBy({ id: item.parentId });
			pushItem(parent);
			if (parent?.parentId) {
				const grand = await repo.findOneBy({ id: parent.parentId });
				pushItem(grand);
			}
		}

		for (const candidate of candidates) {
			try {
				const img = await this.media.image(candidate.id, candidate.index, width || 240);
				return imageCacheResponse(ctx, img, "private, max-age=300", undefined, validator);
			} catch {
				// Try next parent candidate
			}
		}
		throw new NotFound("Cover not found.");
	}

	@Get("/tracks/:trackId/lyrics")
	@Security("BearerAuth")
	async getTrackLyrics(@PathParams("trackId") trackId: string, @HeaderParams("authorization") authorization?: string) {
		await this.auth.getAuthenticatedUser(authorization);
		if (!AuthService.isUuid(trackId)) throw new NotFound("Track not found.");
		const id = trackId.toLowerCase();

		const row = await this.dataSource.getRepository(MediaSearchLyrics).findOneBy({ itemId: id });
		if (row?.lyrics?.trim()) {
			return { lyrics: row.lyrics };
		}

		// Fallback: check sidecar .lrc next to the audio file
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id });
		if (item?.rootId && item.relativePath) {
			const root = this.roots.list().find((r) => r.id === item.rootId);
			if (root) {
				try {
					const segments = parseRelativePath(item.relativePath);
					const abs = resolve(root.path, ...segments);
					if (abs.startsWith(`${resolve(root.path)}${sep}`)) {
						const lrcPath = abs.replace(/\.[^.]+$/, ".lrc");
						const content = await readFile(lrcPath, "utf8");
						if (content.trim()) return { lyrics: content };
					}
				} catch {
					// No sidecar lyrics
				}
			}
		}

		return { lyrics: null };
	}

	/** Legacy single-station status endpoint (returns first enabled station). */
	@Get("/status")
	@Security("BearerAuth")
	async getStatus(@HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		const station = await this.dataSource.getRepository(RadioStation).findOne({
			where: { enabled: true },
			order: { createdAt: "ASC" },
		});
		if (!station) {
			return {
				enabled: false,
				stationName: "Flixer Radio",
				stationTagline: "Your AI-Curated Music Station",
				nowPlaying: this.broadcast.getNowPlaying("default"),
				streamToken: null,
			};
		}
		return {
			enabled: true,
			stationId: station.id,
			stationName: station.name,
			stationTagline: station.description,
			nowPlaying: this.broadcast.getNowPlaying(station.id, station.name, station.description),
			streamToken: signRadioStreamToken(user.id),
		};
	}

	/** Legacy single-station stream endpoint (streams first enabled station). */
	@Get("/stream")
	async stream(
		@Context() ctx: PlatformContext,
		@QueryParams("token") token?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const userId = await this.verifyStreamAuth(token, authorization);
		const station = await this.dataSource.getRepository(RadioStation).findOne({
			where: { enabled: true },
			order: { createdAt: "ASC" },
		});
		if (!station) {
			throw new ServiceUnavailable("Flixer Radio is currently disabled.");
		}
		const streamUrl = await this.broadcast.getStreamerStreamUrl(station.id, userId);
		ctx.response.setHeader("Cache-Control", "no-store");
		ctx.response.redirect(302, streamUrl);
	}

	private async verifyStreamAuth(token?: string, authorization?: string): Promise<string> {
		if (token) {
			const userId = verifyRadioStreamToken(token);
			if (userId) return userId;
		}
		if (authorization) {
			const user = await this.auth.getAuthenticatedUser(authorization);
			return user.id;
		}
		throw new Unauthorized("Valid radio stream token or Bearer authorization is required.");
	}
}
