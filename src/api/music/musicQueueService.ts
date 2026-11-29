import { Inject, Injectable } from "@tsed/di";
import { BadRequest, NotFound } from "@tsed/exceptions";
import { randomUUID } from "node:crypto";
import { DataSource, In, type EntityManager } from "typeorm";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { rlsManager, rlsRepo } from "../../datasources/rlsContext.js";
import { MediaCredit, personIdOf } from "../../entities/mediaCredit.entity.js";
import { MediaItem } from "../../entities/mediaItem.entity.js";
import { MusicQueueItem, MusicQueueState, type MusicRepeatMode } from "../../entities/musicQueue.entity.js";
import { Playlist } from "../../entities/playlist.entity.js";
import { PlaylistItem } from "../../entities/playlistItem.entity.js";
import { User } from "../../entities/user.entity.js";
import { artistOf, durationOf, loadSocialItems } from "../social/socialItems.js";

export const MAX_MUSIC_QUEUE_ITEMS = 500;

export interface MusicQueueTrackDto {
	entryId: string;
	id: string;
	title: string;
	artist: string | null;
	artistId: string | null;
	album: string | null;
	albumId: string | null;
	durationSeconds: number | null;
	art: { itemId: string; index: number; version?: string } | null;
	sourceContext: string | null;
}

export interface MusicQueueStateDto {
	currentIndex: number;
	positionSeconds: number;
	shuffle: boolean;
	repeatMode: MusicRepeatMode;
}

export interface MusicQueueResponse {
	items: MusicQueueTrackDto[];
	state: MusicQueueStateDto;
}

/** Manages persistent, user-scoped music queues and playback state. */
@Injectable()
export class MusicQueueService {

	constructor(@Inject(DefaultDataSource) private readonly dataSource: DataSource) {}

	private async lockUser(manager: EntityManager, userId: string): Promise<void> {
		await manager.createQueryBuilder(User, "u").setLock("pessimistic_write").where("u.id = :userId", { userId }).getOne();
	}

	/** Hydrates a list of track IDs into frontend-ready QueueTrack DTOs. */
	async hydrateTracks(entries: { entryId: string; itemId: string; sourceContext?: string | null }[]): Promise<MusicQueueTrackDto[]> {
		if (entries.length === 0) return [];
		const itemIds = [...new Set(entries.map((entry) => entry.itemId))];
		const loaded = await loadSocialItems(this.dataSource, itemIds);
		const byId = new Map(loaded.map((item) => [item.id, item]));

		const credits = await this.dataSource.getRepository(MediaCredit).find({
			where: { itemId: In(itemIds), role: In(["artist", "albumArtist"]) },
			order: { position: "ASC" },
		});
		const artistIdByItem = new Map<string, string>();
		for (const credit of credits) {
			if (!artistIdByItem.has(credit.itemId)) artistIdByItem.set(credit.itemId, credit.personId);
		}

		const result: MusicQueueTrackDto[] = [];
		for (const entry of entries) {
			const social = byId.get(entry.itemId);
			if (!social || social.raw.type !== "track") continue;
			const artistName = artistOf(social.raw) ?? (social.album ? artistOf(social.album) : null);
			const artistId = artistIdByItem.get(social.id) ?? (artistName ? personIdOf(artistName) : null);
			result.push({
				entryId: entry.entryId,
				id: social.id,
				title: social.raw.title,
				artist: artistName,
				artistId,
				album: social.album?.title ?? null,
				albumId: social.album?.id ?? null,
				durationSeconds: durationOf(social.raw),
				art: social.imageIndex !== null ? { itemId: social.imageItemId, index: social.imageIndex, version: social.imageUpdatedAt.toISOString() } : null,
				sourceContext: entry.sourceContext ?? null,
			});
		}
		return result;
	}

	async getQueue(userId: string): Promise<MusicQueueResponse> {
		const [rows, stateRow] = await Promise.all([rlsRepo(this.dataSource, MusicQueueItem).find({ where: { userId }, order: { position: "ASC" } }), rlsRepo(this.dataSource, MusicQueueState).findOneBy({ userId })]);
		const items = await this.hydrateTracks(rows.map((row) => ({ entryId: row.id, itemId: row.itemId, sourceContext: row.sourceContext })));
		return {
			items,
			state: {
				currentIndex: stateRow?.currentIndex ?? (items.length > 0 ? 0 : -1),
				positionSeconds: stateRow?.positionSeconds ?? 0,
				shuffle: stateRow?.shuffle ?? false,
				repeatMode: stateRow?.repeatMode ?? "off",
			},
		};
	}

