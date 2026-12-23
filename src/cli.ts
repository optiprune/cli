#!/usr/bin/env node

import path from "pathe";
import fs from "node:fs";
import os from "node:os";
import https from "node:https";
import semver from "semver";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { extractTarGz } from "./safe-tar-extract.js";
import { selectHighestCompatibleVersion } from "./version-range.js";
import { assertPluginsExist } from "./plugin-resolution.js";
import { readConfigDocument, writeConfigDocument } from "./config-document.js";

import { analyze, shouldFail, exportCache, importCache, loadConfig, mergeConfig, DEFAULT_CONFIG } from "@optiprune/core";
import { formatTerminal, formatSarif } from "@optiprune/core/reporters";
import type { AnalyzerOptions, AnalysisReport, FixConfig, Config, ResolvedOptions } from "@optiprune/core/types";

/* --- ANSI Colors --- */
const bold    = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green   = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow  = (s: string) => `\x1b[33m${s}\x1b[0m`;
const cyan    = (s: string) => `\x1b[36m${s}\x1b[0m`;
const dim     = (s: string) => `\x1b[2m${s}\x1b[0m`;
const inverse = (s: string) => `\x1b[7m${s}\x1b[0m`;

/* --- Paths & Config Resolution --- */
function getCliVersion(): string {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    let dir = currentDir;
    while (dir !== path.dirname(dir)) {
      const pkgPath = path.join(dir, "package.json");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        if (pkg.version) return pkg.version;
      }
      dir = path.dirname(dir);
    }
  } catch {}
  return "unknown";
}

function getCoreVersion(rootDir: string): string {
  try {
    const localCore = path.join(rootDir, "node_modules/@optiprune/core/package.json");
    if (fs.existsSync(localCore)) {
      const pkg = JSON.parse(fs.readFileSync(localCore, "utf-8"));
      if (pkg.version) return pkg.version;
    }
    const cliDir = path.dirname(fileURLToPath(import.meta.url));
    const siblingCore = path.join(cliDir, "../core/package.json");
    if (fs.existsSync(siblingCore)) {
      const pkg = JSON.parse(fs.readFileSync(siblingCore, "utf-8"));
      if (pkg.version) return pkg.version;
    }
  } catch {}
  return "unknown";
}

function getGlobalConfigDir(): string {
  const home = os.homedir();
  const dir = process.platform === "win32"
    ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "optiprune")
    : path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "optiprune");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getGlobalConfigPath(): string {
  return path.join(getGlobalConfigDir(), "config.json");
}

function getLocalConfigPath(rootDir: string): string {
  for (const name of ["optiprune.json", "optiprune.jsonc", "optiprune.config.json"]) {
    const candidate = path.join(rootDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(rootDir, "optiprune.json");
}

/* --- HTTP Helpers --- */
const HTTP_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 100 * 1024 * 1024;

function httpsGetBuffer(url: string, redirects = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: Buffer | PromiseLike<Buffer>) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    let requestUrl: URL;
    try {
      requestUrl = new URL(url);
    } catch {
      reject(new Error(`Invalid HTTPS URL: ${url}`));
      return;
    }
    if (requestUrl.protocol !== "https:") {
      reject(new Error(`Only HTTPS URLs are allowed: ${url}`));
      return;
    }
    if (redirects > MAX_REDIRECTS) {
      reject(new Error(`Too many redirects while fetching ${url}`));
      return;
    }

    const request = https.get(requestUrl, {
      headers: { "User-Agent": "optiprune" },
      timeout: HTTP_TIMEOUT_MS,
    }, (res) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        res.resume();
        try {
          const redirectUrl = new URL(res.headers.location, requestUrl);
          return finishResolve(httpsGetBuffer(redirectUrl.toString(), redirects + 1));
        } catch {
          return finishReject(new Error(`Invalid redirect URL from ${url}`));
        }
      }
      if (statusCode >= 400) {
        res.resume();
        finishReject(new Error(`HTTP ${statusCode} from ${url}`));
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          const error = new Error(`Response exceeds ${MAX_RESPONSE_BYTES} bytes: ${url}`);
          request.destroy(error);
          finishReject(error);
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", finishReject);
      res.on("end", () => finishResolve(Buffer.concat(chunks)));
    });
    request.on("timeout", () => {
      const error = new Error(`Request timed out after ${HTTP_TIMEOUT_MS}ms: ${url}`);
      request.destroy(error);
      finishReject(error);
    });
    request.on("error", finishReject);
  });
}

function getDeclaredVersionRange(target: "core" | "cli", rootDir: string, currentVersion: string): string {
  const fieldRange = (filePath: string, name: string): string | undefined => {
    try {
      const pkg = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? pkg.optionalDependencies?.[name];
    } catch { return undefined; }
  };
  const pkgName = target === "core" ? "@optiprune/core" : "@optiprune/cli";
  const projectRange = fieldRange(path.join(rootDir, "package.json"), pkgName);
  if (projectRange) return projectRange;
  if (target === "core") {
    const cliPackage = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
    const cliRange = fieldRange(cliPackage, pkgName);
    if (cliRange) return cliRange;
  }
  return `^${currentVersion}`;
}

