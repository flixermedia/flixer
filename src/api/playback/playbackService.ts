import { Inject, Injectable } from "@tsed/di";
import { BadRequest, Forbidden, NotFound } from "@tsed/exceptions";
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { extname, join, relative, sep } from "node:path";
import { DataSource, In } from "typeorm";
import { aesGcmDecrypt, aesGcmEncrypt, deriveAesKey } from "../../utils/aesGcm.js";
import { DefaultDataSource } from "../../datasources/defaultDataSource.datasource.js";
import { runWithoutRls } from "../../datasources/rlsContext.js";
import { Setting } from "../../entities/setting.entity.js";
import { User } from "../../entities/user.entity.js";
import { BuddyServer } from "../../entities/buddyServer.entity.js";
import { RemoteMediaItem } from "../../entities/remoteMediaItem.entity.js";
import { BuddyHttpClient } from "../buddies/buddyHttpClient.js";
import { MediaItem, type MediaItemType } from "../../entities/mediaItem.entity.js";
import { MediaAccessService } from "../access/mediaAccessService.js";
import { AuthService } from "../auth/authService.js";
import { MediaLibrariesService } from "../mediaLibraries/mediaLibrariesService.js";
import { appConfig } from "../../config/store/appConfig.js";
import { MediaSegmentsService, type ItemSegments } from "../media/mediaSegmentsService.js";
import { pickNextEpisode, type NextEpisode } from "./nextEpisode.js";
import { MediaRootsService } from "../mediaLibraries/mediaRootsService.js";
import { GuideService, type LiveStreamContainer } from "../guide/guideService.js";
import { EntitlementService } from "../payments/entitlementService.js";
import { TRAILER_ROOT_ID } from "../media/trailerCacheService.js";
import { Advertisement } from "../../entities/advertisement.entity.js";
import { AD_ROOT_ID } from "../advertisements/advertisementService.js";
import { AdvertisementSettings } from "../../entities/advertisementSettings.entity.js";
import { scheduleAdvertisements } from "../advertisements/adSchedule.js";

const TOKEN_LIFETIME_SECONDS = 60 * 60;
const LOCATOR_AAD = "flixer-streamer:media-locator:v1";
const SAMPLE_EXTENSIONS = new Set([".mp4", ".webm", ".mkv"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".flac", ".m4a", ".m4b", ".aac", ".ogg", ".opus", ".wav", ".aiff", ".aif"]);
const BOOK_EXTENSIONS = new Set([".epub", ".pdf", ".cbz", ".txt"]);
const PLAYABLE_TYPES: MediaItemType[] = ["movie", "episode", "video", "track", "audiobook"];

export interface SampleVideo {
	id: string;
	title: string;
	container: string;
	/** False when the streamer must remux or transcode the file for browsers. */
	directPlay: boolean;
}

export interface AudioAnalysis {
	trackGainDb?: number;
	trackPeak?: number;
	albumGainDb?: number;
	albumPeak?: number;
	lufs?: number;
}

export interface PlaybackInfo {
	playSessionId: string;
	mediaSource: SampleVideo & {
		mediaSourceId: string;
		streamUrl: string;
	};
	expiresAt: string;
	audioAnalysis?: AudioAnalysis;
}

interface SampleEntry extends SampleVideo {
	rootId: string;
	relativePath: string;
}

const base64Url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

function finiteNumber(value: unknown): number | undefined {

	const num = Number(value);
	return typeof value !== "boolean" && value !== null && value !== undefined && Number.isFinite(num) ? num : undefined;

}