	async replaceQueue(userId: string, entries: { itemId: string; sourceContext?: string | null }[], state?: Partial<MusicQueueStateDto>): Promise<MusicQueueResponse> {
		if (entries.length > MAX_MUSIC_QUEUE_ITEMS) {
			throw new BadRequest(`Music queue can hold up to ${MAX_MUSIC_QUEUE_ITEMS} tracks.`);
		}
		const uniqueIds = [...new Set(entries.map((entry) => entry.itemId))];
		const validTracks = uniqueIds.length > 0 ? await this.dataSource.getRepository(MediaItem).find({ select: { id: true }, where: { id: In(uniqueIds), type: "track", isPlaceholder: false } }) : [];
		const validSet = new Set(validTracks.map((track) => track.id));
		const filtered = entries.filter((entry) => validSet.has(entry.itemId));

		await rlsManager(this.dataSource).transaction(async (manager) => {
			await this.lockUser(manager, userId);
			await manager.delete(MusicQueueItem, { userId });
			if (filtered.length > 0) {
				await manager.insert(
					MusicQueueItem,
					filtered.map((entry, index) => ({
						id: randomUUID(),
						userId,
						itemId: entry.itemId,
						position: index,
						sourceContext: entry.sourceContext ?? null,
					})),
				);
			}
			const nextIndex = state?.currentIndex !== undefined ? Math.min(Math.max(-1, state.currentIndex), filtered.length - 1) : filtered.length > 0 ? 0 : -1;
			await manager.upsert(
				MusicQueueState,
				{
					userId,
					currentIndex: nextIndex,
					positionSeconds: Math.max(0, state?.positionSeconds ?? 0),
					shuffle: state?.shuffle ?? false,
					repeatMode: state?.repeatMode ?? "off",
				},
				["userId"],
			);
		});
		return this.getQueue(userId);
	}

	async addItems(userId: string, itemIds: string[], mode: "next" | "end", sourceContext?: string | null): Promise<MusicQueueResponse> {
		if (itemIds.length === 0) return this.getQueue(userId);
		const validTracks = await this.dataSource.getRepository(MediaItem).find({ select: { id: true }, where: { id: In(itemIds), type: "track", isPlaceholder: false } });
		const validSet = new Set(validTracks.map((track) => track.id));
		const toInsert = itemIds.filter((id) => validSet.has(id));
		if (toInsert.length === 0) throw new NotFound("No playable tracks found.");

		await rlsManager(this.dataSource).transaction(async (manager) => {
			await this.lockUser(manager, userId);
			const existing = await manager.find(MusicQueueItem, { where: { userId }, order: { position: "ASC" } });
			if (existing.length + toInsert.length > MAX_MUSIC_QUEUE_ITEMS) {
				throw new BadRequest(`Music queue can hold up to ${MAX_MUSIC_QUEUE_ITEMS} tracks.`);
			}
			const stateRow = await manager.findOneBy(MusicQueueState, { userId });
			const insertAt = mode === "next" && stateRow && stateRow.currentIndex >= 0 ? Math.min(stateRow.currentIndex + 1, existing.length) : existing.length;

			const newRows = toInsert.map((itemId) => ({
				id: randomUUID(),
				userId,
				itemId,
				position: 0,
				sourceContext: sourceContext ?? null,
			}));
			const merged = [...existing.slice(0, insertAt), ...newRows, ...existing.slice(insertAt)];

			await manager.delete(MusicQueueItem, { userId });
			await manager.insert(
				MusicQueueItem,
				merged.map((row, index) => ({
					id: row.id,
					userId,
					itemId: row.itemId,
					position: index,
					sourceContext: row.sourceContext ?? null,
				})),
			);
			if (!stateRow || stateRow.currentIndex < 0) {
				await manager.upsert(MusicQueueState, { userId, currentIndex: 0, positionSeconds: 0, shuffle: stateRow?.shuffle ?? false, repeatMode: stateRow?.repeatMode ?? "off" }, ["userId"]);
			}
		});
		return this.getQueue(userId);
	}

