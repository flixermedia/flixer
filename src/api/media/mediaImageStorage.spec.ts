import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deleteUpload, readLocalImage, readLocalPersonImage, readUpload, saveUpload, uploadFilename } from "./mediaImageStorage.js";

describe("media image cache storage", () => {
	const originalDataPath = process.env.DATA_PATH;
	let dataPath: string | undefined;

	afterEach(async () => {
		if (originalDataPath === undefined) {
			delete process.env.DATA_PATH;
		} else {
			process.env.DATA_PATH = originalDataPath;
		}
		if (dataPath) {
			await rm(dataPath, { recursive: true, force: true });
			dataPath = undefined;
		}
	});

	it("stores manual artwork below the stable media cache key", async () => {
		dataPath = await mkdtemp(join(tmpdir(), "flixer-data-"));
		process.env.DATA_PATH = dataPath;
		const rootId = "library-root";
		const relativePath = "Films/Example/movie.mkv";
		const itemId = "01234567-89ab-cdef-0123-456789abcdef";
		const key = createHash("sha256").update(`${rootId}\n${relativePath}`).digest("hex").slice(0, 32);
		const filename = await saveUpload(rootId, relativePath, itemId, Buffer.from("image"), {
			ext: "jpg",
			mime: "image/jpeg",
		});

		expect(filename).toMatch(new RegExp(`^${key}/manual/`));
		expect(uploadFilename(`upload:${filename}`)).toBe(filename);
		expect(await readUpload(filename)).toEqual(Buffer.from("image"));
		await deleteUpload(filename);
		expect(await readUpload(filename)).toBeNull();
	});

	it("reads local indexed artwork and cached person photos when present on disk", async () => {
		dataPath = await mkdtemp(join(tmpdir(), "flixer-data-"));
		process.env.DATA_PATH = dataPath;
		const posterPath = join(dataPath, "cache", "library", "poster.webp");
		await mkdir(join(dataPath, "cache", "library"), { recursive: true });
		await writeFile(posterPath, Buffer.from("webp-bytes"));

		await expect(readLocalImage(posterPath)).resolves.toEqual({ data: Buffer.from("webp-bytes"), mime: "image/webp" });
		await expect(readLocalImage("cache/library/poster.webp")).resolves.toEqual({ data: Buffer.from("webp-bytes"), mime: "image/webp" });
		await expect(readLocalImage(join(dataPath, "cache", "library", "missing.png"))).resolves.toBeNull();
		await expect(readLocalImage(join(dataPath, "cache", "library", "notes.txt"))).resolves.toBeNull();
		await expect(readLocalImage(join(dataPath, "cache", "library"))).resolves.toBeNull();

		const personId = "01234567-89ab-4def-8123-456789abcdef";
		await mkdir(join(dataPath, "cache", "providers", "people"), { recursive: true });
		await writeFile(join(dataPath, "cache", "providers", "people", `${personId}.jpg`), Buffer.from("person-jpg"));

		await expect(readLocalPersonImage(personId)).resolves.toEqual({ data: Buffer.from("person-jpg"), mime: "image/jpeg" });
		await expect(readLocalPersonImage("not-a-uuid")).resolves.toBeNull();
	});
});
