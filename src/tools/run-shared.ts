// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { ToolContext } from "../types/index.js";
import type { CloudRecordArgs, CypressRunArgs } from "../types/cypress.js";
import type { RunProgress } from "../services/reporter-events.js";
import {
  InvalidArgumentError,
  NothingToRunError,
  RunNotFoundError,
} from "../utils/errors.js";
import { affectedSpecs } from "../services/affected.js";
import { assertAppRunning } from "../services/app-server.js";
import { LAST_RUN } from "../services/state-store.js";
import {
  allSpecTargets,
  assertListable,
  resolveTargets,
  type RunTargets,
} from "../services/targets.js";
import { rerunPlan, type RerunPlan } from "../services/test-history.js";
import { displayPath } from "../services/projects.js";

// Descriptions and constraints are kept short: every tool definition is sent
// to the model in every session. Limits that only guard against nonsense (tag
// lengths, ids) are checked in validateRunInput instead.

/** Run options of cypress_run, also set by the CLI's flags. */
export const runOptionsShape = {
  browser: z
    .string()
    .optional()
    .describe(
      "Browser from `cypress info`: chrome, firefox, edge, electron, chrome:beta... Default: the project's",
    ),
  headed: z.boolean().optional().describe("Show the browser"),
  timeout: z
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .optional()
    .describe("ms, default 300000"),
  env: z.record(z.string(), z.string()).optional().describe("Cypress env values"),
};

/**
 * Cypress Cloud recording, in one object: agents rarely record, so the tool
 * definition lists one optional argument instead of four. The record key
 * never appears here: Cypress reads CYPRESS_RECORD_KEY from the server
 * environment. Strict, so a typo such as `recod` fails instead of silently
 * not recording.
 */
export const cloudShape = {
  cloud: z
    .strictObject({
      record: z.boolean().optional(),
      tags: z.array(z.string()).optional(),
      group: z.string().optional(),
      ciBuildId: z.string().optional(),
    })
    .optional()
    .describe(
      "Cypress Cloud: record: true needs projectId and CYPRESS_RECORD_KEY in the server env",
    ),
};

export type CloudInput = NonNullable<z.infer<typeof cloudShape.cloud>>;

/** The fields cypress_run took at the top level before 0.5. */
const MOVED_TO_CLOUD = new Set(["record", "tags", "group", "ciBuildId"]);

/**
 * Message for unknown cypress_run arguments. A caller written for 0.4 sends
 * the Cloud fields at the top level and the description no longer names
 * them, so say where they went. Undefined keeps zod's own message. The SDK
 * puts this text in the tool error the agent reads.
 */
export function unknownRunArguments(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code !== "unrecognized_keys") return undefined;
  const { keys } = issue;
  if (!keys.some((key) => MOVED_TO_CLOUD.has(key))) return undefined;
  const list = keys.map((key) => JSON.stringify(key)).join(", ");
  return `Unrecognized key${keys.length > 1 ? "s" : ""}: ${list}. Cloud options moved in 0.5: pass cloud: {record: true}, with tags, group and ciBuildId inside cloud too.`;
}

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 100;
const MAX_CLOUD_ID_LENGTH = 200;

/** Limits the schema leaves out, with messages the agent can act on. */
function validateRunInput(input: RunInput): void {
  if (
    input.repeat !== undefined &&
    (!Number.isInteger(input.repeat) || input.repeat < 1 || input.repeat > MAX_REPEAT)
  ) {
    throw new InvalidArgumentError(
      `repeat must be a whole number from 1 to ${MAX_REPEAT}.`,
    );
  }
  for (const key of Object.keys(input.env ?? {})) {
    if (key.length === 0) {
      throw new InvalidArgumentError("env keys must not be empty.");
    }
  }
  const cloud = input.cloud ?? {};
  const tags = cloud.tags ?? [];
  if (tags.length > MAX_TAGS) {
    throw new InvalidArgumentError(`At most ${MAX_TAGS} cloud.tags, got ${tags.length}.`);
  }
  for (const tag of tags) {
    if (tag.trim() === "" || tag.includes(",") || tag.length > MAX_TAG_LENGTH) {
      throw new InvalidArgumentError(
        `cloud.tags must be 1 to ${MAX_TAG_LENGTH} characters without commas: ${JSON.stringify(tag)}`,
      );
    }
  }
  for (const [name, value] of [
    ["cloud.group", cloud.group],
    ["cloud.ciBuildId", cloud.ciBuildId],
  ] as const) {
    if (
      value !== undefined &&
      (value.trim() === "" || value.length > MAX_CLOUD_ID_LENGTH)
    ) {
      throw new InvalidArgumentError(
        `${name} must be 1 to ${MAX_CLOUD_ID_LENGTH} characters.`,
      );
    }
  }
}