async function fetchLatestPackageMeta(packageName: string, versionRange: string): Promise<{ version: string; tarball: string }> {
  const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(packageName)}`;
  const raw = await httpsGetBuffer(registryUrl);
  const packument = JSON.parse(raw.toString("utf-8"));
  const version = selectHighestCompatibleVersion(Object.keys(packument.versions ?? {}), versionRange);
  if (!version) throw new Error(`No published ${packageName} version matches ${versionRange}`);
  const packageVersion = packument.versions[version];
  if (!packageVersion?.dist?.tarball) throw new Error(`Registry metadata for ${packageName}@${version} has no tarball URL`);
  return { version: packageVersion.version ?? version, tarball: packageVersion.dist.tarball };
}

async function handleUpdate(target: "core" | "cli", rootDir: string) {
  const pkgName = target === "core" ? "@optiprune/core" : "@optiprune/cli";
  const currentVersion = target === "core" ? getCoreVersion(rootDir) : getCliVersion();
  if (!semver.valid(currentVersion)) {
    console.error(`${yellow("!")} Unable to determine the installed ${pkgName} version; refusing to update it automatically.\n`);
    process.exitCode = 1;
    return;
  }
  const versionRange = getDeclaredVersionRange(target, rootDir, currentVersion);
  console.log(`\nChecking ${bold(pkgName)} updates allowed by ${bold(versionRange)}...`);
  try {
    const meta = await fetchLatestPackageMeta(pkgName, versionRange);
    if (!semver.gt(meta.version, currentVersion)) {
      console.log(`${green("✔")} installed version ${currentVersion} is already the newest matching version\n`);
      return;
    }

    console.log(`${yellow("!")} Compatible update available: ${dim(currentVersion)} → ${green(meta.version)}`);
    console.log(`Downloading and installing ${bold(pkgName)}...`);
    const tarball = await httpsGetBuffer(meta.tarball);
    let installTarget = path.join(rootDir, "node_modules", ...pkgName.split("/"));
    if (target === "cli") {
      const cliRoot = path.dirname(fileURLToPath(import.meta.url));
      installTarget = path.resolve(cliRoot, "..");
    }
    await extractTarGz(tarball, installTarget);
    console.log(`${green("✔")} Successfully updated ${bold(pkgName)} to version ${meta.version}\n`);
  } catch (err: any) {
    const message = err?.message ?? err;
    console.error(`${yellow("!")} Update failed: ${message}\n`);
    process.exitCode = 1;
  }
}

/* --- Schema Fetcher (Offline Priority) --- */
async function loadSchema(rootDir: string): Promise<Record<string, any>> {
  // 1. Try directly from @optiprune/core in node_modules or ESM resolution
  const candidateLocalPaths = [
    path.join(rootDir, "node_modules/@optiprune/core/schema.json"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/@optiprune/core/schema.json"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../core/schema.json"),
  ];

  for (const candidate of candidateLocalPaths) {
    if (fs.existsSync(candidate)) {
      try {
        return JSON.parse(fs.readFileSync(candidate, "utf-8"));
      } catch {}
    }
  }

  // 2. Try global cached schema
  const cachedSchemaPath = path.join(getGlobalConfigDir(), "schema.json");
  if (fs.existsSync(cachedSchemaPath)) {
    try {
      return JSON.parse(fs.readFileSync(cachedSchemaPath, "utf-8"));
    } catch {}
  }

  // 3. Fallback: Remote fetch (only if local files are missing)
  try {
    const remote = await httpsGetBuffer("https://raw.githubusercontent.com/optiprune/core/refs/heads/main/schema.json");
    const json = JSON.parse(remote.toString("utf-8"));
    fs.writeFileSync(cachedSchemaPath, JSON.stringify(json, null, 2), "utf-8");
    return json;
  } catch {}

  // 4. Default fallback
  return { properties: DEFAULT_CONFIG ?? {} };
}

/* --- Prompt Input Helper --- */
function promptUser(promptText: string, initialValue: string = ""): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer.trim() || initialValue);
    });
  });
}

/* --- Hierarchical Tree CLI Navigation UI --- */
interface MenuItem {
  name: string;
  action?: () => Promise<"back" | void> | "back" | void;
  children?: MenuItem[];
}

function renderTreeBranch(prefix: string, isLast: boolean, label: string, isSelected: boolean): string {
  const marker = isLast ? "└─ " : "├─ ";
  const text = isSelected ? inverse(` ${label} `) : label;
  const cursor = isSelected ? cyan("❯ ") : "  ";
  return `${cursor}${dim(prefix + marker)}${text}`;
}

function showInteractiveHelp(): Promise<"back"> {
  return new Promise((resolve) => {
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[H\x1b[J");
    console.log(bold(cyan("optiprune > help\n")));
    console.log(
      "OptiPrune analyzes JavaScript and TypeScript projects for unreachable code.\n\n" +
      "Choose prune to analyze, config to edit settings, or update to install the newest compatible package version.\n\n" +
      "For automation, run `optiprune analyze`; help never runs analysis or fixes."
    );
    console.log(dim("\n[←/Esc/Enter] Back  •  [Ctrl+C] Exit"));

    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();

    const onKey = (_: any, key: any) => {
      if (!key) return;
      if (key.ctrl && key.name === "c") {
        process.stdin.removeListener("keypress", onKey);
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdout.write("\x1b[?25h\x1b[?1049l");
        process.exit(0);
      }
      if (key.name === "left" || key.name === "escape" || key.name === "return") {
        process.stdin.removeListener("keypress", onKey);
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdout.write("\x1b[?25h\x1b[?1049l");
        resolve("back");
      }
    };

    process.stdin.on("keypress", onKey);
  });
}

async function runInteractiveMenu(rootName: string, items: MenuItem[]): Promise<void> {
  const breadcrumbs: { name: string; items: MenuItem[]; selectedIndex: number }[] = [];
  let currentItems = items;
  let selectedIndex = 0;

  let onKeypress: (_: any, key: any) => Promise<void>;

  function enterAltScreen() {
    process.stdout.write("\x1b[?1049h\x1b[?25l");
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("keypress", onKeypress);
  }

  function exitAltScreen() {
    process.stdin.removeListener("keypress", onKeypress);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write("\x1b[?25h\x1b[?1049l");
  }

  function render() {
    process.stdout.write("\x1b[H\x1b[J");
    console.log(bold(cyan(rootName)));

    let indent = "  ";
    for (let i = 0; i < breadcrumbs.length; i++) {
      const crumb = breadcrumbs[i]!;
      const isLastAncestor = i === breadcrumbs.length - 1;
      console.log(`${"  ".repeat(i + 1)}${dim(isLastAncestor ? "└─ " : "├─ ")}${bold(crumb.name)}`);
      indent += "     ";
    }

    currentItems.forEach((item, idx) => {
      const isLast = idx === currentItems.length - 1;
      console.log(renderTreeBranch(indent, isLast, item.name, idx === selectedIndex));
    });

    console.log(dim("\n[↑/↓] Navigate  •  [→/Enter] Select  •  [←/Esc] Back  •  [Ctrl+C] Exit"));
  }

  return new Promise<void>((resolve) => {
    onKeypress = async (_: any, key: any) => {
      if (!key) return;

      if (key.ctrl && key.name === "c") {
        exitAltScreen();
        process.exit(0);
      }

      if (key.name === "up") {
        selectedIndex = (selectedIndex - 1 + currentItems.length) % currentItems.length;
        render();
      } else if (key.name === "down") {
        selectedIndex = (selectedIndex + 1) % currentItems.length;
        render();
      } else if (key.name === "right" || key.name === "return") {
        const item = currentItems[selectedIndex];
        if (item?.children) {
          breadcrumbs.push({ name: item.name, items: currentItems, selectedIndex });
          currentItems = item.children;
          selectedIndex = 0;
          render();
        } else if (item?.action) {
          exitAltScreen();
          let result: "back" | void;
          try {
            result = await item.action();
          } catch (err) {
            resolve();
            throw err;
          }

          if (result === "back") {
            enterAltScreen();
            render();
          } else {
            resolve();
          }
        }
      } else if (key.name === "left" || key.name === "escape") {
        if (breadcrumbs.length > 0) {
          const parent = breadcrumbs.pop()!;
          currentItems = parent.items;
          selectedIndex = parent.selectedIndex;
          render();
        } else {
          exitAltScreen();
          resolve();
        }
      }
    };

    enterAltScreen();
    render();
  });
}

/* --- Schema-Driven Config Editor --- */
async function runConfigViewer(scope: "global" | "local", rootDir: string) {
  const schema = await loadSchema(rootDir);
  const properties = schema.properties || DEFAULT_CONFIG || {};
  const keys = Object.keys(properties).filter((k) => k !== "$schema");
  const filePath = scope === "global" ? getGlobalConfigPath() : getLocalConfigPath(rootDir);

  const document = readConfigDocument(filePath);
  let currentConfig = document.value;

  // Reduced page size from 8 to 6 so everything stays well within terminal height
  const PAGE_SIZE = 6;
  let currentPage = 0;
  let selectedIndex = 0;
  const totalPages = Math.ceil(keys.length / PAGE_SIZE);

  return new Promise<void>((resolve) => {
    function setupRawMode() {
      // Enter alternate buffer and hide the blinking cursor
      process.stdout.write("\x1b[?1049h\x1b[?25l");

      readline.emitKeypressEvents(process.stdin);
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("keypress", onKeypress);
    }

    function teardownRawMode() {
      process.stdin.removeListener("keypress", onKeypress);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.pause();

      // Show cursor and switch back to normal buffer (restores terminal cleanly)
      process.stdout.write("\x1b[?25h\x1b[?1049l");
    }

    function render() {
      // Move cursor to row 1, col 1, and clear down from cursor
      process.stdout.write("\x1b[H\x1b[J");

      console.log(bold(cyan(`optiprune > config > ${scope}`)));
      console.log(dim(`File: ${filePath}`));
      if (document.error) console.log(yellow(`! ${document.error}`));
      console.log(dim(`Page ${currentPage + 1}/${totalPages} — [↑/↓] Select  •  [←/→] Page  •  [Enter] Edit/Toggle  •  [d] Reset  •  [Esc] Back\n`));

      const pageKeys = keys.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
      const activeKey = pageKeys[selectedIndex];
      const activeDef = activeKey ? properties[activeKey] : null;

      pageKeys.forEach((keyName, idx) => {
        const isSelected = idx === selectedIndex;
        const val = currentConfig[keyName];
        const valDisplay = val !== undefined ? JSON.stringify(val) : dim("(not set)");
        const line = `  ${keyName.padEnd(26)} : ${valDisplay}`;
        console.log(isSelected ? inverse(line) : line);
      });

      // Short, capped info box so it never causes vertical line overflows
      if (activeKey && activeDef) {
        console.log("\n" + dim("─".repeat(60)));
        const typeStr = activeDef.type || (activeDef.oneOf ? "union" : "mixed");
        console.log(`${bold(activeKey)} ${dim(`[${typeStr}]`)}`);

        if (activeDef.description) {
          const desc = activeDef.description.length > 110
            ? activeDef.description.slice(0, 107) + "..."
            : activeDef.description;
          console.log(cyan("Description: ") + desc);
        }
        if (activeDef.enum) {
          console.log(yellow("Allowed: ") + activeDef.enum.map((e: any) => JSON.stringify(e)).join(", "));
        }
        if (activeDef.default !== undefined) {
          console.log(dim("Default: ") + JSON.stringify(activeDef.default));
        }
        console.log(dim("─".repeat(60)));
      }
    }

    async function onKeypress(_: any, key: any) {
      if (!key) return;

      if ((key.ctrl && key.name === "c") || key.name === "escape") {
        teardownRawMode();
        resolve();
        return;
      }

      const pageCount = keys.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE).length;
      if (pageCount === 0) return;

      if (key.name === "up") {
        selectedIndex = (selectedIndex - 1 + pageCount) % pageCount;
        render();
      } else if (key.name === "down") {
        selectedIndex = (selectedIndex + 1) % pageCount;
        render();
      } else if (key.name === "right") {
        if (currentPage < totalPages - 1) {
          currentPage++;
          selectedIndex = 0;
          render();
        }
      } else if (key.name === "left") {
        if (currentPage > 0) {
          currentPage--;
          selectedIndex = 0;
          render();
        }
      } else if (key.name === "d") {
        if (!document.writable) return;
        const pageKeys = keys.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
        const activeKey = pageKeys[selectedIndex];
        if (activeKey) {
          writeConfigDocument(filePath, document, activeKey, undefined);
          delete currentConfig[activeKey];
          render();
        }
      } else if (key.name === "return") {
        if (!document.writable) return;
        const pageKeys = keys.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
        const activeKey = pageKeys[selectedIndex];
        if (!activeKey) return;

        const propSchema = properties[activeKey] ?? {};

        // Case 1: Enum property (cycle options)
        if (Array.isArray(propSchema.enum)) {
          const options = propSchema.enum;
          const current = currentConfig[activeKey] ?? propSchema.default ?? options[0];
          const nextIndex = (options.indexOf(current) + 1) % options.length;
          currentConfig[activeKey] = options[nextIndex];
          writeConfigDocument(filePath, document, activeKey, options[nextIndex]);
          render();
          return;
        }

        // Case 2: Boolean property (toggle)
        if (propSchema.type === "boolean") {
          const current = currentConfig[activeKey] ?? propSchema.default ?? false;
          currentConfig[activeKey] = !current;
          writeConfigDocument(filePath, document, activeKey, currentConfig[activeKey]);
          render();
          return;
        }

        // Case 3: Prompt interactive text for arrays, objects, numbers, and strings
        teardownRawMode();

        console.log(`\nEnter new JSON or literal value for ${bold(activeKey)}:`);
        console.log(dim(`(Leave empty to cancel, or type 'undefined' to remove)`));

        const rawInput = await promptUser(`> `);
        if (rawInput === "undefined") {
          delete currentConfig[activeKey];
          writeConfigDocument(filePath, document, activeKey, undefined);
        } else if (rawInput.trim().length > 0) {
          const parsed = parseEditorValue(rawInput, propSchema);
          if (!parsed.ok) {
            console.error(`Invalid value: ${parsed.error}`);
            await promptUser(dim("Press Enter to continue... "));
            setupRawMode();
            render();
            return;
          }
          currentConfig[activeKey] = parsed.value;
          writeConfigDocument(filePath, document, activeKey, currentConfig[activeKey]);
        }

        setupRawMode();
        render();
      }
    }

    setupRawMode();
    render();
  });
}

function parseEditorValue(raw: string, schema: Record<string, any>): { ok: true; value: unknown } | { ok: false; error: string } {
  let value: unknown;
  if (schema.type === "string" && !raw.trim().startsWith('"')) value = raw;
  else {
    try { value = JSON.parse(raw); }
    catch { return { ok: false, error: "enter a value of the type shown, using JSON syntax where needed" }; }
  }
  return matchesSchema(value, schema)
    ? { ok: true, value }
    : { ok: false, error: "value does not match the property's schema" };
}

function matchesSchema(value: unknown, schema: Record<string, any>): boolean {
  if (Array.isArray(schema.oneOf) && !schema.oneOf.some((choice: Record<string, any>) => matchesSchema(value, choice))) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((choice: unknown) => Object.is(choice, value))) return false;
  if (schema.type === "string" && typeof value !== "string") return false;
  if (schema.type === "boolean" && typeof value !== "boolean") return false;
  if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) return false;
  if (schema.type === "integer" && (typeof value !== "number" || !Number.isInteger(value))) return false;
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) return false;
  if (typeof value === "number" && schema.maximum !== undefined && value > schema.maximum) return false;
  if (schema.type === "array") {
    if (!Array.isArray(value)) return false;
    if (schema.items && !value.every((item) => matchesSchema(item, schema.items))) return false;
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childSchema = properties[key] ?? schema.additionalProperties;
      if (childSchema === false || (childSchema && typeof childSchema === "object" && !matchesSchema(child, childSchema))) return false;
    }
  }
  return true;
}

/* --- Analysis Logic --- */
const FIX_TARGETS = new Set(["files", "exports", "dependencies", "devDependencies", "conditions", "json"]);
const TEST_IGNORE_PATTERNS = ["**/test/**", "**/tests/**", "**/fixtures/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*"];

function normalizeVariadicFlags(args: string[], variadicNames: string[]): string[] {
  const result: string[] = [];
  const variadicSet = new Set(variadicNames);
  let currentFlag: string | null = null;
  let currentFlagHasValue = false;
  for (const arg of args) {
    if (arg.startsWith("-")) {
      if (currentFlag && !currentFlagHasValue) result.push(currentFlag);
      const hasEquals = arg.includes("=");
      const flagName = arg.split("=")[0]!.replace(/^-+/, "");
      if (!hasEquals && variadicSet.has(flagName)) {
        currentFlag = arg;
        currentFlagHasValue = false;
      } else {
        currentFlag = null;
        currentFlagHasValue = false;
        result.push(arg);
      }
    } else if (currentFlag) {
      if (currentFlag.startsWith("--")) {
        result.push(`${currentFlag}=${arg}`);
      } else {
        result.push(currentFlag, arg);
      }
      currentFlagHasValue = true;
    } else {
      result.push(arg);
    }
  }
  if (currentFlag && !currentFlagHasValue) result.push(currentFlag);
  return result;
}

async function runAnalyze(args: string[]) {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(
      "Usage: optiprune analyze [options]\n\n" +
      "  -r, --rootDir <path>          Project root directory\n" +
      "  -e, --entry <patterns...>     Entry-point files or globs\n" +
      "  -x, --extensions <exts...>    File extensions to analyze\n" +
      "  -i, --ignore <patterns...>    Glob patterns to ignore\n" +
      "  --no-report-unused-exports    Disable unused-export reporting\n" +
      "  --no-conventional-entries     Exclude conventional entry points\n" +
      "  --include-entry-exports       Report unused exports in entry files\n" +
      "  --include-entry-members       Report unused members in entry files\n" +
      "  --cycles                      Print detected dependency cycles\n" +
      "  --ignore-tests                Ignore test files and fixtures\n" +
      "  --ignore-unknown-import       Suppress unknown dynamic import findings\n" +
      "  --fail-on <level>             high | medium | low | info | none\n" +
      "  --json                        Output JSON report\n" +
      "  --sarif                       Output SARIF report\n" +
      "  --skip <layers...>            Skip layers: 3, 4, or smt\n" +
      "  -v, --verbose                 Print verbose diagnostics\n" +
      "  --fix <rules...>              files, exports, dependencies, devDependencies, conditions, json\n" +
      "  --fix-json                    Shorthand for --fix json\n" +
      "  --plugins <names...>          Force-enable built-in plugins\n" +
      "  --confidence <level>          high | medium+ | low+ | all\n" +
      "  --force                       Allow unsafe fixes\n" +
      "  --dry-run                     Preview fixes without writing\n" +
      "  --cache-from <path>           Import cache before analysis\n" +
      "  --cache-to <path>             Export cache after analysis\n" +
      "  --stop-new-cache-on-update    Reuse cache across Core/plugin updates\n" +
      "  -h, --help                    Show this help"
    );
    return;
  }
  const normalizedArgs = normalizeVariadicFlags(args, ["entry", "e", "extensions", "x", "ignore", "i", "skip", "fix", "plugins"]);
  const { values } = parseArgs({
    args: normalizedArgs,
    options: {
      rootDir: { type: "string", short: "r" },
      entry: { type: "string", short: "e", multiple: true },
      extensions: { type: "string", short: "x", multiple: true },
      ignore: { type: "string", short: "i", multiple: true },
      "report-unused-exports": { type: "boolean", default: true },
      "no-report-unused-exports": { type: "boolean" },
      "conventional-entries": { type: "boolean", default: true },
      "no-conventional-entries": { type: "boolean" },
      "include-entry-exports": { type: "boolean" },
      "include-entry-members": { type: "boolean" },
      cycles: { type: "boolean" },
      "ignore-tests": { type: "boolean" },
      "ignore-unknown-import": { type: "boolean" },
      "fail-on": { type: "string", default: "high" },
      json: { type: "boolean" },
      sarif: { type: "boolean" },
      skip: { type: "string", multiple: true },
      verbose: { type: "boolean", short: "v" },
      fix: { type: "string", multiple: true },
      "fix-json": { type: "boolean" },
      plugins: { type: "string", multiple: true },
      confidence: { type: "string", default: "high" },
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "cache-from": { type: "string" },
      "cache-to": { type: "string" },
      "stop-new-cache-on-update": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  const isCliOverride = (longFlag: string, shortFlag?: string) => {
    return args.some((arg) => {
      const base = arg.split("=")[0];
      return (
        base === `--${longFlag}` ||
        base === `--no-${longFlag}` ||
        (shortFlag ? base === `-${shortFlag}` : false)
      );
    });
  };

  const targetRootDir = path.resolve((values.rootDir as string | undefined) ?? process.cwd());
  let globalConfig: Record<string, any> = {};
  const globalConfigPath = getGlobalConfigPath();
  if (fs.existsSync(globalConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(globalConfigPath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        globalConfig = parsed;
      }
    } catch {
      console.error(`${yellow("!")} Ignoring malformed global config at ${globalConfigPath}`);
    }
  }
  const fileConfig: Config = typeof loadConfig === "function" ? await loadConfig(targetRootDir) : {};
  
  let fixOption: boolean | FixConfig | undefined = undefined;
  const hasExplicitFix = isCliOverride("fix");
  const hasJsonFix = isCliOverride("fix-json") && Boolean(values["fix-json"]);
  const hasFixFlags = hasExplicitFix || hasJsonFix || isCliOverride("confidence") || isCliOverride("force") || isCliOverride("dry-run");

  if (hasFixFlags) {
    if (!hasExplicitFix && !hasJsonFix) {
      throw new Error("--confidence, --force, and --dry-run require --fix <target...> or --fix-json");
    }
    const requestedTargets: string[] = [
      ...(hasExplicitFix && Array.isArray(values.fix) ? (values.fix as string[]) : []),
      ...(hasJsonFix ? ["json"] : []),
    ];
    if (requestedTargets.length === 0) {
      throw new Error("--fix requires at least one target: files, exports, dependencies, devDependencies, conditions, or json.");
    }
    const invalidTargets = requestedTargets.filter((target) => !FIX_TARGETS.has(target));
    if (invalidTargets.length > 0) {
      throw new Error(`Unknown --fix target(s): ${invalidTargets.join(", ")}. Choose files, exports, dependencies, devDependencies, conditions, or json.`);
    }
    fixOption = {
      confidence: (values.confidence as string | undefined) ?? "high",
      rules: [...new Set(requestedTargets)],
      force: Boolean(values.force),
      dryRun: Boolean(values["dry-run"]),
    } as unknown as FixConfig;
  }

  const shouldIgnoreTests = isCliOverride("ignore-tests")
    ? Boolean(values["ignore-tests"])
    : Boolean(fileConfig.ignoreTests ?? globalConfig.ignoreTests);

  let mergedIgnore: string[] | undefined = undefined;
  const cliIgnore = isCliOverride("ignore", "i") ? (values.ignore as string[] | undefined) : undefined;
  const baseIgnore = cliIgnore ?? (Array.isArray(fileConfig.ignore) ? fileConfig.ignore : (Array.isArray(globalConfig.ignore) ? globalConfig.ignore : []));

  if (shouldIgnoreTests || baseIgnore.length > 0) {
    const testGlobs = shouldIgnoreTests ? TEST_IGNORE_PATTERNS : [];
    mergedIgnore = Array.from(new Set([...testGlobs, ...baseIgnore]));
  }

  const requestedPlugins = isCliOverride("plugins") ? ((values.plugins as string[] | undefined) ?? []) : [];
  const resolvedPlugins = requestedPlugins.length > 0 ? assertPluginsExist(requestedPlugins) : [];

  const skipValues = isCliOverride("skip") ? ((values.skip as string[] | undefined) ?? []) : [];
  const normalizedSkipValues = skipValues.map((v) => v.toLowerCase());
  const invalidSkipValues = normalizedSkipValues.filter((value) => !["3", "4", "smt"].includes(value));
  if (invalidSkipValues.length > 0) {
    throw new Error(`Unknown --skip value(s): ${invalidSkipValues.join(", ")}. Choose 3, 4, or smt.`);
  }

  const skipLayers = {
    ...(globalConfig.layers ?? {}),
    ...(fileConfig.layers ?? {}),
    ...(normalizedSkipValues.includes("3") && { skip3: true }),
    ...(normalizedSkipValues.includes("4") && { skip4: true }),
    ...(normalizedSkipValues.includes("smt") && { skipSmt: true, skip3: true }),
  };

  const reportUnusedExports = values["no-report-unused-exports"] ? false : Boolean(values["report-unused-exports"]);
  const conventionalEntries = values["no-conventional-entries"] ? false : Boolean(values["conventional-entries"]);

  const cliOverrides: Partial<Config> = {
    ...(isCliOverride("rootDir", "r") && { rootDir: targetRootDir }),
    ...(isCliOverride("entry", "e") && values.entry && { entry: values.entry as string[] }),
    ...(isCliOverride("extensions", "x") && values.extensions && { extensions: values.extensions as string[] }),
    ...(mergedIgnore !== undefined && { ignore: mergedIgnore }),
    ...(shouldIgnoreTests && { ignoreTests: true }),
    ...(isCliOverride("report-unused-exports") && { reportUnusedExports }),
    ...(isCliOverride("conventional-entries") && { includeConventionalEntries: conventionalEntries }),
    ...(isCliOverride("include-entry-exports") && { includeEntryExports: Boolean(values["include-entry-exports"]) }),
    ...(isCliOverride("include-entry-members") && { includeEntryMembers: Boolean(values["include-entry-members"]) }),
    ...(isCliOverride("cycles") && { cycles: Boolean(values.cycles) }),
    ...(isCliOverride("ignore-unknown-import") && { ignoreUnknownImport: Boolean(values["ignore-unknown-import"]) }),
    ...(isCliOverride("fail-on") && values["fail-on"] && { failOn: values["fail-on"] as any }),
    ...(isCliOverride("json") && { json: Boolean(values.json) }),
    ...(isCliOverride("sarif") && values.sarif && { output: "sarif" as const }),
    ...(isCliOverride("skip") && { layers: skipLayers }),
    ...(isCliOverride("verbose", "v") && { verbose: Boolean(values.verbose) }),
    ...(isCliOverride("plugins") && {
      plugins: {
        ...(globalConfig.plugins ?? {}),
        ...(fileConfig.plugins ?? {}),
        ...Object.fromEntries(resolvedPlugins.map((plugin) => [plugin, true])),
      },
    }),
    ...(fixOption !== undefined && { fix: fixOption }),
    ...(isCliOverride("cache-from") && values["cache-from"] && { cacheFrom: values["cache-from"] as string }),
    ...(isCliOverride("cache-to") && values["cache-to"] && { cacheTo: values["cache-to"] as string }),
    ...(isCliOverride("stop-new-cache-on-update") && { stopNewCacheOnUpdate: Boolean(values["stop-new-cache-on-update"]) }),
  };

  const baseConfig: ResolvedOptions = {
    ...DEFAULT_CONFIG,
    rootDir: targetRootDir,
    entry: [...DEFAULT_CONFIG.entry],
    extensions: [...DEFAULT_CONFIG.extensions],
    ignore: [...DEFAULT_CONFIG.ignore],
    ignoreDependencies: [...DEFAULT_CONFIG.ignoreDependencies],
    packageIgnoreDependencies: new Map(DEFAULT_CONFIG.packageIgnoreDependencies),
    externalContracts: [...DEFAULT_CONFIG.externalContracts],
    pathAliases: new Map(DEFAULT_CONFIG.pathAliases),
    packageImports: new Map(DEFAULT_CONFIG.packageImports),
    layers: { ...DEFAULT_CONFIG.layers },
    rules: { ...DEFAULT_CONFIG.rules },
    plugins: { ...DEFAULT_CONFIG.plugins },
    workspaceGlobs: [...DEFAULT_CONFIG.workspaceGlobs],
    projectPatterns: [...DEFAULT_CONFIG.projectPatterns],
    unreachableFileIgnorePatterns: [...DEFAULT_CONFIG.unreachableFileIgnorePatterns],
    protectedExportPatterns: [...DEFAULT_CONFIG.protectedExportPatterns],
    frameworks: [...DEFAULT_CONFIG.frameworks],
  };

  const resolvedWithGlobal = mergeConfig(baseConfig, globalConfig);
  const resolvedWithFile = mergeConfig(resolvedWithGlobal, fileConfig);
  const finalConfig = mergeConfig(resolvedWithFile, cliOverrides);

  const report: AnalysisReport = await analyze(finalConfig as AnalyzerOptions);

  if (values.sarif || finalConfig.output === "sarif") {
    console.log(formatSarif(report));
  } else if (finalConfig.output === "json" || finalConfig.json || values.json) {
    console.log(JSON.stringify(report, (k, v) => typeof v === "bigint" ? v.toString() : v, 2));
  } else {
    console.log(formatTerminal(report, { showCycles: Boolean(finalConfig.cycles) }));
  }

  const failTarget = ((finalConfig.failOn ?? (values["fail-on"] as string | undefined) ?? "high")) as any;
  if (shouldFail(report, failTarget)) {
    process.exitCode = 1;
  }
}

async function runExportCache(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      rootDir: { type: "string", short: "r" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });

  const targetPath: string | undefined = positionals[0];
  if (values.help || !targetPath) {
    console.log("Usage: optiprune export-cache <targetPath> [-r, --rootDir <path>]");
    if (!targetPath && !values.help) process.exit(1);
    return;
  }

  const rootDir: string = (values.rootDir as string | undefined) ?? process.cwd();
  await exportCache(rootDir, targetPath);
  console.log(`${yellow("✔")} Cache exported to ${bold(targetPath)}`);
}

async function runImportCache(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      rootDir: { type: "string", short: "r" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });

  const sourcePath: string | undefined = positionals[0];
  if (values.help || !sourcePath) {
    console.log("Usage: optiprune import-cache <sourcePath> [-r, --rootDir <path>]");
    if (!sourcePath && !values.help) process.exit(1);
    return;
  }

  const rootDir: string = (values.rootDir as string | undefined) ?? process.cwd();
  await importCache(rootDir, sourcePath);
  console.log(`${yellow("✔")} Cache imported from ${bold(sourcePath)}`);
}

/* --- Entrypoint --- */
async function main() {
  const rawArgs = process.argv.slice(2);
  const rootDir = process.cwd();

  if (rawArgs.includes("-V") || rawArgs.includes("--version")) {
    console.log(`CLI: ${getCliVersion()}, Core: ${getCoreVersion(rootDir)}`);
    return;
  }

  if (rawArgs.length === 0 || (rawArgs[0] === "-h" || rawArgs[0] === "--help")) {
    if (rawArgs[0] === "-h" || rawArgs[0] === "--help") {
      console.log("OptiPrune — choose an action from the menu.\n\n  prune        Analyze this project\n  config       Edit global or local configuration\n  update       Install the newest version allowed by package.json\n  help         Show this help\n\nUse `optiprune analyze --help` for analysis options. In CI, use `optiprune analyze` explicitly.");
      return;
    }
  }

  if (rawArgs.length > 0) {
    const firstArg = rawArgs[0];
    if (firstArg === "analyze" || firstArg === "prune") {
      await runAnalyze(rawArgs.slice(1));
      return;
    }
    if (firstArg === "export-cache") {
      await runExportCache(rawArgs.slice(1));
      return;
    }
    if (firstArg === "import-cache") {
      await runImportCache(rawArgs.slice(1));
      return;
    }
    if (firstArg === "update") {
      const target = rawArgs[1];
      if (target !== "core" && target !== "cli") {
        console.error("Update requires a target: core or cli.");
        process.exitCode = 1;
        return;
      }
      await handleUpdate(target, rootDir);
      return;
    }
    if (!["analyze", "prune", "export-cache", "import-cache"].includes(firstArg ?? "") && !firstArg?.startsWith("-")) {
      console.error(`Unknown command: ${firstArg}. Choose analyze, prune, export-cache, or import-cache.`);
      process.exitCode = 1;
      return;
    }
    if (firstArg?.startsWith("-")) {
      await runAnalyze(rawArgs);
      return;
    }
  }

  const menu: MenuItem[] = [
    {
      name: "prune",
      action: async () => {
        await runAnalyze([]);
      },
    },
    {
      name: "config",
      children: [
        {
          name: "global",
          action: async () => {
            await runConfigViewer("global", rootDir);
            return "back" as const;
          },
        },
        {
          name: "local",
          action: async () => {
            await runConfigViewer("local", rootDir);
            return "back" as const;
          },
        },
      ],
    },
    {
      name: "help",
      action: () => showInteractiveHelp(),
    },
    {
      name: "update",
      children: [
        {
          name: "core",
          action: async () => {
            await handleUpdate("core", rootDir);
          },
        },
        {
          name: "cli",
          action: async () => {
            await handleUpdate("cli", rootDir);
          },
        },
      ],
    },
  ];

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    await runAnalyze([]);
    return;
  }
  await runInteractiveMenu("optiprune", menu);
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