function extractAudioAnalysis(item: MediaItem): AudioAnalysis | undefined {

	const tech = item.technical ?? {};
	const meta = item.metadata ?? {};
	const rg = (tech.replayGain ?? meta.replayGain ?? {}) as Record<string, unknown>;
	const analysis: AudioAnalysis = {
		trackGainDb: finiteNumber(rg.trackGainDb ?? tech.trackGainDb ?? meta.replaygain_track_gain),
		trackPeak: finiteNumber(rg.trackPeak ?? tech.trackPeak ?? meta.replaygain_track_peak),
		albumGainDb: finiteNumber(rg.albumGainDb ?? tech.albumGainDb ?? meta.replaygain_album_gain),
		albumPeak: finiteNumber(rg.albumPeak ?? tech.albumPeak ?? meta.replaygain_album_peak),
		lufs: finiteNumber(tech.lufs ?? tech.integratedLufs ?? meta.lufs),
	};
	return Object.values(analysis).some((v) => v !== undefined) ? analysis : undefined;

}

/**
 * Issues streamer tokens for the videos found in the media libraries. The streamer learns the
 * root folders (STREAM_MEDIA_ROOT) from flixer, so root IDs always match.
 */
@Injectable()
export class PlaybackService {

	constructor(
		private readonly authService: AuthService,
		private readonly libraries: MediaLibrariesService,
		private readonly roots: MediaRootsService,
		private readonly segments: MediaSegmentsService,
		@Inject(DefaultDataSource) private readonly dataSource: DataSource,
		private readonly guide: GuideService,
		private readonly access: MediaAccessService,
		private readonly entitlements: EntitlementService,
		private readonly buddyHttp: BuddyHttpClient,
	) {}

	async listSamples(authorization?: string): Promise<SampleVideo[]> {
		await this.authService.getAuthenticatedUser(authorization);
		return (await this.scanSamples()).map(({ relativePath: _relativePath, rootId: _rootId, ...sample }) => sample);
	}

	/** Issues a streamer token after the trailer service has checked item visibility. */
	async issueTrailer(userId: string, item: MediaItem, filename: string): Promise<PlaybackInfo> {
		return this.issue(
			userId,
			{
				id: item.id,
				title: item.title,
				container: "mp4",
				directPlay: true,
				rootId: TRAILER_ROOT_ID,
				relativePath: filename,
			},
			await this.originalAllowed(userId),
		);
	}

