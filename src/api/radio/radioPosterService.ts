import { Injectable } from "@tsed/di";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataPath } from "../../config/dataPath.js";

interface PastelPalette {
	bg1: string;
	bg2: string;
	accent: string;
	ink: string;
}

const PALETTES: PastelPalette[] = [
	{ bg1: "#FADADD", bg2: "#D8E2DC", accent: "#F4A261", ink: "#2D2A32" },
	{ bg1: "#D8F3DC", bg2: "#CDEAC0", accent: "#74C69D", ink: "#1B4332" },
	{ bg1: "#E0C3FC", bg2: "#8EC5FC", accent: "#F7B2BD", ink: "#2B2D42" },
	{ bg1: "#FDE2E4", bg2: "#E2ECE9", accent: "#BEE1E6", ink: "#3D405B" },
	{ bg1: "#FFF1E6", bg2: "#EDDCD2", accent: "#CB997E", ink: "#3F3733" },
	{ bg1: "#D0F4DE", bg2: "#A9DEF9", accent: "#FCF6BD", ink: "#1D3557" },
	{ bg1: "#F3D5DE", bg2: "#E4C1F9", accent: "#A9DEF9", ink: "#2B2D42" },
];

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function genreIconPaths(genres: string[]): string {
	const joined = genres.join(" ").toLowerCase();
	if (joined.includes("country") || joined.includes("folk") || joined.includes("acoustic")) {
		// Acoustic guitar / strings motif
		return `<circle cx="256" cy="240" r="64" fill="none" stroke="currentColor" stroke-width="10"/>
			<circle cx="256" cy="240" r="22" fill="currentColor" opacity="0.25"/>
			<path d="M256 105v71M240 112h32M240 132h32" stroke="currentColor" stroke-width="9" stroke-linecap="round"/>`;
	}
	if (joined.includes("rock") || joined.includes("metal") || joined.includes("punk")) {
		// Lightning / energy motif
		return `<path d="M276 115L205 225h56l-18 85 75-115h-56l14-80z" fill="currentColor" opacity="0.85"/>`;
	}
	if (joined.includes("electronic") || joined.includes("synth") || joined.includes("dance") || joined.includes("house") || joined.includes("edm")) {
		// Equalizer / waveform bars
		return `<rect x="176" y="195" width="20" height="80" rx="10" fill="currentColor" opacity="0.75"/>
			<rect x="212" y="150" width="20" height="125" rx="10" fill="currentColor" opacity="0.9"/>
			<rect x="248" y="125" width="20" height="150" rx="10" fill="currentColor"/>
			<rect x="284" y="165" width="20" height="110" rx="10" fill="currentColor" opacity="0.85"/>
			<rect x="320" y="205" width="20" height="70" rx="10" fill="currentColor" opacity="0.7"/>`;
	}
	if (joined.includes("jazz") || joined.includes("soul") || joined.includes("r&b") || joined.includes("blues") || joined.includes("disco")) {
		// Vinyl record motif
		return `<circle cx="256" cy="205" r="82" fill="none" stroke="currentColor" stroke-width="12"/>
			<circle cx="256" cy="205" r="52" fill="none" stroke="currentColor" stroke-width="4" opacity="0.5"/>
			<circle cx="256" cy="205" r="18" fill="currentColor"/>`;
	}
	if (joined.includes("chill") || joined.includes("ambient") || joined.includes("lo-fi") || joined.includes("lofi")) {
		// Headphones motif
		return `<path d="M176 230v-24a80 80 0 0 1 160 0v24" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round"/>
			<rect x="164" y="218" width="28" height="58" rx="14" fill="currentColor"/>
			<rect x="320" y="218" width="28" height="58" rx="14" fill="currentColor"/>`;
	}
	// Default radio broadcast waves
	return `<circle cx="256" cy="220" r="18" fill="currentColor"/>
		<path d="M210 266a65 65 0 0 1 0-92M302 174a65 65 0 0 1 0 92" fill="none" stroke="currentColor" stroke-width="10" stroke-linecap="round"/>
		<path d="M178 298a110 110 0 0 1 0-156M334 142a110 110 0 0 1 0 156" fill="none" stroke="currentColor" stroke-width="10" stroke-linecap="round" opacity="0.7"/>`;
}

/** Manages custom station posters and generates modern multitone pastel SVG posters with genre iconography. */
@Injectable()
export class RadioPosterService {

	private posterDir(): string {
		return dataPath("radio", "posters");
	}

	async saveCustomPoster(stationId: string, data: Buffer, ext: string): Promise<string> {
		const dir = this.posterDir();
		await mkdir(dir, { recursive: true });
		const safeExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
		const fileName = `${stationId}.${safeExt}`;
		await writeFile(join(dir, fileName), data);
		return fileName;
	}

	async deleteCustomPoster(posterPath: string | null): Promise<void> {
		if (!posterPath) return;
		await unlink(join(this.posterDir(), posterPath)).catch(() => undefined);
	}

	async readCustomPoster(posterPath: string | null): Promise<{ buffer: Buffer; contentType: string } | null> {
		if (!posterPath) return null;
		const full = join(this.posterDir(), posterPath);
		try {
			await access(full);
			const buffer = await readFile(full);
			const ext = posterPath.split(".").pop()?.toLowerCase();
			const contentType =
				ext === "jpg" || ext === "jpeg"
					? "image/jpeg"
					: ext === "webp"
						? "image/webp"
						: ext === "svg"
							? "image/svg+xml"
							: "image/png";
			return { buffer, contentType };
		} catch {
			return null;
		}
	}

	generatePastelSvg(station: { id: string; name: string; genres: string[] }): string {
		const seed = createHash("sha256").update(`${station.id}:${station.genres.join(",")}`).digest();
		const palette = PALETTES[seed[0] % PALETTES.length];
		const subtitle = station.genres.length > 0 ? station.genres.slice(0, 2).join(" • ") : "LIVE RADIO";
		const icon = genreIconPaths(station.genres);

		return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.bg1}"/>
      <stop offset="100%" stop-color="${palette.bg2}"/>
    </linearGradient>
    <radialGradient id="blob" cx="75%" cy="22%" r="55%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="0.65"/>
      <stop offset="100%" stop-color="${palette.accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#blob)"/>
  <g color="${palette.ink}">
    ${icon}
  </g>
  <text x="40" y="405" font-family="system-ui, -apple-system, sans-serif" font-size="36" font-weight="700" fill="${palette.ink}">${escapeXml(station.name.slice(0, 24))}</text>
  <text x="40" y="446" font-family="system-ui, -apple-system, sans-serif" font-size="20" font-weight="600" letter-spacing="1.5" fill="${palette.ink}" opacity="0.7">${escapeXml(subtitle.toUpperCase().slice(0, 32))}</text>
</svg>`;
	}
}
