import { Injectable, logger } from "@tsed/di";
import { BadGateway, BadRequest, NotFound, ServiceUnavailable } from "@tsed/exceptions";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rename, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { dataPath } from "../../config/dataPath.js";

const execFileAsync = promisify(execFile);
const MAX_BYTES = 250 * 1024 * 1024;
const TIMEOUT_MS = 180_000;
const MAX_CONCURRENT = 2;
const MAX_PENDING = 100;
const REMOTE_URL_MAX_TTL_MS = 4 * 60 * 60 * 1000;
const REMOTE_URL_FALLBACK_TTL_MS = 10 * 60 * 1000;
const REMOTE_URL_EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const MAX_REMOTE_URL_CACHE = 500;
export const TRAILER_ROOT_ID = "flixer-trailers";

/** Storage and remote resolution for trailers. */
@Injectable()
export class TrailerCacheService {

	private readonly pending = new Map<string, Promise<void>>();
	private readonly remoteUrlPending = new Map<string, Promise<string>>();
	private readonly remoteUrlCache = new Map<string, { url: string; expiresAtMs: number }>();
	private readonly waiters: Array<() => void> = [];
	private active = 0;
	private ytDlpBin: string | null = null;

	private async resolveYtDlp(): Promise<string> {
		if (this.ytDlpBin) return this.ytDlpBin;
		const configured = process.env.YT_DLP_PATH?.trim();
		const candidates = [
			configured,
			join(homedir(), ".local", "bin", "yt-dlp"),
			"/usr/local/bin/yt-dlp",
			"/usr/bin/yt-dlp",
		].filter((value): value is string => Boolean(value));
		for (const candidate of candidates) {
			try {
				await access(candidate);
				this.ytDlpBin = candidate;
				return candidate;
			} catch {
				// Try next candidate.
			}
		}
		this.ytDlpBin = "yt-dlp";
		return "yt-dlp";
	}

