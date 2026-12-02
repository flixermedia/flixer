import { describe, expect, it } from "vitest";
import { mountBaseDir } from "./shareMounter.js";
import { networkShareSupport, smbMountSupported } from "./smbSupport.js";

describe("smbMountSupported", () => {
	it("is supported on a normal Linux host", () => {
		expect(smbMountSupported("6.8.0-45-generic", undefined)).toBe(true);
	});

	it("is not supported on Docker Desktop (macOS, Windows) or WSL2", () => {
		expect(smbMountSupported("7.0.14-linuxkit", undefined)).toBe(false);
		expect(smbMountSupported("5.15.153.1-microsoft-standard-WSL2", undefined)).toBe(false);
	});

	it("can be overridden", () => {
		expect(smbMountSupported("7.0.14-linuxkit", "true")).toBe(true);
		expect(smbMountSupported("6.8.0-generic", "false")).toBe(false);
	});
});

describe("networkShareSupport", () => {
	it("enables all protocols on a normal Linux host", () => {
		expect(networkShareSupport("6.8.0-45-generic", undefined, "linux")).toEqual({
			supported: true,
			smb: true,
			nfs: true,
			webdav: true,
			s3: true,
			protocols: ["smb", "nfs", "webdav", "s3"],
		});
	});

	it("omits SMB on Docker Desktop / WSL2 while keeping Linux network storage protocols", () => {
		expect(networkShareSupport("7.0.14-linuxkit", undefined, "linux")).toEqual({
			supported: false,
			smb: false,
			nfs: true,
			webdav: true,
			s3: true,
			protocols: ["nfs", "webdav", "s3"],
		});
	});

	it("only enables SMB on macOS and Windows native hosts", () => {
		expect(networkShareSupport("23.5.0", undefined, "darwin")).toEqual({
			supported: true,
			smb: true,
			nfs: false,
			webdav: false,
			s3: false,
			protocols: ["smb"],
		});
		expect(networkShareSupport("10.0.22631", undefined, "win32")).toEqual({
			supported: true,
			smb: true,
			nfs: false,
			webdav: false,
			s3: false,
			protocols: ["smb"],
		});
	});
});

describe("mountBaseDir", () => {
	it("stores SMB mounts under DATA_PATH/mounts", () => {
		const originalDataPath = process.env.DATA_PATH;
		const originalMountDir = process.env.SMB_MOUNT_DIR;
		process.env.DATA_PATH = "/tmp/flixer-data";
		process.env.SMB_MOUNT_DIR = "/legacy/mounts";
		try {
			expect(mountBaseDir()).toBe("/tmp/flixer-data/mounts");
		} finally {
			if (originalDataPath === undefined) delete process.env.DATA_PATH;
			else process.env.DATA_PATH = originalDataPath;
			if (originalMountDir === undefined) delete process.env.SMB_MOUNT_DIR;
			else process.env.SMB_MOUNT_DIR = originalMountDir;
		}
	});
});
