import { describe, expect, it, vi } from "vitest";
import type { DataSource, EntityManager } from "typeorm";
import { runInRlsScope, runWithoutRls, wrapRlsDataSource } from "./rlsContext.js";

describe("wrapRlsDataSource and runWithoutRls", () => {
	it("delegates repository, query, and transaction calls to the active RLS EntityManager", async () => {
		const rawRepo = { kind: "raw" };
		const rlsRepoObj = { kind: "rls" };
		const rawDs = {
			manager: { kind: "raw-manager" },
			getRepository: vi.fn(() => rawRepo),
			query: vi.fn(async () => ["raw"]),
		} as unknown as DataSource;
		const rlsMgr = {
			kind: "rls-manager",
			getRepository: vi.fn(() => rlsRepoObj),
			query: vi.fn(async () => ["rls"]),
		} as unknown as EntityManager;

		const wrapped = wrapRlsDataSource(rawDs);
		expect(wrapped.getRepository("User" as never)).toBe(rawRepo);

		await runInRlsScope(rlsMgr, async () => {
			expect(wrapped.getRepository("User" as never)).toBe(rlsRepoObj);
			expect(await wrapped.query("SELECT 1")).toEqual(["rls"]);
			expect(wrapped.manager).toBe(rlsMgr);

			await runWithoutRls(async () => {
				expect(wrapped.getRepository("User" as never)).toBe(rawRepo);
				expect(await wrapped.query("SELECT 1")).toEqual(["raw"]);
				expect(wrapped.manager).toBe(rawDs.manager);
			});

			expect(wrapped.getRepository("User" as never)).toBe(rlsRepoObj);
		});
	});
});
