import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const templatesDir = join(root, "deploy/unraid/templates");

test("Unraid CA XML templates are valid v2 templates with unique Config targets", () => {
	const files = readdirSync(templatesDir).filter((f) => f.endsWith(".xml"));
	assert.ok(files.length >= 6, "Expected at least 6 Unraid CA XML templates");

	const expectedNames = ["flixer-api", "flixer-web", "flixer-streamer", "flixer-indexer", "flixer-logger", "flixer-proxy", "flixer-ai"];
	for (const name of expectedNames) {
		assert.ok(files.includes(`${name}.xml`), `Missing template ${name}.xml`);
	}

	for (const file of files) {
		const xml = readFileSync(join(templatesDir, file), "utf8");
		assert.match(xml, /<Container version="2">/, `${file} must declare <Container version="2">`);
		assert.match(xml, /<\/Container>\s*$/, `${file} must close </Container>`);
		assert.match(xml, /<Name>flixer-[a-z]+<\/Name>/, `${file} must have a valid <Name>`);
		assert.match(xml, /<Repository>[^<]+<\/Repository>/, `${file} must have a <Repository>`);
		assert.match(xml, /<Network>flixer<\/Network>/, `${file} must use the flixer network`);
		assert.match(xml, /<Icon>https:\/\/raw\.githubusercontent\.com\/flixermedia\/flixer\//, `${file} must set <Icon>`);

		const targets = [...xml.matchAll(/<Config\b[^>]*\bTarget="([^"]+)"/g)].map((m) => m[1]);
		assert.equal(new Set(targets).size, targets.length, `${file} has duplicate <Config> Target attributes`);

		if (file !== "flixer-proxy.xml" && file !== "flixer-web.xml") {
			assert.ok(xml.includes("/mnt/user/appdata/flixer"), `${file} should default AppData paths to /mnt/user/appdata/flixer`);
		}
	}
});

test("Unraid docker-compose.yml is self-contained and defines the full stack", () => {
	const composeText = readFileSync(join(root, "deploy/unraid/docker-compose.yml"), "utf8");
	const compose = loadYaml(composeText);

	const requiredServices = ["data-init", "nginx-config-init", "logger-cert-init", "logger", "api", "streamer", "indexer", "ai", "turn", "postgres", "redis", "meilisearch", "web", "flixer-updater", "proxy"];
	for (const svc of requiredServices) {
		assert.ok(compose.services?.[svc], `Missing service: ${svc}`);
	}

	assert.ok(!composeText.includes("./deploy/"), "Unraid Compose must not reference relative ./deploy/ host paths");
	assert.match(composeText, /\/mnt\/user\/appdata\/flixer/);
	assert.match(composeText, /\/mnt\/user\/media/);
	assert.ok("flixer-secrets" in (compose.volumes ?? {}), "Missing flixer-secrets volume");
});
