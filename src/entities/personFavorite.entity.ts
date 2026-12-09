import { Column, Entity, Index, PrimaryColumn } from "typeorm";

/** One person or music artist a user has marked as a favourite. */
@Entity("person_favorites")
@Index("idx_person_favorites_user_created", ["userId", "createdAt"])
export class PersonFavorite {

	@PrimaryColumn({ name: "user_id", type: "uuid" })
	userId!: string;

	@PrimaryColumn({ name: "person_id", type: "uuid" })
	personId!: string;

	@Column({ name: "created_at", type: "timestamptz", default: () => "now()" })
	createdAt!: Date;
}