export interface RunInput {
  /** A spec path, `path:line`, a glob, or several of those; none for every spec */
  spec?: string | string[];
  testName?: string;
  /** A runId, or "last": run its failed tests again */
  rerunFailed?: string;
  /** A git ref: keep only the specs the changes since it affect */
  changed?: string;
  /** Project folder under the server root (monorepos) */
  project?: string;
  component?: boolean;
  repeat?: number;
  /** Check the layout of the page each test ends on */
  ui?: boolean;
  browser?: string;
  headed?: boolean;
  timeout?: number;
  env?: Record<string, string>;
  /** Cypress Cloud recording; the CLI has no Cloud flags */
  cloud?: CloudInput;
}

/** A prepared run: the project it belongs to and the arguments for Cypress. */
export interface PreparedRun {
  readonly ctx: ToolContext;
  /** Project folder relative to the server root, "" at the root */
  readonly prefix: string;
  /** Spec files, project relative */
  readonly specs: readonly string[];
  readonly args: CypressRunArgs;
  /** Notes for the run result, such as a file:line that ran its whole spec */
  readonly notes?: readonly string[];
}

export const MAX_REPEAT = 50;

/** Cloud arguments for `cypress run`; without record: true the rest is ignored. */
export function toCloudArgs(cloud: CloudInput | undefined): CloudRecordArgs | undefined {
  if (!cloud?.record) {
    return undefined;
  }
  return {
    record: true,
    tags: cloud.tags,
    group: cloud.group,
    ciBuildId: cloud.ciBuildId,
  };
}

/**
 * Find the project and the specs, check the browser, then build the
 * `cypress run` arguments. Throws CypressMcpError for anything the caller can
 * fix. Title filters are checked when the run starts: with the wrapper config
 * they need no plugin.
 */
export async function prepareRun(
  root: ToolContext,
  input: RunInput,
): Promise<PreparedRun> {
  validateRunInput(input);
  if (input.rerunFailed !== undefined) {
    return prepareRerun(root, input, input.rerunFailed);
  }
  const inputs =
    input.spec === undefined ? [] : Array.isArray(input.spec) ? input.spec : [input.spec];
  if (inputs.length === 0 && input.component) {
    // The specPattern read from the Cypress config is the e2e one.
    throw new InvalidArgumentError(
      "component needs spec, such as a glob like src/**/*.cy.tsx: without spec, every e2e spec runs.",
    );
  }
  // Without a spec, a monorepo root with several projects throws
  // ProjectRequiredError, which names them.
  const {
    ctx,
    prefix,
    specs: projectSpecs,
  } = await root.projects.select({
    project: input.project,
    specs: inputs,
  });
  let targets =
    inputs.length === 0
      ? await allSpecTargets(ctx, { limit: input.changed === undefined })
      : await resolveTargets(ctx, projectSpecs, (spec) => displayPath(prefix, spec));
  if (targets.byLine && input.testName !== undefined) {
    throw new InvalidArgumentError(
      "Use either testName or a file:line target, not both: file:line already picks the test.",
    );
  }
  if (input.changed !== undefined) {
    targets = await changedTargets(ctx, targets, input.changed, {
      component: input.component,
      everySpec: inputs.length === 0,
    });
  }
  const config = await ctx.configLoader.load();
  // Component tests bring their own dev server.
  if (!input.component) await assertAppRunning(ctx, config);

  return {
    ctx,
    prefix,
    specs: targets.specs,
    args: {
      spec: targets.cypressSpec,
      browser:
        input.browser === undefined
          ? config.defaultBrowser
          : await ctx.processManager.resolveBrowser(input.browser),
      headed: input.headed,
      timeout: input.timeout ?? config.defaultTimeout,
      env: input.env,
      grep: input.testName,
      ...(targets.titles ? { titles: targets.titles } : {}),
      ...(input.repeat !== undefined && input.repeat > 1 ? { repeat: input.repeat } : {}),
      ...(input.ui ? { ui: true } : {}),
      ...(input.component ? { component: true } : {}),
      configFile: config.cypressConfigFile,
      cloud: toCloudArgs(input.cloud),
    },
    ...(targets.notes ? { notes: targets.notes } : {}),
  };
}

