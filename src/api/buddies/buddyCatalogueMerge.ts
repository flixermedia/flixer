import { DataSource, In } from "typeorm";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import type { MediaItemType } from "../../entities/mediaItem.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";

export interface MediaSourceOption {
	kind: "local" | "buddy";
	label: string;
	itemId: string;
	buddyServerId?: string;
	remoteItemId?: string;
}

export interface MergeableCard {
	id: string;
	type: MediaItemType;
	title: string;
	year: number | null;
	poster: number | null;
	backdrop?: number | null;
	posterBlurhash?: string | null;
	backdropBlurhash?: string | null;
	logo?: number | null;
	updatedAt?: Date;
	imageVersion: Date | null;
	genres: string[];
	overview: string | null;
	runtimeMinutes: number | null;
	rating: number | null;
	providerIds?: Record<string, string>;
	sources?: MediaSourceOption[];
}

export function canonicalMediaKey(type: string, title: string, year: number | null | undefined, providerIds?: Record<string, string> | null): string {
	const ids = providerIds ?? {};
	if (ids.tmdb) return `${type}:tmdb:${ids.tmdb}`;
	if (ids.imdb) return `${type}:imdb:${ids.imdb}`;
	if (ids.tvdb) return `${type}:tvdb:${ids.tvdb}`;
	if (ids.musicbrainz) return `${type}:mb:${ids.musicbrainz}`;
	return `${type}:title:${title.trim().toLowerCase()}:${year ?? ""}`;
}

export async function loadConnectedBuddiesMap(dataSource: DataSource): Promise<Map<string, BuddyServer>> {
	const connected = await dataSource.getRepository(BuddyServer).findBy({ status: "connected" });
	return new Map(connected.map((b) => [b.id, b]));
}

export async function loadRemoteItemsByTypes(
	dataSource: DataSource,
	types: MediaItemType[],
	options: { query?: string; limit?: number } = {},
): Promise<{ items: RemoteMediaItem[]; buddyMap: Map<string, BuddyServer> }> {
	const buddyMap = await loadConnectedBuddiesMap(dataSource);
	if (buddyMap.size === 0 || types.length === 0) {
		return { items: [], buddyMap };
	}
	const qb = dataSource
		.getRepository(RemoteMediaItem)
		.createQueryBuilder("r")
		.where("r.buddyServerId IN (:...buddyIds)", { buddyIds: [...buddyMap.keys()] })
		.andWhere("r.type IN (:...types)", { types })
		.andWhere("r.available = true")
		.andWhere("r.deletedAt IS NULL");

	if (options.query?.trim()) {
		qb.andWhere("r.title ILIKE :q", { q: `%${options.query.trim()}%` });
	}
	qb.orderBy("r.remoteUpdatedAt", "DESC");
	if (options.limit) {
		qb.take(options.limit);
	}
	const items = await qb.getMany();
	return { items, buddyMap };
}

export function remoteImageIndex(images: unknown[], types: string[]): number | null {
	if (!Array.isArray(images)) return null;
	for (const wanted of types) {
		const idx = images.findIndex((img) => img && typeof img === "object" && (img as { type?: string }).type === wanted);
		if (idx !== -1) return idx;
	}
	return null;
}

export function remoteImageBlurhash(images: unknown[], types: string[]): string | null {
	const idx = remoteImageIndex(images, types);
	if (idx === null) return null;
	const entry = images[idx] as { blurhash?: unknown } | undefined;
	return typeof entry?.blurhash === "string" ? entry.blurhash : null;
}

export function remoteItemToCard(item: RemoteMediaItem, buddyName: string): MergeableCard {
	const meta = item.metadata ?? {};
	const genres = Array.isArray(meta.genres) ? meta.genres.filter((g): g is string => typeof g === "string") : [];
	const overview = typeof meta.overview === "string" ? meta.overview : null;
	const runtimeMinutes = typeof meta.runtimeMinutes === "number" ? meta.runtimeMinutes : typeof meta.runtime === "number" ? meta.runtime : null;
	const rating = typeof meta.rating === "number" ? meta.rating : null;

	return {
		id: item.id,
		type: item.type,
		title: item.title,
		year: item.year,
		poster: remoteImageIndex(item.images, ["poster"]),
		backdrop: remoteImageIndex(item.images, ["backdrop", "thumb"]),
		posterBlurhash: remoteImageBlurhash(item.images, ["poster"]),
		backdropBlurhash: remoteImageBlurhash(item.images, ["backdrop", "thumb"]),
		logo: remoteImageIndex(item.images, ["logo"]),
		updatedAt: item.remoteUpdatedAt,
		imageVersion: item.remoteUpdatedAt,
		genres,
		overview,
		runtimeMinutes,
		rating,
		providerIds: item.providerIds,
		sources: [
			{
				kind: "buddy",
				label: buddyName,
				itemId: item.id,
				buddyServerId: item.buddyServerId,
				remoteItemId: item.remoteItemId,
			},
		],
	};
}