	issueRemoteTrailer(userId: string, item: Pick<MediaItem, "id">, url: string): string {
		const secret = this.getSecret();
		const now = Math.floor(Date.now() / 1000);
		const claims = {
			iss: "flixer",
			aud: "flixer-streamer",
			sub: userId,
			userId,
			mediaItemId: item.id,
			mediaSourceId: item.id,
			playSessionId: randomUUID(),
			mediaLocator: this.encryptLocator({ type: "trailer", url }, secret),
			iat: now,
			exp: now + TOKEN_LIFETIME_SECONDS,
			jti: randomUUID(),
		};
		const signingInput = `${base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
		const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
		const streamerUrl = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");
		return `${streamerUrl}/streamer/api/v1/trailers/${signingInput}.${signature}`;
	}

	async createPlaybackInfo(sampleId: string, authorization?: string): Promise<PlaybackInfo> {
		const user = await this.authService.getAuthenticatedUser(authorization);
		const sample = (await this.scanSamples()).find((entry) => entry.id === sampleId);
		if (!sample) {
			throw new NotFound("Sample video not found.");
		}
		return this.issue(user.id, sample, await this.originalAllowed(user.id));
	}

	async createGuideChannelPlaybackInfo(channelId: string, authorization?: string): Promise<PlaybackInfo> {
		const user = await this.authService.getAuthenticatedUser(authorization);
		this.access.assertSchedule(await this.access.resolve(authorization));
		const channel = await this.guide.getPlaybackTarget(channelId);
		await this.entitlements.assertCanPlay(user, this.entitlements.guideContext(channelId));
		return this.issueLive(user.id, channel);
	}

	/** Playback for an indexed media item, using the root and path the indexer recorded for its file. */
	async createItemPlaybackInfo(itemId: string, authorization?: string): Promise<PlaybackInfo & { title: string; itemType: MediaItemType; audioAnalysis?: AudioAnalysis; nextEpisode: NextEpisode | null; advertisements: { id: string; name: string; targetUrl: string; atSeconds: number; skipAfterSeconds: number | null; streamUrl: string }[] } & ItemSegments> {
		const policy = await this.access.resolve(authorization);
		const user = { id: policy.userId };
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId });
		if (!item || item.isPlaceholder) {
			return this.createRemoteBuddyPlaybackInfo(itemId, user.id);
		}
		await this.access.assertPlayable(policy, item.id);
		const viewer = await this.dataSource.getRepository(User).findOneByOrFail({ id: policy.userId });
		const context = await this.entitlements.contextFor(item.id);
		if (context) {
			await this.entitlements.assertCanPlay(viewer, context);
		}
		if (!PLAYABLE_TYPES.includes(item.type) || !item.rootId || !item.relativePath) {
			throw new BadRequest("This item has no file to play.");
		}
		const extension = extname(item.relativePath).toLowerCase();
		if (!SAMPLE_EXTENSIONS.has(extension) && !AUDIO_EXTENSIONS.has(extension)) {
			throw new BadRequest("This file type can't be played in the browser yet.");
		}
		const info = this.issue(
			user.id,
			{
				id: item.id,
				title: item.title,
				container: extension.slice(1),
				directPlay: extension !== ".mkv",
				rootId: item.rootId,
				relativePath: item.relativePath,
			},
			await this.originalAllowed(user.id),
		);
		const settings = await this.dataSource.getRepository(AdvertisementSettings).findOneByOrFail({ id: 1 });
		const ads = item.type !== "track" && settings.enabled && context && !(await this.entitlements.isAdExempt(user.id, context)) ? scheduleAdvertisements(await this.dataSource.getRepository(Advertisement).findBy({ enabled: true }), settings, context) : [];
		return {
			...info,
			title: item.title,
			itemType: item.type,
			audioAnalysis: item.type === "track" ? extractAudioAnalysis(item) : undefined,
			nextEpisode: await this.visibleNext(policy, await this.findNextEpisode(item)),
			advertisements: ads.map(({ ad, atSeconds }) => ({
				id: ad.id,
				name: ad.name,
				targetUrl: ad.targetUrl,
				atSeconds,
				skipAfterSeconds: ad.skipAfterSeconds,
				streamUrl: this.issue(user.id, { id: ad.id, title: ad.name, container: "mp4", directPlay: true, rootId: AD_ROOT_ID, relativePath: ad.filename }, true).mediaSource.streamUrl,
			})),
			...(await this.segments.forItem(item)),
		};
	}

	async createBookDeliveryInfo(itemId: string, authorization?: string): Promise<{ id: string; title: string; format: string; url: string; expiresAt: string }> {
		const policy = await this.access.resolve(authorization);
		const user = await this.authService.getAuthenticatedUser(authorization);
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId });
		if (!item || item.isPlaceholder || (item.type !== "book" && item.type !== "audiobook")) {
			throw new NotFound("Book not found.");
		}
		await this.access.assertPlayable(policy, item.id);
		const viewer = await this.dataSource.getRepository(User).findOneByOrFail({ id: policy.userId });
		const context = await this.entitlements.contextFor(item.id);
		if (context) {
			await this.entitlements.assertCanPlay(viewer, context);
		}
		if (!item.rootId || !item.relativePath) {
			throw new BadRequest("This book has no file to open.");
		}
		const extension = extname(item.relativePath).toLowerCase();
		if (!BOOK_EXTENSIONS.has(extension) && !AUDIO_EXTENSIONS.has(extension)) {
			throw new BadRequest("This book format is not supported.");
		}
		if (!(await this.originalAllowed(user.id))) {
			throw new Forbidden("Original files are disabled for your account.");
		}
		const secret = this.getSecret();
		const now = Math.floor(Date.now() / 1000);
		const playSessionId = randomUUID();
		const claims = {
			iss: "flixer",
			aud: "flixer-streamer",
			sub: user.id,
			userId: user.id,
			mediaItemId: item.id,
			mediaSourceId: item.id,
			playSessionId,
			mediaLocator: this.encryptLocator({ type: "book", rootId: item.rootId, relativePath: item.relativePath }, secret),
			direct: true,
			iat: now,
			exp: now + TOKEN_LIFETIME_SECONDS,
			jti: randomUUID(),
		};
		const signingInput = `${base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
		const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
		const streamerUrl = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");
		return {
			id: item.id,
			title: item.title,
			format: extension.slice(1),
			url: `${streamerUrl}/streamer/api/v1/books/${signingInput}.${signature}`,
			expiresAt: new Date(claims.exp * 1000).toISOString(),
		};
	}

	async openInternalTrackAudioUrl(itemId: string): Promise<string> {
		const item = await this.dataSource.getRepository(MediaItem).findOneBy({ id: itemId });
		if (!item || item.isPlaceholder || item.type !== "track" || !item.rootId || !item.relativePath) {
			throw new NotFound("Track not found.");
		}
		const extension = extname(item.relativePath).toLowerCase();
		const info = this.issue(
			"flixer-ai",
			{
				id: item.id,
				title: item.title,
				container: extension.slice(1) || "mp3",
				directPlay: true,
				rootId: item.rootId,
				relativePath: item.relativePath,
			},
			true,
		);
		const streamerInternal = (appConfig().get("streamerInternalUrl") || "http://streamer:8091").replace(/\/+$/, "");
		const streamerPublic = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");
		const relativeStreamPath = streamerPublic && info.mediaSource.streamUrl.startsWith(streamerPublic)
			? info.mediaSource.streamUrl.slice(streamerPublic.length)
			: info.mediaSource.streamUrl;
		return `${streamerInternal}${relativeStreamPath}`;
	}

	private async visibleNext(policy: Parameters<MediaAccessService["isVisible"]>[0], next: NextEpisode | null): Promise<NextEpisode | null> {
		return next && (await this.access.isVisible(policy, next.id)) ? next : null;
	}

	/** The episode that follows this one across the whole series, or null for non-episodes and the final episode. */
	private async findNextEpisode(item: MediaItem): Promise<NextEpisode | null> {
		if (item.type !== "episode" || !item.parentId) {
			return null;
		}
		const repository = this.dataSource.getRepository(MediaItem);
		const season = await repository.findOneBy({ id: item.parentId });
		const seasons = season?.parentId ? await repository.findBy({ parentId: season.parentId, type: "season" }) : season ? [season] : [];
		const episodes = await repository.findBy({
			parentId: In(seasons.map((entry) => entry.id)),
			type: "episode",
			isPlaceholder: false,
		});
		const seasonNumbers = new Map(seasons.map((entry) => [entry.id, entry.seasonNumber]));
		return pickNextEpisode(
			item.id,
			episodes
				.filter((episode) => episode.id === item.id || (episode.rootId && episode.relativePath))
				.map((episode) => ({
					id: episode.id,
					title: episode.title,
					seasonNumber: episode.seasonNumber ?? (episode.parentId ? (seasonNumbers.get(episode.parentId) ?? null) : null),
					episodeNumber: episode.episodeNumber,
				})),
		);
	}

	/** Download playback info for an indexed media item, enforcing download permissions. */
	async createItemDownloadInfo(itemId: string, authorization?: string) {
		const policy = await this.access.resolve(authorization);
		if (!(await this.downloadAllowed(policy.userId))) {
			throw new Forbidden("Downloads are disabled for your account.");
		}
		const info = await this.createItemPlaybackInfo(itemId, authorization);
		return { ...info, canDownload: true };
	}

	/** Whether this user may download media items for offline playback. */
	async downloadAllowed(userId: string): Promise<boolean> {
		const user = await this.dataSource.getRepository(User).findOneBy({ id: userId });
		if (user?.downloadAccess === "allow") return true;
		if (user?.downloadAccess === "deny") return false;
		const policy = (await runWithoutRls(() => this.dataSource.getRepository(Setting).findOneBy({ key: "downloads_access" })))?.value;
		if (policy === "nobody") return false;
		if (policy === "admins") return user?.role === "admin";
		return true;
	}

	/** Whether this user may be sent the original file bytes (direct play) rather than a transcode or encrypted HLS. */
	private async originalAllowed(userId: string): Promise<boolean> {
		const user = await this.dataSource.getRepository(User).findOneBy({ id: userId });
		if (user?.originalAccess === "allow") return true;
		if (user?.originalAccess === "deny") return false;
		const policy = (await runWithoutRls(() => this.dataSource.getRepository(Setting).findOneBy({ key: "original_quality_access" })))?.value;
		if (policy === "everyone") return true;
		if (policy === "nobody") return false;
		return user?.role === "admin";
	}

	private async createRemoteBuddyPlaybackInfo(remoteRowId: string, userId: string): Promise<PlaybackInfo & { title: string; itemType: MediaItemType; nextEpisode: NextEpisode | null; advertisements: never[] } & ItemSegments> {
		const remote = await this.dataSource.getRepository(RemoteMediaItem).findOneBy({ id: remoteRowId, available: true });
		if (!remote) {
			throw new NotFound("Media item not found.");
		}
		const buddy = await this.dataSource.getRepository(BuddyServer).findOneBy({ id: remote.buddyServerId, status: "connected" });
		if (!buddy) {
			throw new NotFound("Buddy server is not connected.");
		}
		const res = await this.buddyHttp.postJson<{ playbackInfo?: PlaybackInfo; title?: string; itemType?: MediaItemType; message?: string }>(
			buddy.advertisedEndpoint,
			"/api/v1/federation/playback/sessions",
			{ itemId: remote.remoteItemId, remoteUserRef: userId },
			{ signed: true },
		);
		if (res.status < 200 || res.status >= 300 || !res.data?.playbackInfo) {
			throw new BadRequest(res.data?.message || `Remote Buddy server declined playback (status ${res.status}).`);
		}
		const remoteStreamUrl = res.data.playbackInfo.mediaSource.streamUrl;
		const sealed = this.sealRemoteStreamTarget(remoteStreamUrl, res.data.playbackInfo.expiresAt);
		return {
			...res.data.playbackInfo,
			mediaSource: {
				...res.data.playbackInfo.mediaSource,
				streamUrl: `/api/v1/playback/remote-stream?t=${encodeURIComponent(sealed)}`,
			},
			title: res.data.title ?? remote.title,
			itemType: res.data.itemType ?? remote.type,
			nextEpisode: null,
			advertisements: [],
			chapters: [],
			segments: [],
		};
	}

	private getRemoteStreamSealKey(): Buffer {
		return deriveAesKey(this.getSecret(), "flixer:buddy:stream-proxy:v1", "APP_SECRET must be at least 32 bytes.");
	}

	private sealRemoteStreamTarget(url: string, expiresAtIso: string): string {
		const exp = Date.parse(expiresAtIso) || Date.now() + TOKEN_LIFETIME_SECONDS * 1000;
		return aesGcmEncrypt(JSON.stringify({ url, exp }), this.getRemoteStreamSealKey(), Buffer.from("flixer:buddy:stream-proxy:v1"));
	}

	unsealRemoteStreamTarget(token: string): string {
		let parsed: { url?: string; exp?: number };
		try {
			const raw = aesGcmDecrypt(token, this.getRemoteStreamSealKey(), Buffer.from("flixer:buddy:stream-proxy:v1"), "Invalid remote stream token.");
			parsed = JSON.parse(raw) as { url?: string; exp?: number };
		} catch {
			throw new BadRequest("Invalid or expired remote stream token.");
		}
		if (!parsed.url || typeof parsed.exp !== "number" || parsed.exp < Date.now()) {
			throw new BadRequest("Remote stream token has expired.");
		}
		return parsed.url;
	}

	private async fetchRemoteStreamerText(token: string, suffix: "info" | "lyrics", queryString = ""): Promise<{ statusCode: number; text: string }> {
		const rawUrl = this.unsealRemoteStreamTarget(token);
		const parsed = new URL(rawUrl);
		if (parsed.pathname.includes("/streamer/api/v1/streams/")) {
			parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/${suffix}`;
		} else {
			parsed.pathname = parsed.pathname.replace("/streamer/stream/", `/streamer/${suffix}/`);
		}
		const targetUrl = parsed;
		if (queryString) {
			for (const [k, v] of new URLSearchParams(queryString)) {
				targetUrl.searchParams.set(k, v);
			}
		}
		const res = await this.openRemoteStream(this.sealRemoteStreamTarget(targetUrl.toString(), new Date(Date.now() + 60_000).toISOString()));
		const chunks: Buffer[] = [];
		for await (const chunk of res) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		return {
			statusCode: res.statusCode ?? 200,
			text: Buffer.concat(chunks).toString("utf8"),
		};
	}

	async openRemoteStreamInfo(token: string, queryString: string): Promise<unknown> {
		const { statusCode, text } = await this.fetchRemoteStreamerText(token, "info", queryString);
		if (statusCode < 200 || statusCode >= 300) {
			throw new BadRequest(`Remote stream info failed (status ${statusCode}).`);
		}
		const parsed = JSON.parse(text) as { data?: unknown };
		return parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed;
	}

	async openRemoteStreamLyrics(token: string): Promise<string> {
		const { statusCode, text } = await this.fetchRemoteStreamerText(token, "lyrics");
		if (statusCode === 404) {
			throw new NotFound("Lyrics not found.");
		}
		if (statusCode < 200 || statusCode >= 300) {
			throw new BadRequest(`Remote lyrics failed (status ${statusCode}).`);
		}
		return text;
	}

	async openRemoteStream(token: string, rangeHeader?: string, queryString = ""): Promise<IncomingMessage> {
		const targetUrl = new URL(this.unsealRemoteStreamTarget(token));
		if (queryString) {
			for (const [k, v] of new URLSearchParams(queryString)) {
				targetUrl.searchParams.set(k, v);
			}
		}
		const requester = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
		const headers: Record<string, string> = {};
		if (rangeHeader) {
			headers.range = rangeHeader;
		}
		return new Promise<IncomingMessage>((resolve, reject) => {
			const req = requester(targetUrl, { method: "GET", headers, timeout: 15_000 }, (res) => {
				resolve(res);
			});
			req.on("timeout", () => req.destroy(new Error("Remote stream timed out.")));
			req.on("error", reject);
			req.end();
		});
	}

	/** Issues a short-lived playback descriptor for an authorised Buddy server without exposing filesystem paths. */
	issueForBuddy(buddyServerId: string, item: MediaItem, allowTranscoding: boolean): PlaybackInfo {
		if (!PLAYABLE_TYPES.includes(item.type) || !item.rootId || !item.relativePath) {
			throw new BadRequest("This item has no file to play.");
		}
		const extension = extname(item.relativePath).toLowerCase();
		if (!SAMPLE_EXTENSIONS.has(extension) && !AUDIO_EXTENSIONS.has(extension)) {
			throw new BadRequest("This file type is not playable.");
		}
		const directPlay = extension !== ".mkv";
		if (!directPlay && !allowTranscoding) {
			throw new BadRequest("Transcoding is disabled for this Buddy server.");
		}
		return this.issue(
			`buddy:${buddyServerId}`,
			{
				id: item.id,
				title: item.title,
				container: extension.slice(1),
				directPlay,
				rootId: item.rootId,
				relativePath: item.relativePath,
			},
			directPlay || allowTranscoding,
		);
	}

	private issue(userId: string, sample: SampleEntry, direct: boolean): PlaybackInfo {
		const secret = this.getSecret();
		const now = Math.floor(Date.now() / 1000);
		const playSessionId = randomUUID();
		const claims = {
			iss: "flixer",
			aud: "flixer-streamer",
			sub: userId,
			userId,
			mediaItemId: sample.id,
			mediaSourceId: sample.id,
			playSessionId,
			mediaLocator: this.encryptLocator({ rootId: sample.rootId, relativePath: sample.relativePath }, secret),
			direct,
			iat: now,
			exp: now + TOKEN_LIFETIME_SECONDS,
			jti: randomUUID(),
		};
		const signingInput = `${base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
		const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
		// Relative by default so clients reach the streamer through the same origin (proxy or Vite dev server).
		const streamerUrl = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");

		const { relativePath: _relativePath, rootId: _rootId, ...publicSample } = sample;
		return {
			playSessionId,
			mediaSource: {
				...publicSample,
				mediaSourceId: sample.id,
				streamUrl: `${streamerUrl}/streamer/api/v1/streams/${signingInput}.${signature}`,
			},
			expiresAt: new Date(claims.exp * 1000).toISOString(),
		};
	}

	private getSecret(): Buffer {
		const secret = Buffer.from(appConfig().get("appSecret") ?? "");
		if (secret.length < 32) {
			throw new Error("APP_SECRET must be set to at least 32 bytes to issue stream tokens.");
		}
		return secret;
	}

	private issueLive(userId: string, channel: { id: string; name: string; url: string; container: LiveStreamContainer }): PlaybackInfo {
		const secret = this.getSecret();
		const now = Math.floor(Date.now() / 1000);
		const playSessionId = randomUUID();
		const claims = {
			iss: "flixer",
			aud: "flixer-streamer",
			sub: userId,
			userId,
			mediaItemId: channel.id,
			mediaSourceId: channel.id,
			playSessionId,
			mediaLocator: this.encryptLocator({ type: "iptv", url: channel.url }, secret),
			iat: now,
			exp: now + TOKEN_LIFETIME_SECONDS,
			jti: randomUUID(),
		};
		const signingInput = `${base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;
		const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
		const streamerUrl = (appConfig().get("streamerPublicUrl") || "").replace(/\/+$/, "");
		return {
			playSessionId,
			mediaSource: {
				id: channel.id,
				title: channel.name,
				container: channel.container,
				directPlay: true,
				mediaSourceId: channel.id,
				streamUrl: `${streamerUrl}/streamer/api/v1/live/${signingInput}.${signature}`,
			},
			expiresAt: new Date(claims.exp * 1000).toISOString(),
		};
	}

	private encryptLocator(locator: { rootId: string; relativePath: string } | { type: "book"; rootId: string; relativePath: string } | { type: "iptv" | "trailer"; url: string }, secret: Buffer): string {
		const key = createHash("sha256")
			.update(Buffer.concat([Buffer.from(`${LOCATOR_AAD}\0`), secret]))
			.digest();
		const nonce = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		cipher.setAAD(Buffer.from(LOCATOR_AAD));
		const ciphertext = Buffer.concat([cipher.update(JSON.stringify(locator), "utf8"), cipher.final()]);
		return base64Url(Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]));
	}

	/** Finds the video files inside every folder of every media library. */
	private async scanSamples(): Promise<SampleEntry[]> {
		const samples = new Map<string, SampleEntry>();

		for (const library of await this.libraries.entities()) {
			for (const folder of library.folders) {
				const directory = await this.roots.resolveDirectory(folder.rootId, folder.path).catch(() => null);
				if (!directory) {
					continue;
				}
				const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);

				for (const entry of entries) {
					const extension = extname(entry.name).toLowerCase();
					if (!entry.isFile() || !SAMPLE_EXTENSIONS.has(extension)) {
						continue;
					}
					const inFolder = relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/");
					const relativePath = folder.path ? `${folder.path}/${inFolder}` : inFolder;
					const key = `${folder.rootId}/${relativePath}`;
					samples.set(key, {
						id: createHash("sha256").update(key).digest("hex").slice(0, 16),
						title: relativePath.replace(/\.[^.]+$/, ""),
						container: extension.slice(1),
						directPlay: extension !== ".mkv",
						rootId: folder.rootId,
						relativePath,
					});
				}
			}
		}

		return [...samples.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	}
}
