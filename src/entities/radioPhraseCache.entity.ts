import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

export type RadioPhraseType = "station_opener" | "track_outro" | "bridge" | "track_intro" | "station_closer";

/** Cached ElevenLabs TTS audio phrase for reusable Flixer Radio DJ breaks. */
@Entity({ name: "radio_phrase_cache" })
@Index("idx_radio_phrase_cache_type", ["phraseType", "voiceId", "modelId"])
@Index("idx_radio_phrase_cache_track", ["trackId", "phraseType"])
export class RadioPhraseCache {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Index("idx_radio_phrase_cache_key", { unique: true })
	@Column({ name: "cache_key", type: "character varying", length: 64 })
	cacheKey!: string;

	@Column({ name: "phrase_type", type: "character varying", length: 32 })
	phraseType!: RadioPhraseType;

	@Column({ type: "text" })
	text!: string;

	@Column({ name: "voice_id", type: "character varying", length: 128 })
	voiceId!: string;

	@Column({ name: "model_id", type: "character varying", length: 128 })
	modelId!: string;

	@Column({ name: "track_id", type: "uuid", nullable: true })
	trackId!: string | null;

	@Column({ name: "file_path", type: "character varying", length: 512 })
	filePath!: string;

	@Column({ name: "duration_ms", type: "integer", default: 0 })
	durationMs!: number;

	@Column({ name: "character_count", type: "integer", default: 0 })
	characterCount!: number;

	@Column({ name: "use_count", type: "integer", default: 1 })
	useCount!: number;

	@Column({ name: "last_used_at", type: "timestamptz", default: () => "now()" })
	lastUsedAt!: Date;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;
}
