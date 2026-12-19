import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("baremetal nginx.conf routes API, streamer, and static web on localhost", () => {
	const nginxConf = readFileSync(join(root, "deploy/baremetal/nginx.conf"), "utf8");
	assert.match(nginxConf, /server 127\.0\.0\.1:8081;/);
	assert.match(nginxConf, /server 127\.0\.0\.1:8091;/);
	assert.match(nginxConf, /root \/usr\/share\/flixer\/web;/);
	assert.match(nginxConf, /try_files \$uri \$uri\/ \/index\.html;/);
	assert.match(nginxConf, /\/var\/lib\/flixer\/nginx\/maintenance\.on/);
});

test("baremetal install.sh supports --help, --dry-run, --with-ai, and --update", () => {
	const temp = mkdtempSync(join(tmpdir(), "flixer-baremetal-test-"));
	try {
		const bin = join(temp, "bin");
		mkdirSync(bin);
		const log = join(temp, "calls.log");
		for (const tool of ["apt-get", "curl", "openssl", "psql", "nginx", "systemctl"]) {
			writeFileSync(
				join(bin, tool),
				`#!/bin/bash
printf '${tool} %s\\n' "$*" >> "$TEST_LOG"
exit 0
`,
			);
			chmodSync(join(bin, tool), 0o755);
		}
		writeFileSync(join(bin, "dpkg"), '#!/bin/bash\n[ "$1" = "--print-architecture" ] && echo amd64 && exit 0\nexit 1\n');
		chmodSync(join(bin, "dpkg"), 0o755);

		const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_LOG: log };
		const run = (args) => spawnSync("bash", [join(root, "deploy/baremetal/install.sh"), ...args], { encoding: "utf8", env });

		const help = run(["--help"]);
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /--with-ai/);
		assert.match(help.stdout, /--update/);

		const dry = run(["--yes", "--dry-run", "--no-start"]);
		assert.equal(dry.status, 0, dry.stderr);
		assert.match(dry.stdout, /\[dry-run\] .*apt-get -o Dpkg::Options::=--force-unsafe-io install -y flixer flixer-web flixer-streamer flixer-indexer flixer-logger flixer-updater flixer-ai flixer-fetcher/);

		const noAi = run(["--yes", "--dry-run", "--no-ai", "--no-fetcher", "--no-start"]);
		assert.equal(noAi.status, 0, noAi.stderr);
		assert.match(noAi.stdout, /\[dry-run\] .*apt-get -o Dpkg::Options::=--force-unsafe-io install -y flixer flixer-web flixer-streamer flixer-indexer flixer-logger flixer-updater\n/);

		const upd = run(["--yes", "--dry-run", "--update"]);
		assert.equal(upd.status, 0, upd.stderr);
		assert.match(upd.stdout, /--only-upgrade flixer flixer-web flixer-streamer flixer-indexer flixer-logger flixer-updater/);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
