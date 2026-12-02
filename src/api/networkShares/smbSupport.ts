import { release } from "node:os";
import type { NetworkShareProtocol } from "../../entities/networkShare.entity.js";

export interface NetworkShareSupport {
	/** Whether SMB shares can be mounted in this environment. */
	supported: boolean;
	smb: boolean;
	nfs: boolean;
	webdav: boolean;
	s3: boolean;
	protocols: NetworkShareProtocol[];
}

/**
 * Whether this API can mount SMB shares itself. Inside a container `process.platform` is always "linux", so the host is
 * recognised by its kernel: Docker Desktop on macOS and Windows runs containers in a VM whose kernel is "linuxkit" (or
 * "WSL2"), and that cannot provide the mount propagation share mounting needs. SMB_MOUNT_SUPPORTED=true/false overrides.
 */
export function smbMountSupported(kernel: string = release(), override: string | undefined = process.env.SMB_MOUNT_SUPPORTED): boolean {

	const forced = override?.trim().toLowerCase();
	if (forced === "true" || forced === "1") {
		return true;
	}
	if (forced === "false" || forced === "0") {
		return false;
	}
	return !/linuxkit|wsl2|microsoft|docker-desktop/i.test(kernel);

}

/**
 * Per-protocol mount support for this server: SMB depends on smbMountSupported(), while NFS, WebDAV, and S3
 * are supported on Linux hosts.
 */
export function networkShareSupport(
	kernel: string = release(),
	override: string | undefined = process.env.SMB_MOUNT_SUPPORTED,
	platform: NodeJS.Platform = process.platform,
): NetworkShareSupport {

	const smb = smbMountSupported(kernel, override);
	const linux = platform === "linux";
	const nfs = linux;
	const webdav = linux;
	const s3 = linux;
	const protocols: NetworkShareProtocol[] = [
		...(smb ? (["smb"] as const) : []),
		...(nfs ? (["nfs"] as const) : []),
		...(webdav ? (["webdav"] as const) : []),
		...(s3 ? (["s3"] as const) : []),
	];
	return { supported: smb, smb, nfs, webdav, s3, protocols };

}
