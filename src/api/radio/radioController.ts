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
import { MediaRootsService, parseRelativePath } from "../mediaLibraries/mediaRootsService.js";
import { RadioBroadcastService } from "./radioBroadcastService.js";
import { RadioPosterService } from "./radioPosterService.js";

const STREAM_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function signRadioStreamToken(userId: string): string {
	const secret = appConfig().get("appSecret") || "flixer-radio-fallback";
	const exp = Date.now() + STREAM_TOKEN_TTL_MS;
	const payload = Buffer.from(JSON.stringify({ u: userId, e: exp })).toString("base64url");
	const sig = createHmac("sha256", secret).update(payload).digest("base64url");
	return `${payload}.${sig}`;
}

function verifyRadioStreamToken(token: string): boolean {
	const parts = token.split(".");
	if (parts.length !== 2) return false;
	const [payload, sig] = parts;
	const secret = appConfig().get("appSecret") || "flixer-radio-fallback";
	const expected = createHmac("sha256", secret).update(payload).digest("base64url");
	const a = Buffer.from(sig);
	const b = Buffer.from(expected);
	if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
	try {
		const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { e?: number };
		return typeof decoded.e === "number" && decoded.e > Date.now();
	} catch {
		return false;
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
	) {}

	@Get("/stations")
	@Security("BearerAuth")
	async listStations(@HeaderParams("authorization") authorization?: string) {
		const user = await this.auth.getAuthenticatedUser(authorization);
		const stations = await this.dataSource.getRepository(RadioStation).find({
			where: { enabled: true },
			order: { createdAt: "ASC" },
		});
		const streamToken = signRadioStreamToken(user.id);
		return {
			streamToken,
			stations: stations.map((s) => ({
				id: s.id,
				name: s.name,
				description: s.description,
				genres: s.genres,
				artists: s.artists,
				pauseWhenIdle: s.pauseWhenIdle,
				posterUrl: `/api/radio/stations/${encodeURIComponent(s.id)}/poster?v=${s.updatedAt.getTime()}`,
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
		await this.verifyStreamAuth(token, authorization);
		if (!AuthService.isUuid(id)) throw new NotFound("Station not found.");
		const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: id.toLowerCase() });
		if (!station || !station.enabled) {
			throw new ServiceUnavailable("This radio station is currently disabled.");
		}
		return this.pipeStationStream(station.id, ctx);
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
		await this.verifyStreamAuth(token, authorization);
		const station = await this.dataSource.getRepository(RadioStation).findOne({
			where: { enabled: true },
			order: { createdAt: "ASC" },
		});
		if (!station) {
			throw new ServiceUnavailable("Flixer Radio is currently disabled.");
		}
		return this.pipeStationStream(station.id, ctx);
	}

	private async verifyStreamAuth(token?: string, authorization?: string): Promise<void> {
		let authorized = false;
		if (token && verifyRadioStreamToken(token)) {
			authorized = true;
		} else if (authorization) {
			await this.auth.getAuthenticatedUser(authorization);
			authorized = true;
		}
		if (!authorized) {
			throw new Unauthorized("Valid radio stream token or Bearer authorization is required.");
		}
	}

	private async pipeStationStream(stationId: string, ctx: PlatformContext) {
		const audioStream = await this.broadcast.subscribeHttpStream(stationId);
		const cleanup = () => {
			if (!audioStream.destroyed) audioStream.destroy();
		};
		ctx.request.req?.once?.("close", cleanup);
		ctx.request.req?.once?.("aborted", cleanup);
		ctx.response.res?.once?.("close", cleanup);
		const rawReq = ctx.getRequest<{ raw?: { once?: (event: string, listener: () => void) => void } }>();
		rawReq?.raw?.once?.("close", cleanup);

		ctx.response.setHeader("Content-Type", "audio/mpeg");
		ctx.response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
		ctx.response.setHeader("Pragma", "no-cache");
		ctx.response.setHeader("X-Accel-Buffering", "no");
		return audioStream;
	}
}
