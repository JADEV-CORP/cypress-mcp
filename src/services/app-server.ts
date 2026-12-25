// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0

// Cypress takes about 12 seconds to find out that the app is not running. A
// connection to baseUrl tells in milliseconds. It only stops a run when that
// is certain: a local address that refuses connections, from a config that
// neither computes baseUrl nor starts a server (config-loader.ts decides).
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ToolContext } from "../types/index.js";
import type { CypressMcpConfig } from "../types/config.js";
import { AppNotRunningError } from "../utils/errors.js";
import { normalizePath } from "../utils/paths.js";

/** Windows retries a refused local connection for about 2 s before it reports it. */
const CONNECT_TIMEOUT_MS = 4_000;
/** A dev server that restarts after an edit is gone for a moment. */
const RETRY_AFTER_MS = 400;

/** package.json scripts that start an app, most likely first. */
const START_SCRIPTS = ["dev", "start", "serve", "preview"] as const;

const LOCKFILES: readonly (readonly [string, string])[] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
];

/** Throws AppNotRunningError when nothing listens at the project's local baseUrl. */
export async function assertAppRunning(
  ctx: ToolContext,
  config: CypressMcpConfig,
): Promise<void> {
  if (!config.serverCheck || config.baseUrl === undefined) return;
  const target = localTarget(config.baseUrl);
  if (!target) return;

  if (!(await refused(target))) return;
  await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
  if (!(await refused(target))) return;

  // The origin only: a URL can carry credentials.
  throw new AppNotRunningError(
    new URL(config.baseUrl).origin,
    startCommand(ctx.projectRoot, ctx.serverRoot),
  );
}

interface Target {
  readonly hosts: readonly string[];
  readonly port: number;
}

/** Where to connect, for a URL on this machine; undefined for any other. */
export function localTarget(baseUrl: string): Target | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // A dev server may listen on only one of the two.
  if (host === "localhost" || host.endsWith(".localhost")) {
    return { hosts: ["127.0.0.1", "::1"], port };
  }
  if (host === "0.0.0.0") return { hosts: ["127.0.0.1"], port };
  return host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host)
    ? { hosts: [host], port }
    : undefined;
}

/** True when every address refuses; a timeout or another error proves nothing. */
async function refused({ hosts, port }: Target): Promise<boolean> {
  const answers = await Promise.all(hosts.map((host) => connect(host, port)));
  return (
    answers.includes("refused") &&
    !answers.includes("open") &&
    !answers.includes("unknown")
  );
}

type Answer = "open" | "refused" | "no-address" | "unknown";

function connect(host: string, port: number): Promise<Answer> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (answer: Answer): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done("unknown"));
    socket.once("connect", () => done("open"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      done(
        err.code === "ECONNREFUSED"
          ? "refused"
          : // A machine without IPv6.
            err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT"
            ? "no-address"
            : "unknown",
      );
    });
  });
}

/**
 * The command that starts the app, from the nearest package.json with a start
 * script, up to the server root. Only the script's name is shown, never its
 * text.
 */
export function startCommand(
  projectRoot: string,
  serverRoot: string,
): string | undefined {
  const folders = foldersUpTo(projectRoot, serverRoot);
  for (const dir of folders) {
    const pkg = readPackage(dir);
    const script = START_SCRIPTS.find((name) => typeof pkg?.scripts?.[name] === "string");
    if (!pkg || !script) continue;
    const manager = packageManager(folders.slice(folders.indexOf(dir)));
    const command =
      manager === "pnpm" || manager === "yarn"
        ? `${manager} ${script}`
        : `${manager} run ${script}`;
    const where = normalizePath(path.relative(serverRoot, dir));
    return where ? `${command} (in ${where})` : command;
  }
  return undefined;
}

interface Package {
  readonly scripts?: Record<string, unknown>;
  readonly packageManager?: unknown;
}

function readPackage(dir: string): Package | undefined {
  try {
    return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf-8")) as Package;
  } catch {
    return undefined;
  }
}

function packageManager(folders: readonly string[]): string {
  for (const dir of folders) {
    const declared = readPackage(dir)?.packageManager;
    const name = typeof declared === "string" ? declared.split("@")[0] : undefined;
    if (name && LOCKFILES.some(([, manager]) => manager === name)) return name;
    const lock = LOCKFILES.find(([file]) => existsSync(path.join(dir, file)));
    if (lock) return lock[1];
  }
  return "npm";
}

/** `from`, then each folder above it, `to` included. */
function foldersUpTo(from: string, to: string): string[] {
  const folders = [path.resolve(from)];
  while (folders.at(-1) !== path.resolve(to)) {
    const parent = path.dirname(folders.at(-1)!);
    if (parent === folders.at(-1)) break;
    folders.push(parent);
  }
  return folders;
}
