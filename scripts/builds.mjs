import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPOS = ["flixer", "flixer-web", "flixer-streamer", "flixer-indexer", "flixer-fetcher", "flixer-logger", "flixer-updater", "flixer-ai"];

function parseArgs(argv) {
	let watch = false;
	let dev = false;
	let intervalSeconds = 15;
	let branchOverride;
	let workflowOverride;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--watch" || arg === "-w") {
			watch = true;
		} else if (arg === "--dev" || arg === "-d") {
			dev = true;
		} else if (arg === "--main") {
			dev = false;
		} else if (arg === "--interval" && argv[i + 1]) {
			const parsed = Number(argv[++i]);
			if (Number.isFinite(parsed) && parsed >= 3) {
				intervalSeconds = parsed;
			}
		} else if (arg === "--branch" && argv[i + 1]) {
			branchOverride = argv[++i];
		} else if (arg === "--workflow" && argv[i + 1]) {
			workflowOverride = argv[++i];
		}
	}

	const branch = branchOverride ?? (dev ? "dev" : "main");
	const workflow = workflowOverride ?? (dev ? "dev-build.yml" : "release.yml");

	return { watch, intervalSeconds, branch, workflow };
}

async function fetchLatestRun(repo, branch, workflow) {
	try {
		const { stdout } = await execFileAsync("gh", ["run", "list", "-R", `flixermedia/${repo}`, "--branch", branch, "--workflow", workflow, "--limit", "1", "--json", "databaseId,status,conclusion,headSha,createdAt,url"]);
		const runs = JSON.parse(stdout);
		if (!Array.isArray(runs) || runs.length === 0) {
			return { repo, status: "missing", conclusion: "-", sha: "-", url: "" };
		}
		const run = runs[0];
		return {
			repo,
			status: run.status || "unknown",
			conclusion: run.conclusion || "-",
			sha: typeof run.headSha === "string" ? run.headSha.slice(0, 7) : "-",
			url: run.url || "",
		};
	} catch (error) {
		return {
			repo,
			status: "error",
			conclusion: error instanceof Error ? error.message.split("\n")[0] : "failed",
			sha: "-",
			url: "",
		};
	}
}

function render(results) {
	const pad = (value, width) => String(value).padEnd(width, " ");
	console.log(`${pad("REPO", 18)} ${pad("SHA", 9)} ${pad("STATUS", 13)} ${pad("RESULT", 10)} URL`);
	console.log("-".repeat(90));
	for (const item of results) {
		console.log(`${pad(item.repo, 18)} ${pad(item.sha, 9)} ${pad(item.status, 13)} ${pad(item.conclusion, 10)} ${item.url}`);
	}
}

async function main() {
	const { watch, intervalSeconds, branch, workflow } = parseArgs(process.argv.slice(2));
	let iteration = 0;
	while (true) {
		const results = await Promise.all(REPOS.map((repo) => fetchLatestRun(repo, branch, workflow)));
		if (iteration > 0) {
			console.log(`\n[${new Date().toISOString()}] Refreshing ${branch} (${workflow})...`);
		}
		render(results);

		const pending = results.some((item) => item.status === "queued" || item.status === "in_progress" || item.status === "waiting" || item.status === "pending");
		const failed = results.some((item) => item.status === "error" || (item.status === "completed" && item.conclusion !== "success"));

		if (!watch || !pending) {
			if (failed) {
				process.exitCode = 1;
			}
			return;
		}
		iteration += 1;
		await new Promise((resolve) => setTimeout(resolve, intervalSeconds * 1000));
	}
}

await main();
