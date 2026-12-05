import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanupOrphanedMounts, mountArgsFor, rcloneConfigFor, type MountTarget } from "./shareMounter.js";

describe("network share mount configuration", () => {
	const base: MountTarget = {
		id: "share-id",
		protocol: "webdav",
		host: "https://dav.example.test",
		share: "media",
		username: "reader",
		domain: null,
		region: null,
		password: "secret-value",
		readOnly: true,
	};

	it("mounts NFS exports read-only", () => {
		const command = mountArgsFor({ ...base, protocol: "nfs", host: "nas.local", share: "/exports/media" }, "/data/mounts/share-id");
		expect(command).toEqual({ command: "mount", args: ["-t", "nfs", "-o", "ro,nosuid,nodev", "nas.local:/exports/media", "/data/mounts/share-id"] });
	});

	it("mounts WebDAV and S3 through read-only rclone FUSE", () => {
		expect(mountArgsFor(base, "/data/mounts/share-id").args).toContain("--read-only");
		expect(mountArgsFor({ ...base, protocol: "s3", share: "bucket/prefix", region: "us-east-1" }, "/data/mounts/share-id").args).toContain("--read-only");
	});

	it("keeps remote credentials out of mount arguments and obscures rclone passwords", () => {
		const args = mountArgsFor(base, "/data/mounts/share-id").args.join(" ");
		const config = rcloneConfigFor(base);
		expect(args).not.toContain(base.password!);
		expect(config).toContain("type = webdav");
		expect(config).toContain("pass = ");
		expect(config).not.toContain(base.password!);
	});

	it("preserves SMB read/write mount selection", () => {
		const command = mountArgsFor({ ...base, protocol: "smb", host: "nas.local", share: "Media", readOnly: false }, "/data/mounts/share-id");
		expect(command.args.join(",")).toContain("rw");
		expect(command.env).toEqual({ PASSWD: base.password });
	});
});

describe("cleanupOrphanedMounts", () => {
	it("unmounts orphaned mounts first, removes empty orphaned folders, and never removes folders with data or active/mounted folders", async () => {
		const baseDir = await mkdtemp(join(tmpdir(), "flixer-mounts-test-"));
		try {
			const activeDir = join(baseDir, "active-share");
			const orphanEmptyDir = join(baseDir, "orphan-empty");
			const orphanMountedDir = join(baseDir, "orphan-mounted");
			const orphanBusyDir = join(baseDir, "orphan-busy");
			const orphanDataDir = join(baseDir, "orphan-with-data");
			await Promise.all([
				mkdir(activeDir),
				mkdir(orphanEmptyDir),
				mkdir(orphanMountedDir),
				mkdir(orphanBusyDir),
				mkdir(orphanDataDir),
			]);
			await writeFile(join(orphanDataDir, "important.txt"), "keep me");

			const mounted = new Set([activeDir, orphanMountedDir, orphanBusyDir]);
			const unmountFn = vi.fn(async (dir: string) => {
				if (dir === orphanBusyDir) {
					throw new Error("target is busy");
				}
				mounted.delete(dir);
			});

			await cleanupOrphanedMounts(new Set(["active-share"]), {
				baseDir,
				isMountedFn: async (dir) => mounted.has(dir),
				unmountFn,
			});

			expect(unmountFn).toHaveBeenCalledWith(orphanMountedDir);
			expect(unmountFn).toHaveBeenCalledWith(orphanBusyDir);
			expect(unmountFn).not.toHaveBeenCalledWith(activeDir);
			expect(existsSync(activeDir)).toBe(true);
			expect(existsSync(orphanEmptyDir)).toBe(false);
			expect(existsSync(orphanMountedDir)).toBe(false);
			expect(existsSync(orphanBusyDir)).toBe(true);
			expect(existsSync(join(orphanDataDir, "important.txt"))).toBe(true);
		} finally {
			await rm(baseDir, { recursive: true, force: true });
		}
	});
});
