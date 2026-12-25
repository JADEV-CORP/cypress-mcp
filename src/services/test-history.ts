// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0

// What each test did last, per project, in node_modules/.cache/cypress-mcp.
// It lets a run say what it fixed and what it broke, and lets a new process
// (every CLI command, a restarted server) run the failed tests again.
import fs from "node:fs/promises";
import path from "node:path";
import type { CypressRunArgs } from "../types/cypress.js";
import type { CypressRunResult, RunComparison } from "../types/results.js";
import type { Logger } from "../utils/logger.js";
import { normalizePath } from "../utils/paths.js";

const HISTORY_FILE = path.join(
  "node_modules",
  ".cache",
  "cypress-mcp",
  "last-results.json",
);
const VERSION = 1;
/** Specs remembered; the ones that ran longest ago go first. */
const MAX_SPECS = 1_000;

/** What runtime/support.js appends to each copy of a repeated test. */
const REPEAT_SUFFIX = / \(repeat \d+\/\d+\)$/;

const BROWSER_NAME = /^[a-z][a-z0-9-]*(?::[a-z0-9-]+)?$/;

type State = "passed" | "failed";

/** The tests to run again after a run that did not pass. */
export interface RerunPlan {
  /** Spec files, project relative */
  readonly specs: readonly string[];
  /** Exact titles; absent when only whole specs can repeat what went wrong */
  readonly titles?: readonly string[];
}

export interface LastRun {
  readonly plan?: RerunPlan;
  readonly browser?: string | undefined;
  readonly component?: boolean;
  /** Names only: a value can be a secret, so it is never written to disk */
  readonly envKeys?: readonly string[];
}

interface HistoryFile {
  readonly version: typeof VERSION;
  readonly lastRun?: LastRun;
  readonly specs: Record<string, Record<string, State>>;
}

export class TestHistory {
  private readonly file: string;

  constructor(
    projectRoot: string,
    private readonly logger: Logger,
  ) {
    this.file = path.join(projectRoot, HISTORY_FILE);
  }

  /** The last run of this project, by any cypress-mcp process. */
  async lastRun(): Promise<LastRun | undefined> {
    const { lastRun } = await this.read();
    // Cypress runs any path given as a browser: from a file, take a name only.
    return lastRun?.browser !== undefined && !BROWSER_NAME.test(lastRun.browser)
      ? { ...lastRun, browser: undefined }
      : lastRun;
  }

  /** Remembers a run and says what changed since each of its tests last ran. */
  async record(
    result: CypressRunResult,
    specs: readonly string[],
    args: CypressRunArgs,
  ): Promise<RunComparison | undefined> {
    const history = await this.read();
    const states = statesOf(result, specs);
    const comparison = compare(history.specs, states);

    const complete = !result.error && !args.grep && !args.titles?.length;
    const kept = new Map(Object.entries(history.specs));
    for (const [spec, tests] of states) {
      const previous = complete ? {} : kept.get(spec);
      // Deleted first, so the specs that ran last are the last in the file.
      kept.delete(spec);
      kept.set(spec, { ...previous, ...Object.fromEntries(tests) });
    }

    const plan = rerunPlan(result, specs);
    const envKeys = Object.keys(args.env ?? {});
    await this.write({
      version: VERSION,
      lastRun: {
        ...(plan ? { plan } : {}),
        ...(args.browser ? { browser: args.browser } : {}),
        ...(args.component ? { component: true } : {}),
        ...(envKeys.length > 0 ? { envKeys } : {}),
      },
      specs: Object.fromEntries([...kept].slice(-MAX_SPECS)),
    });
    return comparison;
  }

