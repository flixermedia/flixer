import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from "typeorm";

/** Records deleted media item IDs per library so Buddy incremental sync propagates deletions in O(Δ). */
@Entity("buddy_catalogue_tombstones")
@Index("IDX_buddy_tombstones_lib_deleted", ["libraryId", "deletedAt", "mediaItemId"])
export class BuddyCatalogueTombstone {

	@PrimaryColumn("uuid")
	id!: string;

	@Column({ name: "library_id", type: "uuid" })
	libraryId!: string;

	@Column({ name: "media_item_id", type: "uuid" })
	mediaItemId!: string;

	@CreateDateColumn({ name: "deleted_at", type: "timestamptz" })
	deletedAt!: Date;
}
