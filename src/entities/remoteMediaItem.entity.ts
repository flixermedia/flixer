import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from "typeorm";
import type { MediaItemType } from "./mediaItem.entity.js";

/**
 * Cached metadata for a remote media item hosted on a connected Buddy server.
 * Never stores filesystem paths or internal configuration; playback still requires
 * live authorization from the originating server.
 */
@Entity("remote_media_items")
@Index("UQ_remote_media_items_buddy_item", ["buddyServerId", "remoteItemId"], { unique: true })
@Index("IDX_remote_media_items_buddy_lib", ["buddyServerId", "remoteLibraryId"])
export class RemoteMediaItem {

	@PrimaryColumn("uuid")
	id!: string;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_library_id", type: "uuid" })
	remoteLibraryId!: string;

	@Column({ name: "remote_item_id", type: "uuid" })
	remoteItemId!: string;

	@Column({ name: "remote_parent_id", type: "uuid", nullable: true })
	remoteParentId!: string | null;

	@Column({ type: "varchar", length: 16 })
	type!: MediaItemType;

	@Column({ type: "text" })
	title!: string;

	@Column({ name: "sort_title", type: "text", nullable: true })
	sortTitle!: string | null;

	@Column({ type: "integer", nullable: true })
	year!: number | null;

	@Column({ name: "season_number", type: "integer", nullable: true })
	seasonNumber!: number | null;

	@Column({ name: "episode_number", type: "integer", nullable: true })
	episodeNumber!: number | null;

	@Column({ name: "provider_ids", type: "jsonb", default: () => "'{}'" })
	providerIds!: Record<string, string>;

	@Column({ type: "jsonb", default: () => "'{}'" })
	metadata!: Record<string, unknown>;

	@Column({ type: "jsonb", default: () => "'[]'" })
	images!: unknown[];

	@Column({ type: "jsonb", nullable: true })
	technical!: Record<string, unknown> | null;

	@Column({ type: "boolean", default: true })
	available!: boolean;

	@Column({ name: "remote_updated_at", type: "timestamptz" })
	remoteUpdatedAt!: Date;

	@Column({ name: "deleted_at", type: "timestamptz", nullable: true })
	deletedAt!: Date | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