/** Files named in a note about changes; more are counted. */
const MAX_NAMED_FILES = 5;

/** The targets that the git changes since `since` affect, with notes on how it was decided. */
async function changedTargets(
  ctx: ToolContext,
  targets: RunTargets,
  since: string,
  { component = false, everySpec }: { component?: boolean; everySpec: boolean },
): Promise<RunTargets> {
  if (targets.byLine) {
    throw new InvalidArgumentError(
      "changed picks whole specs: pass it without file:line targets.",
    );
  }
  const found = await affectedSpecs(ctx, targets.specs, since, component);
  if (found.changed === 0) {
    throw new NothingToRunError(`Nothing changed since ${since}: no spec to run.`);
  }
  const unlinked =
    found.unlinked.length > 0
      ? `no spec imports ${nameFiles(found.unlinked)}, so a page that uses ${found.unlinked.length === 1 ? "it" : "them"} may need its spec run too`
      : undefined;
  if (found.specs.length === 0) {
    throw new NothingToRunError(
      `${count(found.changed, "file")} changed since ${since}, but no spec could be linked to ${found.changed === 1 ? "it" : "them"}: ${unlinked ?? "nothing to run"}.`,
      unlinked !== undefined,
    );
  }
  assertListable(found.specs);

  const all = found.specs.length === targets.specs.length;
  const why = found.shared ? `: every spec loads ${nameFiles([found.shared])}` : "";
  return {
    specs: found.specs,
    cypressSpec: all ? targets.cypressSpec : found.specs.join(","),
    notes: [
      ...(targets.notes ?? []),
      `${count(found.changed, "file")} changed since ${since}, ${found.specs.length} of ${count(targets.specs.length, "spec")} affected${why}`,
      // Nothing is left to run when the whole project does.
      ...(unlinked && !(all && everySpec) ? [unlinked] : []),
    ],
  };
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** File names on one line, whatever characters git allowed in them. */
function nameFiles(files: readonly string[]): string {
  const named = files
    .slice(0, MAX_NAMED_FILES)
    .map((file) => file.replace(/[\u0000-\u001f\u007f]/g, "?"));
  const more = files.length - named.length;
  return `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * The failed tests of an earlier run, with that run's options unless the call
 * sets its own. A runId is one of this server's runs; "last" also finds the
 * last run of another process, which is how the CLI does it.
 */
async function prepareRerun(
  root: ToolContext,
  input: RunInput,
  runId: string,
): Promise<PreparedRun> {
  for (const key of ["spec", "testName", "changed"] as const) {
    if (input[key] !== undefined) {
      throw new InvalidArgumentError(
        `Use either rerunFailed or ${key}, not both: rerunFailed picks the tests.`,
      );
    }
  }
  const record = root.stateStore.getRun(runId);
  if (!record && runId !== LAST_RUN) {
    throw new RunNotFoundError(runId, root.stateStore.runIds());
  }

  let ctx: ToolContext;
  let prefix: string;
  let plan: RerunPlan | undefined;
  let before: Partial<CypressRunArgs>;
  const notes: string[] = [];
  if (record) {
    ctx = root.projects.context(record.projectRoot);
    prefix = record.prefix;
    plan = rerunPlan(record.result, record.specs);
    before = record.args;
  } else {
    ({ ctx, prefix } = await root.projects.select({ project: input.project }));
    const last = await ctx.history.lastRun();
    if (!last) throw new RunNotFoundError(runId, []);
    plan = last.plan;
    before = { browser: last.browser, component: last.component };
    const missing = (last.envKeys ?? []).filter((key) => input.env?.[key] === undefined);
    if (missing.length > 0) {
      notes.push(
        `that run had env values that are not kept on disk: ${missing.join(", ")}. Pass them again if the tests need them`,
      );
    }
  }
  if (!plan) {
    throw new NothingToRunError(
      `${record ? record.runId : "The last run"} had no failed test: nothing to run again.`,
    );
  }

  // A spec can be renamed or deleted between the two runs.
  const specs = await Promise.all(
    plan.specs.map((spec) => ctx.specFinder.resolveSpec(spec)),
  );
  assertListable(specs);
  const config = await ctx.configLoader.load();
  const component = input.component ?? before.component;
  if (!component) await assertAppRunning(ctx, config);

  let { titles } = plan;
  if (!titles) {
    notes.push("a failed title cannot repeat what went wrong there, so whole specs ran");
  } else if (titles.length > 1 && (!config.failureContext || ctx.wrapperDisabled)) {
    titles = undefined;
    notes.push(
      "several tests failed and failure context is off for this project, so whole specs ran",
    );
  }
  return {
    ctx,
    prefix,
    specs,
    args: {
      spec: specs.join(","),
      browser:
        input.browser === undefined
          ? (before.browser ?? config.defaultBrowser)
          : await ctx.processManager.resolveBrowser(input.browser),
      headed: input.headed ?? before.headed,
      timeout: input.timeout ?? before.timeout ?? config.defaultTimeout,
      env: input.env ?? before.env,
      ...(titles ? { titles } : {}),
      ...(input.repeat !== undefined && input.repeat > 1 ? { repeat: input.repeat } : {}),
      ...((input.ui ?? before.ui) ? { ui: true } : {}),
      ...(component ? { component: true } : {}),
      configFile: config.cypressConfigFile,
      // Recording is asked for run by run.
      cloud: toCloudArgs(input.cloud),
    },
    ...(notes.length > 0 ? { notes } : {}),
  };
}

export interface ProgressNotifier {
  /** Undefined when the client did not ask for progress */
  readonly onProgress?: (progress: RunProgress) => void;
  /**
   * Resolves once every notification sent so far is written. Call it before
   * returning the result: a client drops progress that arrives after the
   * response, and a fast run reports several tests in one stdout chunk.
   */
  flush(): Promise<void>;
}

/**
 * Sends `notifications/progress` for the request when the client asked for
 * progress (gave a progressToken). Each notification carries a higher
 * progress value than the last, as the protocol requires.
 */
export function progressNotifier(request?: ServerContext): ProgressNotifier {
  const progressToken = request?.mcpReq._meta?.progressToken;
  if (!request || progressToken === undefined) {
    return { flush: () => Promise.resolve() };
  }

  const pending = new Set<Promise<void>>();
  let last = -1;
  const onProgress = (progress: RunProgress): void => {
    if (progress.completed <= last) {
      return;
    }
    last = progress.completed;
    const sent = request.mcpReq
      .notify({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: progress.completed,
          ...(progress.total === undefined ? {} : { total: progress.total }),
          message: progress.message,
        },
      })
      .catch(() => {
        // The client went away; the run itself is unaffected.
      });
    pending.add(sent);
    void sent.finally(() => pending.delete(sent));
  };

  return {
    onProgress,
    flush: async () => {
      await Promise.all([...pending]);
    },
  };
}
