import { Controller, Inject } from "@tsed/di";
import { Forbidden } from "@tsed/exceptions";
import { HeaderParams, QueryParams } from "@tsed/platform-params";
import { Get } from "@tsed/schema";
import { DataSource, In } from "typeorm";
import { AuthService } from "../auth/authService.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { MediaLibrary } from "../../entities/mediaLibrary.entity.js";
import { Playlist } from "../../entities/playlist.entity.js";
import { PlaylistItem } from "../../entities/playlistItem.entity.js";
import { RadioStation } from "../../entities/radioStation.entity.js";
import { Setting } from "../../entities/setting.entity.js";
import { signRadioStreamToken } from "./radioController.js";

export interface FlixerDjConfigResponse {
	enabled: boolean;
	allowNonAdmins: boolean;
	canUseDj: boolean;
	canBroadcast: boolean;
	isAdmin: boolean;
	settings: {
		allowMicrophone: boolean;
		allowMidi: boolean;
		allowSampler: boolean;
		allowDemoSynth: boolean;
		defaultViewMode: "pro" | "vinyl";
		defaultCrossfaderCurve: "equal-power" | "cut" | "linear";
		defaultQuantize: boolean;
		defaultKeyLock: boolean;
		broadcastBitrateKbps: number;
	};
}

const DJ_SETTING_KEYS = [
	"flixerdj_enabled",
	"flixerdj_allow_non_admins",
	"flixerdj_allow_microphone",
	"flixerdj_allow_midi",
	"flixerdj_allow_sampler",
	"flixerdj_allow_demo_synth",
	"flixerdj_default_view_mode",
	"flixerdj_default_crossfader_curve",
	"flixerdj_default_quantize",
	"flixerdj_default_key_lock",
	"flixerdj_broadcast_bitrate_kbps",
] as const;

function parseBool(val: unknown, fallback: boolean): boolean {
	if (typeof val === "boolean") return val;
	if (typeof val === "string") {
		if (val === "true") return true;
		if (val === "false") return false;
	}
	return fallback;
}

@Controller("/dj")
export class DjController {
	@Inject(DefaultDataSource)
	private readonly dataSource!: DataSource;

	@Inject()
	private readonly auth!: AuthService;

	private async loadConfigForUser(authorization?: string): Promise<{
		user: { id: string; role: string };
		config: FlixerDjConfigResponse;
	}> {
		const user = await this.auth.getAuthenticatedUser(authorization);
		const isAdmin = user.role === "admin";
		const rows = await this.dataSource.getRepository(Setting).findBy({
			key: In([...DJ_SETTING_KEYS]),
		});
		const map = new Map<string, unknown>(rows.map((r) => [r.key, r.value]));

		const enabled = parseBool(map.get("flixerdj_enabled"), true);
		const allowNonAdmins = parseBool(map.get("flixerdj_allow_non_admins"), false);
		const canUseDj = isAdmin || (enabled && allowNonAdmins);
		const canBroadcast = isAdmin;

		const rawView = map.get("flixerdj_default_view_mode");
		const defaultViewMode: "pro" | "vinyl" = rawView === "vinyl" ? "vinyl" : "pro";

		const rawCurve = map.get("flixerdj_default_crossfader_curve");
		const defaultCrossfaderCurve: "equal-power" | "cut" | "linear" =
			rawCurve === "cut" || rawCurve === "linear" ? rawCurve : "equal-power";

		const rawBitrate = Number(map.get("flixerdj_broadcast_bitrate_kbps"));
		const broadcastBitrateKbps =
			Number.isFinite(rawBitrate) && rawBitrate >= 64 && rawBitrate <= 320 ? rawBitrate : 192;

		return {
			user,
			config: {
				enabled,
				allowNonAdmins,
				canUseDj,
				canBroadcast,
				isAdmin,
				settings: {
					allowMicrophone: parseBool(map.get("flixerdj_allow_microphone"), true),
					allowMidi: parseBool(map.get("flixerdj_allow_midi"), true),
					allowSampler: parseBool(map.get("flixerdj_allow_sampler"), true),
					allowDemoSynth: parseBool(map.get("flixerdj_allow_demo_synth"), true),
					defaultViewMode,
					defaultCrossfaderCurve,
					defaultQuantize: parseBool(map.get("flixerdj_default_quantize"), true),
					defaultKeyLock: parseBool(map.get("flixerdj_default_key_lock"), true),
					broadcastBitrateKbps,
				},
			},
		};
	}

	@Get("/config")
	async getConfig(@HeaderParams("authorization") authorization?: string) {
		const { config } = await this.loadConfigForUser(authorization);
		return config;
	}