	private relativeTrailerPath(id: string, tmdbId: string, rootId?: string | null, relativePath?: string | null): string {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || !/^[1-9]\d*$/.test(tmdbId)) {
			throw new BadRequest("Invalid trailer identity.");
		}
		if (rootId && relativePath) {
			const key = createHash("sha256").update(`${rootId}\n${relativePath}`).digest("hex").slice(0, 32);
			return `${key}/trailer-${tmdbId}.mp4`;
		}
		return `trailers/${id.toLowerCase()}-${tmdbId}.mp4`;
	}

	async find(id: string, tmdbId: string, rootId?: string | null, relativePath?: string | null): Promise<string | null> {
		const info = await this.inspect(id, tmdbId, rootId, relativePath);
		return info?.path ?? null;
	}

	async inspect(id: string, tmdbId: string, rootId?: string | null, relativePath?: string | null): Promise<{ path: string; sizeBytes: number; updatedAt: string } | null> {
		const name = this.relativeTrailerPath(id, tmdbId, rootId, relativePath);
		try {
			const info = await stat(dataPath("cache", "library", name));
			if (!info.isFile() || info.size === 0 || info.size > MAX_BYTES) {
				return null;
			}
			return {
				path: name,
				sizeBytes: info.size,
				updatedAt: info.mtime.toISOString(),
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	}

	async download(id: string, tmdbId: string, key: string, rootId?: string | null, relativePath?: string | null): Promise<void> {
		const name = this.relativeTrailerPath(id, tmdbId, rootId, relativePath);
		if (!/^[A-Za-z0-9_-]{11}$/.test(key)) throw new BadRequest("Invalid trailer video ID.");
		const current = this.pending.get(name);
		if (current) return current;
		if (this.pending.size >= MAX_PENDING) throw new ServiceUnavailable("Trailer cache queue is full. Try again later.");
		const download = this.runDownload(name, key);
		this.pending.set(name, download);
		try {
			await download;
		} finally {
			this.pending.delete(name);
		}
	}

	private async runDownload(name: string, key: string): Promise<void> {
		if (this.active >= MAX_CONCURRENT) {
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		} else {
			this.active++;
		}
		try {
			await this.downloadFile(name, key);
		} finally {
			const next = this.waiters.shift();
			if (next) next();
			else this.active--;
		}
	}

	queue(id: string, tmdbId: string, key: string, rootId?: string | null, relativePath?: string | null): void {
		void this.download(id, tmdbId, key, rootId, relativePath).catch((error: unknown) => {
			logger().warn(`Could not cache trailer for item ${id}.`, error);
		});
	}

	async remoteUrl(key: string): Promise<string> {
		if (!/^[A-Za-z0-9_-]{11}$/.test(key)) throw new BadRequest("Invalid trailer video ID.");
		const now = Date.now();
		const cached = this.remoteUrlCache.get(key);
		if (cached && cached.expiresAtMs > now) {
			return cached.url;
		}
		if (cached) {
			this.remoteUrlCache.delete(key);
		}
		const inflight = this.remoteUrlPending.get(key);
		if (inflight) {
			return inflight;
		}
		const lookup = this.resolveRemoteUrl(key);
		this.remoteUrlPending.set(key, lookup);
		try {
			return await lookup;
		} finally {
			this.remoteUrlPending.delete(key);
		}
	}

	private async resolveRemoteUrl(key: string): Promise<string> {
		let stdout: string;
		try {
			const ytDlp = await this.resolveYtDlp();
			const cacheDir = dataPath("cache", "yt-dlp");
			({ stdout } = await execFileAsync(ytDlp, ["--ignore-config", "--no-playlist", "--cache-dir", cacheDir, "--js-runtimes", "node", "--match-filter", "duration <= 1200 & !is_live", "--get-url", "-f", "b[ext=mp4][vcodec^=avc1][acodec^=mp4a]/b[ext=mp4]/b", "--", `https://www.youtube.com/watch?v=${key}`], { timeout: 30_000, maxBuffer: 1024 * 1024 }));
		} catch (error) {
			logger().warn("Could not resolve a remote trailer.", error);
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new ServiceUnavailable("Trailer playback requires yt-dlp on the API server's PATH.");
			}
			throw new BadGateway("The trailer provider could not supply a playable video.");
		}
		const raw = stdout.trim();
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw new BadGateway("The trailer provider returned an invalid video URL.");
		}
		if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.endsWith(".googlevideo.com") || raw.length > 3500) {
			throw new BadGateway("The trailer provider returned an unsupported video URL.");
		}
		const expireSec = Number(url.searchParams.get("expire"));
		const now = Date.now();
		const expiresAtMs = Number.isFinite(expireSec) && expireSec > 0
			? Math.min(now + REMOTE_URL_MAX_TTL_MS, Math.max(now + 60_000, expireSec * 1000 - REMOTE_URL_EXPIRY_MARGIN_MS))
			: now + REMOTE_URL_FALLBACK_TTL_MS;
		if (this.remoteUrlCache.size >= MAX_REMOTE_URL_CACHE) {
			const oldest = this.remoteUrlCache.keys().next().value;
			if (oldest !== undefined) this.remoteUrlCache.delete(oldest);
		}
		this.remoteUrlCache.set(key, { url: raw, expiresAtMs });
		return raw;
	}

	private async downloadFile(name: string, key: string): Promise<void> {
		const directory = dataPath("cache", "library");
		const destination = join(directory, name);
		await mkdir(dirname(destination), { recursive: true });
		const temp = await mkdtemp(join(dirname(destination), ".download-"));
		try {
			const output = join(temp, "trailer.mp4");
			try {
				const ytDlp = await this.resolveYtDlp();
				const cacheDir = dataPath("cache", "yt-dlp");
				await execFileAsync(ytDlp, ["--ignore-config", "--no-playlist", "--cache-dir", cacheDir, "--no-progress", "--js-runtimes", "node", "--match-filter", "duration <= 1200 & !is_live", "--max-filesize", String(MAX_BYTES), "--merge-output-format", "mp4", "-f", "bv*[ext=mp4][vcodec^=avc1][height<=1080]+ba[ext=m4a][acodec^=mp4a]/b[ext=mp4][vcodec^=avc1][acodec^=mp4a]", "-o", output, "--", `https://www.youtube.com/watch?v=${key}`], { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 });
			} catch (error) {
				throw new BadGateway(`Trailer download failed: ${error instanceof Error ? error.message : "unknown error"}`);
			}
			let info;
			try {
				info = await stat(output);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new BadGateway("No eligible trailer file was downloaded.");
				throw error;
			}
			if (!info.isFile() || info.size === 0 || info.size > MAX_BYTES) {
				throw new BadGateway("The downloaded trailer is empty or exceeds 250 MiB.");
			}
			await rename(output, destination);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	}

	async remove(id: string, tmdbId: string, rootId?: string | null, relativePath?: string | null): Promise<void> {
		const name = this.relativeTrailerPath(id, tmdbId, rootId, relativePath);
		const current = this.pending.get(name);
		if (current) await current;
		try {
			await unlink(dataPath("cache", "library", name));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new NotFound("Cached trailer not found.");
			throw error;
		}
	}
}
