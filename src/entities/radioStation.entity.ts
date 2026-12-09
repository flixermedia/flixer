import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

/** Admin-configured Flixer Radio station. */
@Entity({ name: "radio_stations" })
export class RadioStation {

	@PrimaryGeneratedColumn("uuid")
	id!: string;

	@Column({ type: "character varying", length: 120 })
	name!: string;

	@Column({ type: "character varying", length: 280, default: "Your AI-Curated Music Station" })
	description!: string;

	@Column({ type: "boolean", default: false })
	enabled!: boolean;

	@Column({ type: "character varying", length: 16, default: "auto" })
	mode!: "auto" | "manual";

	@Column({ name: "pause_when_idle", type: "boolean", default: true })
	pauseWhenIdle!: boolean;

	@Column({ name: "idle_grace_seconds", type: "integer", default: 10 })
	idleGraceSeconds!: number;

	@Column({ type: "jsonb", default: () => "'[]'" })
	genres!: string[];

	@Column({ type: "jsonb", default: () => "'[]'" })
	artists!: string[];

	@Column({ name: "library_ids", type: "jsonb", default: () => "'[]'" })
	libraryIds!: string[];

	@Column({ name: "folder_prefixes", type: "jsonb", default: () => "'[]'" })
	folderPrefixes!: string[];

	@Column({ name: "poster_path", type: "character varying", length: 512, nullable: true })
	posterPath!: string | null;

	@Column({ name: "dj_enabled", type: "boolean", default: true })
	djEnabled!: boolean;

	@Column({ name: "dj_frequency_tracks", type: "integer", default: 2 })
	djFrequencyTracks!: number;

	@Column({ name: "dj_persona", type: "character varying", length: 32, default: "energetic" })
	djPersona!: string;

	@Column({ name: "dj_custom_prompt", type: "text", default: "" })
	djCustomPrompt!: string;

	@Column({ name: "avoid_repeat_artist", type: "boolean", default: true })
	avoidRepeatArtist!: boolean;

	@Column({ name: "genre_rotation_minutes", type: "integer", default: 5 })
	genreRotationMinutes!: number;

	@Column({ name: "crossfade_seconds", type: "integer", default: 4 })
	crossfadeSeconds!: number;

	@Column({ name: "audio_bitrate_kbps", type: "integer", default: 192 })
	audioBitrateKbps!: number;

	@CreateDateColumn({ name: "created_at", type: "timestamptz" })
	createdAt!: Date;

	@UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
	updatedAt!: Date;
}
