import { Inject, Injectable } from "@tsed/di";
import { randomUUID } from "node:crypto";
import { DataSource, In } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { rlsRepo } from "../../datasources/rlsContext.js";
import { Favorite } from "../../entities/favorite.entity.js";
import { ListeningHistory } from "../../entities/listeningHistory.entity.js";
import { MediaCredit } from "../../entities/mediaCredit.entity.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { RecommendationFeedback } from "../../entities/userMediaQueue.entity.js";
import { MediaAccessService, type AccessPolicy } from "../access/mediaAccessService.js";
import { MusicQueueService, type MusicQueueTrackDto } from "./musicQueueService.js";

export interface MusicRadioOptions {
	seedTrackId?: string;
	seedAlbumId?: string;
	seedArtistId?: string;
	genre?: string;
	limit?: number;
	excludeIds?: string[];
}

function extractGenres(metadata: Record<string, unknown> | undefined): Set<string> {

	const raw = metadata?.genres;
	if (!Array.isArray(raw)) return new Set();
	return new Set(raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim().toLowerCase()));

}

/** Generates smart radio / autoplay track mixes from library metadata, credits, and user history. */
@Injectable()
export class MusicRadioService {

	constructor(
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly access: MediaAccessService,
		private readonly queueService: MusicQueueService,
	) {}

	async generateRadio(policy: AccessPolicy, options: MusicRadioOptions): Promise<MusicQueueTrackDto[]> {
		const limit = Math.min(Math.max(1, options.limit ?? 25), 50);
		const excluded = new Set((options.excludeIds ?? []).map((id) => id.toLowerCase()));
		if (options.seedTrackId) excluded.add(options.seedTrackId.toLowerCase());

		const itemRepo = this.dataSource.getRepository(MediaItem);
		const creditRepo = this.dataSource.getRepository(MediaCredit);

		const seedGenres = new Set<string>();
		const seedArtistIds = new Set<string>();
		let seedYear: number | null = null;

		if (options.genre?.trim()) seedGenres.add(options.genre.trim().toLowerCase());
		if (options.seedArtistId) seedArtistIds.add(options.seedArtistId.toLowerCase());

		if (options.seedTrackId) {
			const seedTrack = await itemRepo.findOneBy({ id: options.seedTrackId.toLowerCase() });
			if (seedTrack) {
				for (const g of extractGenres(seedTrack.metadata)) seedGenres.add(g);
				seedYear = seedTrack.year;
				const credits = await creditRepo.findBy({ itemId: seedTrack.id });
				for (const c of credits) seedArtistIds.add(c.personId);
				if (seedTrack.parentId) {
					const album = await itemRepo.findOneBy({ id: seedTrack.parentId });
					if (album) {
						for (const g of extractGenres(album.metadata)) seedGenres.add(g);
						seedYear ??= album.year;
					}
				}
			}
		} else if (options.seedAlbumId) {
			const seedAlbum = await itemRepo.findOneBy({ id: options.seedAlbumId.toLowerCase() });
			if (seedAlbum) {
				for (const g of extractGenres(seedAlbum.metadata)) seedGenres.add(g);
				seedYear = seedAlbum.year;
				const credits = await creditRepo.findBy({ itemId: seedAlbum.id });
				for (const c of credits) seedArtistIds.add(c.personId);
			}
		}

		// Load accessible candidate tracks (bounded pool for fast in-memory scoring).
		const query = itemRepo.createQueryBuilder("item").select(["item.id", "item.parentId", "item.year", "item.metadata"]).where("item.type = :type", { type: "track" }).andWhere("item.isPlaceholder = false").andWhere("item.rootId IS NOT NULL").andWhere("item.relativePath IS NOT NULL");
		this.access.restrict(query, "item", policy);
		if (excluded.size > 0) {
			query.andWhere("item.id NOT IN (:...excluded)", { excluded: [...excluded] });
		}
		const candidates = await query.orderBy("item.updatedAt", "DESC").take(400).getMany();
		if (candidates.length === 0) return [];

		const candidateIds = candidates.map((c) => c.id);
		const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

		const [candidateCredits, recentPlays, favorites, feedback] = await Promise.all([creditRepo.find({ select: { itemId: true, personId: true }, where: { itemId: In(candidateIds) } }), rlsRepo(this.dataSource, ListeningHistory).find({ select: { itemId: true, playedAt: true }, where: { userId: policy.userId, itemId: In(candidateIds) } }), rlsRepo(this.dataSource, Favorite).find({ select: { itemId: true }, where: { userId: policy.userId, itemId: In(candidateIds) } }), rlsRepo(this.dataSource, RecommendationFeedback).find({ select: { itemId: true, feedback: true }, where: { userId: policy.userId, itemId: In(candidateIds) } })]);

		const artistsByItem = new Map<string, Set<string>>();
		for (const credit of candidateCredits) {
			let set = artistsByItem.get(credit.itemId);
			if (!set) {
				set = new Set();
				artistsByItem.set(credit.itemId, set);
			}
			set.add(credit.personId);
		}
		const recentSet = new Set(recentPlays.filter((p) => p.playedAt >= recentCutoff).map((p) => p.itemId));
		const favoriteSet = new Set(favorites.map((f) => f.itemId));
		const feedbackMap = new Map(feedback.map((f) => [f.itemId, f.feedback]));

		const scored = candidates
			.filter((item) => feedbackMap.get(item.id) !== "dismiss")
			.map((item) => {
				let score = Math.random() * 1.5; // Light jitter so radio mixes feel fresh each time.
				const itemArtists = artistsByItem.get(item.id);
				if (itemArtists) {
					for (const artistId of itemArtists) {
						if (seedArtistIds.has(artistId)) score += 6;
					}
				}
				const itemGenres = extractGenres(item.metadata);
				for (const g of itemGenres) {
					if (seedGenres.has(g)) score += 4;
				}
				if (seedYear && item.year) {
					const diff = Math.abs(seedYear - item.year);
					if (diff <= 3) score += 2;
					else if (diff <= 8) score += 1;
				}
				if (favoriteSet.has(item.id)) score += 2.5;
				if (feedbackMap.get(item.id) === "more_like_this") score += 3;
				if (feedbackMap.get(item.id) === "less_like_this") score -= 4;
				if (recentSet.has(item.id)) score -= 5;
				return { id: item.id, score };
			})
			.sort((a, b) => b.score - a.score)
			.slice(0, limit);

		const context = options.seedTrackId ? `radio:track:${options.seedTrackId}` : options.seedArtistId ? `radio:artist:${options.seedArtistId}` : options.seedAlbumId ? `radio:album:${options.seedAlbumId}` : "radio:mix";
		return this.queueService.hydrateTracks(scored.map((entry) => ({ entryId: randomUUID(), itemId: entry.id, sourceContext: context })));
	}
}