  private async read(): Promise<HistoryFile> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf-8")) as HistoryFile;
      if (parsed.version === VERSION && typeof parsed.specs === "object") return parsed;
    } catch {
      // No run yet, or a file cut off: start again.
    }
    return { version: VERSION, specs: {} };
  }

  /** Written aside then renamed, so another process never reads half a file. */
  private async write(history: HistoryFile): Promise<void> {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(temporary, JSON.stringify(history));
      await fs.rename(temporary, this.file);
    } catch (err) {
      // The run itself is fine: only the next comparison is lost.
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      this.logger.warn("Could not write the test history", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * What to run again: the failed tests by title, or whole specs when a title
 * would not repeat the problem (a hook failed, a spec did not compile, Cypress
 * stopped partway). Undefined when nothing went wrong.
 */
export function rerunPlan(
  result: CypressRunResult,
  specs: readonly string[],
): RerunPlan | undefined {
  if (!result.error && result.failures.length === 0) return undefined;

  const specOf = specResolver(specs);
  const failing = result.failures.flatMap((failure) => specOf(failure.spec) ?? []);
  const known = new Set(result.tests.map((test) => test.fullTitle));
  const byTitle =
    !result.error &&
    failing.length === result.failures.length &&
    result.failures.every((failure) => known.has(failure.fullTitle));
  if (byTitle) {
    return {
      specs: [...new Set(failing)],
      titles: [
        ...new Set(result.failures.map((failure) => baseTitle(failure.fullTitle))),
      ],
    };
  }

  const wanted = new Set(failing);
  if (result.error) {
    const reported = result.tests.flatMap((test) => specOf(test.spec) ?? []);
    // Specs that never reported, and the one that was running at a timeout.
    for (const spec of specs) if (!reported.includes(spec)) wanted.add(spec);
    const last = reported.at(-1);
    if (last && result.errorKind === "timeout") wanted.add(last);
  }
  const again = specs.filter((spec) => wanted.has(spec));
  return { specs: again.length > 0 ? again : [...specs] };
}

function baseTitle(fullTitle: string): string {
  return fullTitle.replace(REPEAT_SUFFIX, "");
}

/** The requested spec a reported path names; the only one when it names none. */
function specResolver(
  specs: readonly string[],
): (reported: string | undefined) => string | undefined {
  const bySpec = new Map(specs.map((spec) => [spec.replace(/^\.\//, ""), spec]));
  return (reported) =>
    reported === undefined
      ? specs.length === 1
        ? specs[0]
        : undefined
      : bySpec.get(normalizePath(reported).replace(/^\.\//, ""));
}

/** Last state of each test of the run; a repeated test failed when one copy did. */
function statesOf(
  result: CypressRunResult,
  specs: readonly string[],
): Map<string, Map<string, State>> {
  const specOf = specResolver(specs);
  const states = new Map<string, Map<string, State>>();
  for (const test of [
    ...result.tests,
    // A failed hook is a failure without a test of its own.
    ...result.failures.map((failure) => ({ ...failure, state: "failed" as const })),
  ]) {
    const spec = specOf(test.spec);
    if (!spec || (test.state !== "passed" && test.state !== "failed")) continue;
    const tests = states.get(spec) ?? new Map<string, State>();
    const title = baseTitle(test.fullTitle);
    if (tests.get(title) !== "failed") tests.set(title, test.state);
    states.set(spec, tests);
  }
  return states;
}

function compare(
  before: HistoryFile["specs"],
  now: ReadonlyMap<string, ReadonlyMap<string, State>>,
): RunComparison | undefined {
  const comparison = {
    fixed: [] as string[],
    stillFailing: [] as string[],
    newlyFailing: [] as string[],
  };
  for (const [spec, tests] of now) {
    const earlier = new Map(Object.entries(before[spec] ?? {}));
    for (const [title, state] of tests) {
      const previous = earlier.get(title);
      if (previous === undefined) continue;
      if (state === "failed") {
        comparison[previous === "failed" ? "stillFailing" : "newlyFailing"].push(title);
      } else if (previous === "failed") {
        comparison.fixed.push(title);
      }
    }
  }
  return Object.values(comparison).some((titles) => titles.length > 0)
    ? comparison
    : undefined;
}
