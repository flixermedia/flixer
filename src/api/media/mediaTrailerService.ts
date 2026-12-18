import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { DataSource } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";
import { Setting } from "../../entities/setting.entity.js";
import { MediaAccessService } from "../access/mediaAccessService.js";
import { ExternalMetadataService } from "../requests/externalMetadataService.js";
import { AuthService } from "../auth/authService.js";
import { PlaybackService } from "../playback/playbackService.js";
import { TrailerCacheService } from "./trailerCacheService.js";

/** Resolves trailers only for media accessible to the current viewer. */
@Injectable()
export class MediaTrailerService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly access: MediaAccessService,
		private readonly metadata: ExternalMetadataService,
		private readonly cache: TrailerCacheService,
		private readonly playback: PlaybackService,
		private readonly auth: AuthService,
	) {}

	async trailer(id: string, authorization?: string): Promise<{ key: string | null; name: string; streamUrl?: string } | null> {
		const policy = await this.access.resolve(authorization);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id });
		if (item && !item.isPlaceholder && (await this.access.isVisible(policy, id))) {
			const tmdbId = item.providerIds?.tmdb;
			if ((item.type !== "movie" && item.type !== "series") || !tmdbId || !/^[1-9]\d*$/.test(tmdbId)) {
				return null;
			}
			const enabled = (await runWithoutRls(() => this.dataSource.getRepository(Setting).findOneBy({ key: "trailers_cache_enabled" })))?.value === true;
			const cached = enabled ? await this.cache.find(id, tmdbId, item.rootId, item.relativePath) : null;
			if (cached) {
				const playback = await this.playback.issueTrailer(policy.userId, item, cached);
				return { key: null, name: item.title, streamUrl: playback.mediaSource.streamUrl };
			}
			const trailer = await this.metadata.trailer(item.type === "movie" ? "movie" : "tv", tmdbId);
			if (!trailer) return null;
			try {
				const url = await this.cache.remoteUrl(trailer.key);
				if (enabled) this.cache.queue(id, tmdbId, trailer.key, item.rootId, item.relativePath);
				return { key: trailer.key, name: trailer.name, streamUrl: this.playback.issueRemoteTrailer(policy.userId, item, url) };
			} catch {
				if (enabled) this.cache.queue(id, tmdbId, trailer.key, item.rootId, item.relativePath);
				return { key: trailer.key, name: trailer.name };
			}
		}

		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id, available: true });
		if (!remote) {
			throw new NotFound("Media item not found.");
		}
		const tmdbId = remote.providerIds?.tmdb;
		if ((remote.type !== "movie" && remote.type !== "series") || !tmdbId || !/^[1-9]\d*$/.test(tmdbId)) {
			return null;
		}
		const trailer = await this.metadata.trailer(remote.type === "movie" ? "movie" : "tv", tmdbId);
		if (!trailer) return null;
		try {
			const url = await this.cache.remoteUrl(trailer.key);
			return { key: trailer.key, name: trailer.name, streamUrl: this.playback.issueRemoteTrailer(policy.userId, remote, url) };
		} catch {
			return { key: trailer.key, name: trailer.name };
		}
	}

	async cacheTrailer(id: string, authorization?: string): Promise<void> {
		await this.auth.requireAdmin(authorization);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id, isPlaceholder: false });
		const tmdbId = item?.providerIds?.tmdb;
		if (!item || (item.type !== "movie" && item.type !== "series") || !tmdbId || !/^[1-9]\d*$/.test(tmdbId)) {
			throw new BadRequest("This title has no valid TMDB identifier.");
		}
		const trailer = await this.metadata.trailer(item.type === "movie" ? "movie" : "tv", tmdbId);
		if (!trailer) throw new NotFound("No YouTube trailer is available for this title.");
		await this.cache.download(item.id, tmdbId, trailer.key, item.rootId, item.relativePath);
	}

	async removeTrailer(id: string, authorization?: string): Promise<void> {
		await this.auth.requireAdmin(authorization);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id, isPlaceholder: false });
		const tmdbId = item?.providerIds?.tmdb;
		if (!item || !tmdbId || !/^[1-9]\d*$/.test(tmdbId)) throw new NotFound("Cached trailer not found.");
		await this.cache.remove(item.id, tmdbId, item.rootId, item.relativePath);
	}

	async listCached(authorization?: string): Promise<{
		enabled: boolean;
		totalBytes: number;
		items: Array<{
			mediaId: string;
			title: string;
			type: "movie" | "series";
			year: number | null;
			tmdbId: string;
			path: string;
			sizeBytes: number;
			updatedAt: string;
		}>;
	}> {
		await this.auth.requireAdmin(authorization);
		const enabled = (await runWithoutRls(() => this.dataSource.getRepository(Setting).findOneBy({ key: "trailers_cache_enabled" })))?.value === true;
		const rows = await this.dataSource
			.getRepository(MediaItem)
			.createQueryBuilder("item")
			.where("item.type IN (:...types)", { types: ["movie", "series"] })
			.andWhere("item.is_placeholder = false")
			.orderBy("item.title", "ASC")
			.getMany();
		const items: Array<{
			mediaId: string;
			title: string;
			type: "movie" | "series";
			year: number | null;
			tmdbId: string;
			path: string;
			sizeBytes: number;
			updatedAt: string;
		}> = [];
		let totalBytes = 0;
		for (const row of rows) {
			const tmdbId = row.providerIds?.tmdb;
			if (!tmdbId || !/^[1-9]\d*$/.test(tmdbId)) continue;
			const info = await this.cache.inspect(row.id, tmdbId, row.rootId, row.relativePath);
			if (!info) continue;
			totalBytes += info.sizeBytes;
			items.push({
				mediaId: row.id,
				title: row.title,
				type: row.type === "series" ? "series" : "movie",
				year: row.year ?? null,
				tmdbId,
				path: info.path,
				sizeBytes: info.sizeBytes,
				updatedAt: info.updatedAt,
			});
		}
		return { enabled, totalBytes, items };
	}
}
