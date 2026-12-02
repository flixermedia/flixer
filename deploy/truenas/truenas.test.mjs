import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("TrueNAS SCALE docker-compose.yml is valid, self-contained, and uses dataset paths", () => {
	const composeText = readFileSync(join(root, "deploy/truenas/docker-compose.yml"), "utf8");
	const compose = loadYaml(composeText);

	const requiredServices = ["data-init", "nginx-config-init", "logger-cert-init", "logger", "api", "streamer", "indexer", "ai", "turn", "postgres", "redis", "meilisearch", "web", "flixer-updater", "proxy"];
	for (const svc of requiredServices) {
		assert.ok(compose.services?.[svc], `Missing service: ${svc}`);
	}

	// Must not contain relative ./ bind mounts so "Install via YAML" works in TrueNAS SCALE UI.
	for (const [name, svc] of Object.entries(compose.services)) {
		for (const vol of svc.volumes ?? []) {
			if (typeof vol === "string") {
				assert.ok(!vol.startsWith("./"), `Service ${name} has relative bind mount: ${vol}`);
			}
		}
	}

	const dataInitCmd = compose.services["data-init"].command.join("\n");
	assert.match(dataInitCmd, /chown 70:70 "\$\$DATA_ROOT\/database"/);
	assert.match(dataInitCmd, /chown -R 1000:1000/);

	assert.match(composeText, /\/mnt\/tank\/apps\/flixer/);
	assert.match(composeText, /\/mnt\/tank\/media/);
	assert.ok("flixer-secrets" in (compose.volumes ?? {}), "Missing flixer-secrets volume");
});
