import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { dataPath } from "../../config/dataPath.js";

export type LyricsStatus = "word_synced" | "synced" | "unsynced" | "none";

const WORD_TIMESTAMP_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/;
const LRC_TIMESTAMP_RE = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/;

/** Classifies raw lyrics text as word_synced (ELRC), synced (LRC), unsynced, or none. */
export function classifyLyricsStatus(text: string | null | undefined): LyricsStatus {
	if (!text || !text.trim()) return "none";
	if (WORD_TIMESTAMP_RE.test(text)) return "word_synced";
	return LRC_TIMESTAMP_RE.test(text) ? "synced" : "unsynced";
}

export function trackLyricsCachePath(trackId: string): string {
	return resolve(dataPath("cache", "library", "lyrics"), `${trackId.toLowerCase()}.lrc`);
}

/** Reads cached lyrics from data/cache/library/lyrics/<trackId>.lrc if present. */
export async function readCachedTrackLyrics(trackId: string): Promise<string | null> {
	try {
		const content = await readFile(trackLyricsCachePath(trackId), "utf8");
		return content.trim() ? content : null;
	} catch {
		return null;
	}
}

/** Reads a sidecar .lrc file next to the track's audio file if present. */
export async function readSidecarTrackLyrics(audioPath: string | null | undefined): Promise<string | null> {
	if (!audioPath || !/\.[^./\\]+$/.test(audioPath)) return null;
	try {
		const content = await readFile(audioPath.replace(/\.[^./\\]+$/, ".lrc"), "utf8");
		return content.trim() ? content : null;
	} catch {
		return null;
	}
}

/** Writes or removes cached lyrics in data/cache/library/lyrics/<trackId>.lrc. */
export async function writeCachedTrackLyrics(trackId: string, lyrics: string): Promise<void> {
	const file = trackLyricsCachePath(trackId);
	if (!lyrics.trim()) {
		await unlink(file).catch((err: NodeJS.ErrnoException) => {
			if (err.code !== "ENOENT") throw err;
		});
		return;
	}
	await mkdir(dataPath("cache", "library", "lyrics"), { recursive: true });
	await writeFile(file, lyrics, "utf8");
}
