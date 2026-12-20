import { afterEach, describe, expect, it, vi } from "vitest";
import { appConfig } from "../../config/store/appConfig.js";
import { CompanionStatusService } from "./companionStatusService.js";

describe("CompanionStatusService", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reports ai and fetcher availability from /healthz probes", async () => {
		vi.spyOn(appConfig(), "get").mockImplementation((key) => {
			if (key === "aiUrl") return "http://127.0.0.1:8094";
			if (key === "fetcherUrl") return "http://127.0.0.1:8099";
			return undefined as never;
		});

		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("8094")) return new Response("ok", { status: 200 });
			throw new Error("ECONNREFUSED");
		});

		const service = new CompanionStatusService();
		const res = await service.getAvailability(true);
		expect(res).toEqual({ ai: true, fetcher: false });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