	@Get("/crates")
	async listCrates(
		@QueryParams("stationId") stationId?: string,
		@QueryParams("crate") initialCrate?: string,
		@HeaderParams("authorization") authorization?: string,
	) {
		const { user, config } = await this.loadConfigForUser(authorization);
		if (!config.canUseDj) {
			throw new Forbidden("FlixerDJ is not enabled for your account.");
		}

		const crates: Array<{ id: string; name: string; trackCount?: number }> = [];
		const seenIds = new Set<string>();

		const pushCrate = (crate: { id: string; name: string; trackCount?: number }) => {
			if (!seenIds.has(crate.id)) {
				seenIds.add(crate.id);
				crates.push(crate);
			}
		};

		// Include requested initial album/artist crate at the top if valid
		if (initialCrate?.startsWith("album:")) {
			const albumId = initialCrate.slice(6).toLowerCase();
			if (AuthService.isUuid(albumId)) {
				const album = await this.dataSource.getRepository(MediaItem).findOneBy({ id: albumId, type: "album" });
				if (album) {
					pushCrate({ id: `album:${album.id}`, name: `Album: ${album.title}` });
				}
			}
		} else if (initialCrate?.startsWith("artist:")) {
			const artistId = initialCrate.slice(7).toLowerCase();
			if (AuthService.isUuid(artistId)) {
				const artist = await this.dataSource.getRepository(MediaItem).findOneBy({ id: artistId, type: "artist" });
				if (artist) {
					pushCrate({ id: `artist:${artist.id}`, name: `Artist: ${artist.title}` });
				}
			}
		}

		if (config.isAdmin && stationId && AuthService.isUuid(stationId)) {
			const station = await this.dataSource.getRepository(RadioStation).findOneBy({ id: stationId.toLowerCase() });
			if (station && (station.libraryIds.length > 0 || station.genres.length > 0 || station.artists.length > 0)) {
				pushCrate({ id: `station:${station.id}`, name: `${station.name} Filter` });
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
				pushCrate({
					id: `lib:${lib.id}`,
					name: lib.name,
					trackCount: countMap.get(lib.id) ?? 0,
				});
			}
		}

		const playlists = await this.dataSource.getRepository(Playlist).find({
			where: config.isAdmin ? undefined : [{ userId: user.id }, { isPublic: true }],
			order: { updatedAt: "DESC" },
		});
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
				if (cnt > 0 || initialCrate === `pl:${pl.id}`) {
					pushCrate({ id: `pl:${pl.id}`, name: pl.name, trackCount: cnt });
				}
			}
		}

		return { crates };
	}

	@Get("/tracks")
	async listTracks(
		@QueryParams("crateId") crateId?: string,
		@QueryParams("search") search?: string,
		@QueryParams("limit", Number) limit?: number,
		@QueryParams("offset", Number) offset?: number,
		@HeaderParams("authorization") authorization?: string,
	) {
		const { user, config } = await this.loadConfigForUser(authorization);
		if (!config.canUseDj) {
			throw new Forbidden("FlixerDJ is not enabled for your account.");
		}

		const safeLimit = Math.min(500, Math.max(1, Number.isFinite(limit) ? Number(limit) : 250));
		const safeOffset = Math.max(0, Number.isFinite(offset) ? Number(offset) : 0);
		const streamToken = signRadioStreamToken(user.id);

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
				const pl = await this.dataSource.getRepository(Playlist).findOneBy({ id: plId });
				if (!pl || (!config.isAdmin && !pl.isPublic && pl.userId !== user.id)) {
					throw new Forbidden("You do not have access to this playlist.");
				}
				qb.innerJoin(PlaylistItem, "pi", "pi.itemId = item.id AND pi.playlistId = :plId", { plId }).orderBy("pi.position", "ASC");
			}
		} else if (crateId?.startsWith("album:")) {
			const albumId = crateId.slice(6).toLowerCase();
			if (AuthService.isUuid(albumId)) {
				qb.andWhere("item.parentId = :albumId", { albumId });
			}
		} else if (crateId?.startsWith("artist:")) {
			const artistId = crateId.slice(7).toLowerCase();
			if (AuthService.isUuid(artistId)) {
				qb.andWhere(
					`(item.parentId = :artistId OR EXISTS (SELECT 1 FROM media_items album WHERE album.id = item.parent_id AND album.parent_id = :artistId AND album.type = 'album'))`,
					{ artistId },
				);
			}
		} else if (crateId?.startsWith("station:") && config.isAdmin) {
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

		return { tracks, total: totalCount };
	}
}
