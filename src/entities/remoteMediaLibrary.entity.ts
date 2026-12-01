import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from "typeorm";
import type { MediaLibraryType } from "./mediaLibrary.entity.js";

/** Cached representation of a media library shared by a connected Buddy server. */
@Entity("remote_media_libraries")
@Index("UQ_remote_media_libraries_buddy_lib", ["buddyServerId", "remoteLibraryId"], { unique: true })
export class RemoteMediaLibrary {

	@PrimaryColumn("uuid")
	id!: string;

	@Column({ name: "buddy_server_id", type: "uuid" })
	buddyServerId!: string;

	@Column({ name: "remote_library_id", type: "uuid" })
	remoteLibraryId!: string;

	@Column({ type: "varchar", length: 120 })
	name!: string;

	@Column({ type: "varchar", length: 32 })
	type!: MediaLibraryType;

	@Column({ type: "boolean", default: true })
	available!: boolean;

	@Column({ name: "last_synced_at", type: "timestamptz", nullable: true })
	lastSyncedAt!: Date | null;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