	async removeEntry(userId: string, entryId: string): Promise<MusicQueueResponse> {
		await rlsManager(this.dataSource).transaction(async (manager) => {
			await this.lockUser(manager, userId);
			const existing = await manager.find(MusicQueueItem, { where: { userId }, order: { position: "ASC" } });
			const removedIndex = existing.findIndex((row) => row.id === entryId);
			if (removedIndex < 0) return;

			const remaining = existing.filter((row) => row.id !== entryId);
			await manager.delete(MusicQueueItem, { userId });
			if (remaining.length > 0) {
				await manager.insert(
					MusicQueueItem,
					remaining.map((row, index) => ({
						id: row.id,
						userId,
						itemId: row.itemId,
						position: index,
						sourceContext: row.sourceContext,
					})),
				);
			}
			const stateRow = await manager.findOneBy(MusicQueueState, { userId });
			if (stateRow) {
				let nextIndex = stateRow.currentIndex;
				if (remaining.length === 0) nextIndex = -1;
				else if (removedIndex < stateRow.currentIndex) nextIndex = stateRow.currentIndex - 1;
				else if (stateRow.currentIndex >= remaining.length) nextIndex = remaining.length - 1;
				await manager.update(MusicQueueState, { userId }, { currentIndex: nextIndex });
			}
		});
		return this.getQueue(userId);
	}

	async reorderQueue(userId: string, entryIds: string[]): Promise<MusicQueueResponse> {
		if (entryIds.length > MAX_MUSIC_QUEUE_ITEMS || new Set(entryIds).size !== entryIds.length) {
			throw new BadRequest("Invalid music queue order.");
		}
		await rlsManager(this.dataSource).transaction(async (manager) => {
			await this.lockUser(manager, userId);
			const existing = await manager.find(MusicQueueItem, { where: { userId } });
			if (existing.length !== entryIds.length || existing.some((row) => !entryIds.includes(row.id))) {
				throw new BadRequest("Order must contain every queued track exactly once.");
			}
			const byEntryId = new Map(existing.map((row) => [row.id, row]));
			const stateRow = await manager.findOneBy(MusicQueueState, { userId });
			const currentEntryId = stateRow && stateRow.currentIndex >= 0 ? existing.find((row) => row.position === stateRow.currentIndex)?.id : undefined;

			await manager.delete(MusicQueueItem, { userId });
			await manager.insert(
				MusicQueueItem,
				entryIds.map((entryId, index) => {
					const row = byEntryId.get(entryId)!;
					return { id: row.id, userId, itemId: row.itemId, position: index, sourceContext: row.sourceContext };
				}),
			);
			if (currentEntryId) {
				const newIndex = entryIds.indexOf(currentEntryId);
				if (newIndex >= 0) await manager.update(MusicQueueState, { userId }, { currentIndex: newIndex });
			}
		});
		return this.getQueue(userId);
	}

	async updateState(userId: string, state: Partial<MusicQueueStateDto>): Promise<MusicQueueStateDto> {
		await rlsManager(this.dataSource).transaction(async (manager) => {
			await this.lockUser(manager, userId);
			const existing = await manager.findOneBy(MusicQueueState, { userId });
			const next: MusicQueueStateDto = {
				currentIndex: state.currentIndex ?? existing?.currentIndex ?? -1,
				positionSeconds: state.positionSeconds !== undefined ? Math.max(0, state.positionSeconds) : (existing?.positionSeconds ?? 0),
				shuffle: state.shuffle ?? existing?.shuffle ?? false,
				repeatMode: state.repeatMode ?? existing?.repeatMode ?? "off",
			};
			await manager.upsert(MusicQueueState, { userId, ...next }, ["userId"]);
		});
		const updated = await rlsRepo(this.dataSource, MusicQueueState).findOneByOrFail({ userId });
		return {
			currentIndex: updated.currentIndex,
			positionSeconds: updated.positionSeconds,
			shuffle: updated.shuffle,
			repeatMode: updated.repeatMode,
		};
	}

	async saveAsPlaylist(userId: string, name: string, isPublic = false): Promise<{ id: string; name: string; itemCount: number }> {
		const trimmed = name.trim();
		if (!trimmed) throw new BadRequest("Playlist name is required.");
		const rows = await rlsRepo(this.dataSource, MusicQueueItem).find({ where: { userId }, order: { position: "ASC" } });
		if (rows.length === 0) throw new BadRequest("Music queue is empty.");

		const playlistId = randomUUID();
		await rlsManager(this.dataSource).transaction(async (manager) => {
			await manager.insert(Playlist, {
				id: playlistId,
				userId,
				name: trimmed.slice(0, 100),
				description: null,
				isPublic,
			});
			await manager.insert(
				PlaylistItem,
				rows.map((row, index) => ({
					id: randomUUID(),
					playlistId,
					itemId: row.itemId,
					position: index,
				})),
			);
		});
		return { id: playlistId, name: trimmed.slice(0, 100), itemCount: rows.length };
	}
}
