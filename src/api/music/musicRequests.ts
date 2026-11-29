import { CollectionOf, Default, Enum, Integer, Max, MaxLength, Min, Minimum, Nullable, Property, Required } from "@tsed/schema";
import { MUSIC_REPEAT_MODES, type MusicRepeatMode } from "../../entities/musicQueue.entity.js";

export class MusicQueueEntryInput {

	@Property()
	@Required()
	itemId!: string;

	@Property()
	@Nullable(String)
	@MaxLength(128)
	sourceContext?: string | null;
}

export class ReplaceMusicQueueRequest {

	@CollectionOf(MusicQueueEntryInput)
	@Required()
	items!: MusicQueueEntryInput[];

	@Property()
	@Integer()
	@Min(-1)
	currentIndex?: number;

	@Property()
	@Min(0)
	positionSeconds?: number;

	@Property()
	shuffle?: boolean;

	@Property()
	@Enum(...MUSIC_REPEAT_MODES)
	repeatMode?: MusicRepeatMode;
}

export class AddMusicQueueItemsRequest {

	@CollectionOf(String)
	@Required()
	itemIds!: string[];

	@Property()
	@Required()
	@Enum("next", "end")
	@Default("end")
	mode!: "next" | "end";

	@Property()
	@Nullable(String)
	@MaxLength(128)
	sourceContext?: string | null;
}

export class ReorderMusicQueueRequest {

	@CollectionOf(String)
	@Required()
	entryIds!: string[];
}

export class UpdateMusicQueueStateRequest {

	@Property()
	@Integer()
	@Min(-1)
	currentIndex?: number;

	@Property()
	@Min(0)
	positionSeconds?: number;

	@Property()
	shuffle?: boolean;

	@Property()
	@Enum(...MUSIC_REPEAT_MODES)
	repeatMode?: MusicRepeatMode;
}

export class SaveQueueAsPlaylistRequest {

	@Property()
	@Required()
	@MaxLength(100)
	name!: string;

	@Property()
	@Default(false)
	isPublic?: boolean;
}

export class MusicRadioQuery {

	@Property()
	seedTrackId?: string;

	@Property()
	seedAlbumId?: string;

	@Property()
	seedArtistId?: string;

	@Property()
	genre?: string;

	@Property()
	@Integer()
	@Minimum(1)
	@Max(50)
	limit?: number;

	@Property()
	@CollectionOf(String)
	excludeIds?: string[];
}
