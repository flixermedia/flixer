const envOrigins = (process.env.CORS_ORIGINS ?? "")
	.split(",")
	.map((origin) => origin.trim())
	.filter(Boolean);

const publicOrigin = (() => {
	const raw = process.env.PUBLIC_URL?.trim();
	if (!raw) return null;
	try {
		return new URL(raw).origin;
	} catch {
		return null;
	}
})();

const devOrigins: Array<string | RegExp> =
	process.env.NODE_ENV === "production"
		? []
		: [/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

export const CORS_ORIGINS: ReadonlyArray<string | RegExp> = [
	...new Set([...(publicOrigin ? [publicOrigin] : []), ...envOrigins, "ionic://localhost", "capacitor://localhost"]),
	...devOrigins,
];

export const CORS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