/**
 * Merges local cards and remote Buddy items into a single deduplicated list.
 * Items matching by providerId or normalized title+year collapse into one entity
 * with multiple entries in `sources`.
 */
export function mergeCardsWithRemoteItems<T extends MergeableCard>(
	localCards: T[],
	remoteItems: RemoteMediaItem[],
	buddyMap: Map<string, BuddyServer>,
	localProviderIdsById?: Map<string, Record<string, string>>,
): T[] {
	const byKey = new Map<string, T>();
	const result: T[] = [];

	for (const card of localCards) {
		const providerIds = card.providerIds ?? localProviderIdsById?.get(card.id);
		const key = canonicalMediaKey(card.type, card.title, card.year, providerIds);
		const enriched: T = {
			...card,
			sources: card.sources ?? [{ kind: "local", label: "This Server", itemId: card.id }],
		};
		byKey.set(key, enriched);
		result.push(enriched);
	}

	for (const remote of remoteItems) {
		const buddyName = buddyMap.get(remote.buddyServerId)?.name ?? "Buddy Server";
		const key = canonicalMediaKey(remote.type, remote.title, remote.year, remote.providerIds);
		const existing = byKey.get(key);
		const buddySource: MediaSourceOption = {
			kind: "buddy",
			label: buddyName,
			itemId: remote.id,
			buddyServerId: remote.buddyServerId,
			remoteItemId: remote.remoteItemId,
		};

		if (existing) {
			existing.sources = existing.sources ?? [{ kind: "local", label: "This Server", itemId: existing.id }];
			if (!existing.sources.some((s) => s.kind === "buddy" && s.buddyServerId === remote.buddyServerId)) {
				existing.sources.push(buddySource);
			}
		} else {
			const card = remoteItemToCard(remote, buddyName) as T;
			byKey.set(key, card);
			result.push(card);
		}
	}

	return result;
}

export async function findMatchingBuddySources(
	dataSource: DataSource,
	type: MediaItemType,
	title: string,
	year: number | null,
	providerIds?: Record<string, string> | null,
): Promise<MediaSourceOption[]> {
	const buddyMap = await loadConnectedBuddiesMap(dataSource);
	if (buddyMap.size === 0) return [];

	const qb = dataSource
		.getRepository(RemoteMediaItem)
		.createQueryBuilder("r")
		.where("r.buddyServerId IN (:...buddyIds)", { buddyIds: [...buddyMap.keys()] })
		.andWhere("r.type = :type", { type })
		.andWhere("r.available = true")
		.andWhere("r.deletedAt IS NULL");

	const ids = providerIds ?? {};
	const providerKey = ids.tmdb ? "tmdb" : ids.imdb ? "imdb" : ids.tvdb ? "tvdb" : ids.musicbrainz ? "musicbrainz" : null;
	if (providerKey && ids[providerKey]) {
		qb.andWhere("r.providerIds @> :match", { match: JSON.stringify({ [providerKey]: ids[providerKey] }) });
	} else {
		qb.andWhere("LOWER(r.title) = LOWER(:title)", { title: title.trim() });
		if (year !== null) {
			qb.andWhere("r.year = :year", { year });
		}
	}

	const items = await qb.take(20).getMany();
	const targetKey = canonicalMediaKey(type, title, year, providerIds);
	const sources: MediaSourceOption[] = [];
	for (const remote of items) {
		if (canonicalMediaKey(remote.type, remote.title, remote.year, remote.providerIds) === targetKey) {
			sources.push({
				kind: "buddy",
				label: buddyMap.get(remote.buddyServerId)?.name ?? "Buddy Server",
				itemId: remote.id,
				buddyServerId: remote.buddyServerId,
				remoteItemId: remote.remoteItemId,
			});
		}
	}
	return sources;
}

export async function findRemoteItemsByParent(dataSource: DataSource, buddyServerId: string, remoteParentIds: string[]): Promise<RemoteMediaItem[]> {
	if (remoteParentIds.length === 0) return [];
	return dataSource.getRepository(RemoteMediaItem).find({
		where: {
			buddyServerId,
			remoteParentId: In(remoteParentIds),
			available: true,
		},
		order: { seasonNumber: "ASC", episodeNumber: "ASC", title: "ASC" },
	});
}
