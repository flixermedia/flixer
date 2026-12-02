export interface ProviderVerifyInput {
	providerId: string;
	apiKey?: string;
	username?: string;
	password?: string;
}

export interface ProviderVerifyResult {
	ok: boolean;
	message?: string;
}

type FetchFn = typeof fetch;

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
	try {
		return (await response.json()) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** Probes the provider's API with the supplied credentials so invalid keys are caught before saving. */
export async function verifyProviderKey(input: ProviderVerifyInput, fetchImpl: FetchFn = fetch): Promise<ProviderVerifyResult> {
	const id = input.providerId.trim().toLowerCase();
	const apiKey = (input.apiKey ?? "").trim();

	if (!apiKey) {
		if (id === "lrclib" || id === "theintrodb") {
			return { ok: true };
		}
		return { ok: false, message: "An API key is required." };
	}

	const signal = AbortSignal.timeout(6000);
	try {
		switch (id) {
			case "tmdb": {
				const res = await fetchImpl(`https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(apiKey)}`, { signal });
				if (res.ok) return { ok: true };
				return { ok: false, message: res.status === 401 ? "Invalid TMDb API key." : `TMDb returned HTTP ${res.status}.` };
			}
			case "tvdb": {
				const res = await fetchImpl("https://api4.thetvdb.com/v4/login", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ apikey: apiKey }),
					signal,
				});
				if (res.ok) return { ok: true };
				return { ok: false, message: res.status === 401 ? "Invalid TVDB API key." : `TVDB returned HTTP ${res.status}.` };
			}
			case "omdb": {
				const res = await fetchImpl(`https://www.omdbapi.com/?apikey=${encodeURIComponent(apiKey)}&i=tt0111161`, { signal });
				const data = await readJson(res);
				if (res.ok && data?.Response !== "False") return { ok: true };
				return { ok: false, message: typeof data?.Error === "string" ? data.Error : `OMDb returned HTTP ${res.status}.` };
			}
			case "fanart": {
				const res = await fetchImpl(`https://webservice.fanart.tv/v3/movies/550?api_key=${encodeURIComponent(apiKey)}`, { signal });
				if (res.ok) return { ok: true };
				return { ok: false, message: res.status === 401 || res.status === 403 ? "Invalid Fanart.tv API key." : `Fanart.tv returned HTTP ${res.status}.` };
			}
			case "audiodb": {
				const res = await fetchImpl(`https://www.theaudiodb.com/api/v1/json/${encodeURIComponent(apiKey)}/search.php?s=coldplay`, { signal });
				const data = await readJson(res);
				if (res.ok && data !== null) return { ok: true };
				return { ok: false, message: res.status === 401 || res.status === 403 || res.status === 404 ? "Invalid TheAudioDB API key." : `TheAudioDB returned HTTP ${res.status}.` };
			}
			case "discogs": {
				const res = await fetchImpl("https://api.discogs.com/oauth/identity", {
					headers: { Authorization: `Discogs token=${apiKey}`, "User-Agent": "Flixer/1.0" },
					signal,
				});
				if (res.ok) return { ok: true };
				return { ok: false, message: res.status === 401 ? "Invalid Discogs personal access token." : `Discogs returned HTTP ${res.status}.` };
			}
			case "opensubtitles": {
				const headers = { "Api-Key": apiKey, "User-Agent": "Flixer v1.0", "Content-Type": "application/json", Accept: "application/json" };
				if (input.username?.trim() && input.password) {
					const res = await fetchImpl("https://api.opensubtitles.com/api/v1/login", {
						method: "POST",
						headers,
						body: JSON.stringify({ username: input.username.trim(), password: input.password }),
						signal,
					});
					if (res.ok) return { ok: true };
					if (res.status === 401) return { ok: false, message: "Invalid OpenSubtitles username or password." };
					if (res.status === 403) return { ok: false, message: "Invalid OpenSubtitles API key." };
					return { ok: false, message: `OpenSubtitles returned HTTP ${res.status}.` };
				}
				const res = await fetchImpl("https://api.opensubtitles.com/api/v1/infos/languages", { headers, signal });
				if (res.ok) return { ok: true };
				return { ok: false, message: res.status === 401 || res.status === 403 ? "Invalid OpenSubtitles API key." : `OpenSubtitles returned HTTP ${res.status}.` };
			}
			case "anidb":
			case "lrclib":
			case "theintrodb":
				return apiKey.length >= 2 ? { ok: true } : { ok: false, message: "Key is too short." };
			default:
				return { ok: false, message: "Unknown provider." };
		}
	} catch (error: unknown) {
		const msg = error instanceof Error ? error.message : String(error);
		return { ok: false, message: `Could not reach provider: ${msg}` };
	}
}
