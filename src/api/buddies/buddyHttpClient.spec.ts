import { describe, expect, it } from "vitest";
import { assertAllowedBuddyAddresses, isPublicUnicastAddress } from "./buddyHttpClient.js";

describe("buddyHttpClient SSRF protection", () => {
	it("allows public unicast IPv4 and IPv6 addresses", () => {
		expect(isPublicUnicastAddress("93.184.216.34")).toBe(true);
		expect(isPublicUnicastAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
		expect(() => assertAllowedBuddyAddresses([{ address: "93.184.216.34" }], false)).not.toThrow();
	});

	it("rejects loopback, RFC1918 private, link-local, and metadata addresses by default", () => {
		for (const addr of ["127.0.0.1", "10.0.0.5", "172.16.0.10", "192.168.1.1", "169.254.169.254", "::1", "fc00::1"]) {
			expect(isPublicUnicastAddress(addr)).toBe(false);
			expect(() => assertAllowedBuddyAddresses([{ address: addr }], false)).toThrow(/non-public/i);
		}
		expect(() => assertAllowedBuddyAddresses([], false)).toThrow(/did not resolve/i);
	});

	it("allows private addresses only when allowPrivateNetworks is explicitly true", () => {
		expect(() => assertAllowedBuddyAddresses([{ address: "127.0.0.1" }], true)).not.toThrow();
		expect(() => assertAllowedBuddyAddresses([{ address: "192.168.1.50" }], true)).not.toThrow();
	});
});
