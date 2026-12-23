import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "pathe";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const { resolvePlugins } = await import(new URL("../dist/plugin-resolution.js", import.meta.url).href);

function runCli(cwd, args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("optiprune analyze --help prints analyze options instead of top-level help", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "optiprune-cli-analyze-help-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runCli(root, ["analyze", "--help"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Usage: optiprune analyze/);
  assert.match(result.stdout, /--sarif/);
});

test("short variadic flags (-e, -i) work without = prefix corruption", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "optiprune-cli-short-flags-"));
  const appdata = await mkdtemp(path.join(os.tmpdir(), "optiprune-cli-appdata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(appdata, { recursive: true, force: true }));
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "fixture", type: "module" }));
  await writeFile(path.join(root, "src/index.ts"), "export const ok = 1;\n");

  const result = await runCli(root, ["analyze", "-e", "src/index.ts", "-i", "dist/**", "--fail-on", "none", "--json"], {
    APPDATA: appdata,
  });
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.entryPoints.some((e) => e.replace(/\\/g, "/").endsWith("src/index.ts")));
});

test("malformed global config.json does not crash optiprune analyze", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "optiprune-cli-bad-global-"));
  const appdata = await mkdtemp(path.join(os.tmpdir(), "optiprune-cli-bad-appdata-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(appdata, { recursive: true, force: true }));
  await mkdir(path.join(appdata, "optiprune"), { recursive: true });
  await writeFile(path.join(appdata, "optiprune/config.json"), "{ invalid json");
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "fixture", type: "module" }));
  await writeFile(path.join(root, "src/index.ts"), "export const ok = 1;\n");

  const result = await runCli(root, ["analyze", "-e", "src/index.ts", "--fail-on", "none", "--json"], {
    APPDATA: appdata,
    XDG_CONFIG_HOME: appdata,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Ignoring malformed global config/i);
});

test("tsconfig-plus-plugin resolves to tsconfig-plus-plugin (never comment text)", () => {
  const [resolved] = resolvePlugins(["tsconfig-plus"]);
  assert.equal(resolved?.canonical, "tsconfig-plus-plugin");
});
