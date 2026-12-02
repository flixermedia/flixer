import { describe, expect, it } from "vitest";
import { verifyProviderKey } from "./verifyProviderKey.js";

describe("verifyProviderKey", () => {
	it("allows empty keys for optional-key providers like lrclib and theintrodb", async () => {
		expect(await verifyProviderKey({ providerId: "lrclib" })).toEqual({ ok: true });
		expect(await verifyProviderKey({ providerId: "theintrodb" })).toEqual({ ok: true });
		expect((await verifyProviderKey({ providerId: "tmdb" })).ok).toBe(false);
	});

	it("verifies TMDb keys against the configuration endpoint", async () => {
		const okFetch = (async () => new Response(JSON.stringify({ images: {} }), { status: 200 })) as typeof fetch;
		const badFetch = (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch;

		expect(await verifyProviderKey({ providerId: "tmdb", apiKey: "good" }, okFetch)).toEqual({ ok: true });
		expect(await verifyProviderKey({ providerId: "tmdb", apiKey: "bad" }, badFetch)).toEqual({ ok: false, message: "Invalid TMDb API key." });
	});

	it("verifies OpenSubtitles API key and optional username/password login", async () => {
		const okFetch = (async () => new Response(JSON.stringify({ token: "jwt" }), { status: 200 })) as typeof fetch;
		const badLogin = (async () => new Response("Unauthorized", { status: 401 })) as typeof fetch;

		expect(await verifyProviderKey({ providerId: "opensubtitles", apiKey: "k", username: "u", password: "p" }, okFetch)).toEqual({ ok: true });
		expect(await verifyProviderKey({ providerId: "opensubtitles", apiKey: "k", username: "u", password: "bad" }, badLogin)).toEqual({
			ok: false,
			message: "Invalid OpenSubtitles username or password.",
		});
	});
});
