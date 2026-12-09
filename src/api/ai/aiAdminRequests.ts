import { Enum, Integer, Maximum, MaxLength, Minimum, Property, Required } from "@tsed/schema";

export class UpdateAiConfigurationRequest {

	@Property()
	@Required()
	enabled!: boolean;

	@Property()
	@Required()
	@Enum("auto", "classic", "micro", "mini")
	profile!: "auto" | "classic" | "micro" | "mini";

	@Property()
	@Required()
	allowDownloads!: boolean;

	@Property()
	@Required()
	@Integer()
	@Minimum(1)
	@Maximum(1440)
	cacheRefreshIntervalMinutes!: number;

	@Property()
	karaokeEnabled?: boolean;

	@Property()
	@MaxLength(200)
	karaokeModel?: string;

	@Property()
	@Minimum(1)
	@Maximum(500)
	karaokeCacheMaxGb?: number;

	@Property()
	@Enum("auto", "gpu", "cpu")
	computeMode?: "auto" | "gpu" | "cpu";

	@Property()
	@Integer()
	@Minimum(0)
	@Maximum(64)
	gpuDeviceIndex?: number | null;

	@Property()
	@Integer()
	@Minimum(0)
	@Maximum(512)
	cpuThreads?: number;

	@Property()
	@Enum("auto", "cu121", "cu124", "cu126", "cu128", "latest")
	cudaVersion?: "auto" | "cu121" | "cu124" | "cu126" | "cu128" | "latest";

	@Property()
	@Enum("opus", "m4a", "mp3")
	karaokeStemFormat?: "opus" | "m4a" | "mp3";

	@Property()
	@Integer()
	@Minimum(0)
	@Maximum(86400)
	karaokeIdleUnloadSeconds?: number;

	@Property()
	lyricsSyncEnabled?: boolean;

	@Property()
	@Enum("tiny", "base", "small", "medium", "large-v3")
	lyricsSyncModel?: "tiny" | "base" | "small" | "medium" | "large-v3";

	@Property()
	@Enum("auto", "float16", "int8")
	lyricsSyncComputeType?: "auto" | "float16" | "int8";

	@Property()
	@Integer()
	@Minimum(0)
	@Maximum(86400)
	lyricsSyncIdleUnloadSeconds?: number;

	@Property()
	@Integer()
	@Minimum(0)
	@Maximum(86400)
	radioDjIdleUnloadSeconds?: number;
}
