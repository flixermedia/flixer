import { Column, Entity, JoinColumn, OneToOne, PrimaryColumn, UpdateDateColumn } from "typeorm";
import { MediaItem } from "./mediaItem.entity.js";

@Entity({ name: "media_popularity" })
export class MediaPopularity {
	@PrimaryColumn("uuid", { name: "item_id" })
	itemId!: string;

	@OneToOne(() => MediaItem, { onDelete: "CASCADE" })
	@JoinColumn({ name: "item_id" })
	item!: MediaItem;

	@Column("real", { name: "global_score", default: 0 })
	globalScore!: number;

	@Column("uuid", { name: "watcher_user_ids", array: true, default: () => "'{}'::uuid[]" })
	watcherUserIds!: string[];

	@UpdateDateColumn({ type: "timestamptz", name: "updated_at" })
	updatedAt!: Date;
}
