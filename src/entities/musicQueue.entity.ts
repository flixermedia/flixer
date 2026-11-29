import { Check, Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from "typeorm";
import { MediaItem } from "./mediaItem.entity.js";
import { User } from "./user.entity.js";

export const MUSIC_REPEAT_MODES = ["off", "all", "one"] as const;
export type MusicRepeatMode = (typeof MUSIC_REPEAT_MODES)[number];

/** One track in a user's persistent music queue. Allows duplicate tracks via surrogate UUID PK. */
@Entity("music_queue_items")
@Index("idx_music_queue_items_user_position", ["userId", "position"])
@Check("music_queue_items_position_check", `"position" >= 0`)
@Unique("music_queue_items_user_id_position_key", ["userId", "position"])
export class MusicQueueItem {

	@PrimaryGeneratedColumn("uuid", { primaryKeyConstraintName: "music_queue_items_pkey" })
	id!: string;

	@Column({ name: "user_id", type: "uuid" })
	userId!: string;

	@Column({ name: "item_id", type: "uuid" })
	itemId!: string;

	@ManyToOne(() => User, { onDelete: "CASCADE" })
	@JoinColumn({ name: "user_id", foreignKeyConstraintName: "music_queue_items_user_id_fkey" })
	user?: User;

	@ManyToOne(() => MediaItem, { onDelete: "CASCADE" })
	@JoinColumn({ name: "item_id", foreignKeyConstraintName: "music_queue_items_item_id_fkey" })
	item?: MediaItem;

	@Column({ type: "integer" })
	position!: number;

	@Column({ name: "source_context", type: "varchar", length: 128, nullable: true })
	sourceContext!: string | null;

	@Column({ name: "added_at", type: "timestamptz", default: () => "now()" })
	addedAt!: Date;
}

/** Persistent playback state for a user's music queue across sessions and devices. */
@Entity("music_queue_state")
@Check("music_queue_state_repeat_check", `"repeat_mode" IN ('off', 'all', 'one')`)
export class MusicQueueState {

	@PrimaryColumn({ name: "user_id", type: "uuid", primaryKeyConstraintName: "music_queue_state_pkey" })
	userId!: string;

	@ManyToOne(() => User, { onDelete: "CASCADE" })
	@JoinColumn({ name: "user_id", foreignKeyConstraintName: "music_queue_state_user_id_fkey" })
	user?: User;

	@Column({ name: "current_index", type: "integer", default: -1 })
	currentIndex!: number;

	@Column({ name: "position_seconds", type: "double precision", default: 0 })
	positionSeconds!: number;

	@Column({ type: "boolean", default: false })
	shuffle!: boolean;

	@Column({ name: "repeat_mode", type: "varchar", length: 8, default: "off" })
	repeatMode!: MusicRepeatMode;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
