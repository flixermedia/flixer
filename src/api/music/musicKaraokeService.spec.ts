import { BadRequest, NotFound, ServiceUnavailable } from "@tsed/exceptions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppConfig, setAppConfig } from "../../config/store/appConfig.js";
import { MusicKaraokeService } from "./musicKaraokeService.js";

describe("MusicKaraokeService", () => {
	const originalSecret = process.env.APP_SECRET;
	const originalUrl = process.env.FLIXER_AI_URL;

	afterEach(() => {
		if (originalSecret === undefined) delete process.env.APP_SECRET;
		else process.env.APP_SECRET = originalSecret;
		if (originalUrl === undefined) delete process.env.FLIXER_AI_URL;
		else process.env.FLIXER_AI_URL = originalUrl;
		vi.unstubAllGlobals();
		setAppConfig(undefined);
	});

	function configureAi() {
		process.env.APP_SECRET = "a-very-long-test-secret-with-32-plus-bytes";
		process.env.FLIXER_AI_URL = "http://ai:8094";
		setAppConfig(new AppConfig(null));
	}

	it("prepares karaoke separation via flixer-ai with internal token", async () => {
		configureAi();
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({
			itemId: "track-1",
			status: "processing",
			progress: 5,
			error: null,
			model: "UVR-MDX-NET-Inst_HQ_3.onnx",
		}), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const service = new MusicKaraokeService();
		const result = await service.prepare("track-1");
		expect(result.status).toBe("processing");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
		expect(url.toString()).toBe("http://ai:8094/v1/karaoke/separate");
		expect((init.headers as Record<string, string>)["x-flixer-internal-token"]).toBe(process.env.APP_SECRET);
	});

	it("forwards Range header when streaming stems and maps 404 to NotFound", async () => {
		configureAi();
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(new Response("stem-bytes", { status: 206 }))
			.mockResolvedValueOnce(new Response("missing", { status: 404 }));
		vi.stubGlobal("fetch", fetchMock);

		const service = new MusicKaraokeService();
		const res = await service.openStemStream("track-1", "vocals", "bytes=0-9");
		expect(res.status).toBe(206);
		const [, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
		expect((init.headers as Record<string, string>).range).toBe("bytes=0-9");

		await expect(service.openStemStream("track-1", "vocals")).rejects.toBeInstanceOf(NotFound);
		await expect(service.openStemStream("track-1", "drums")).rejects.toBeInstanceOf(BadRequest);
	});

	it("throws ServiceUnavailable when AI secret is missing", async () => {
		delete process.env.APP_SECRET;
		setAppConfig(new AppConfig(null));
		const service = new MusicKaraokeService();
		await expect(service.status("track-1")).rejects.toBeInstanceOf(ServiceUnavailable);
	});
});
