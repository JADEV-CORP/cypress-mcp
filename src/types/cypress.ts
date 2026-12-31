// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0
/** Raw Mocha JSON reporter output from Cypress */
export interface MochaJsonReport {
  readonly stats: MochaStats;
  readonly tests: readonly MochaTest[];
  readonly pending: readonly MochaTest[];
  readonly failures: readonly MochaTest[];
  readonly passes: readonly MochaTest[];
}

export interface MochaStats {
  readonly suites: number;
  readonly tests: number;
  readonly passes: number;
  readonly pending: number;
  readonly failures: number;
  readonly start: string;
  readonly end: string;
  readonly duration: number;
}

export interface MochaTest {
  readonly title: string;
  readonly fullTitle: string;
  /** Absent for pending tests */
  readonly duration?: number;
  /** Zero-based retry index of the final attempt */
  readonly currentRetry?: number;
  readonly speed?: "slow" | "medium" | "fast";
  readonly err: MochaError;
}

export interface MochaError {
  readonly message?: string;
  readonly stack?: string;
  readonly actual?: string;
  readonly expected?: string;
  readonly showDiff?: boolean;
}

/** Arguments for spawning a Cypress run */
export interface CypressRunArgs {
  /** `--spec` value: one spec, a glob, or a comma-separated list (project relative) */
  readonly spec: string;
  readonly browser?: string;
  readonly headed?: boolean;
  readonly timeout?: number;
  readonly env?: Readonly<Record<string, string>>;
  /** Title substring (testName). Filtered in the browser runtime, or by @cypress/grep without it */
  readonly grep?: string;
  /** Exact full titles to run (file:line targets) */
  readonly titles?: readonly string[];
  /** Register each selected test this many times */
  readonly repeat?: number;
  /** Check the layout of the page each test ends on */
  readonly ui?: boolean;
  /** Component testing (`cypress run --component`) */
  readonly component?: boolean;
  readonly configFile?: string;
  readonly cloud?: CloudRecordArgs;
}

/**
 * Options for recording a run to Cypress Cloud. The record key is never part
 * of these args: Cypress reads it from CYPRESS_RECORD_KEY in the server's
 * environment, so it never passes through the agent.
 */
export interface CloudRecordArgs {
  readonly record: boolean;
  readonly tags?: readonly string[];
  readonly group?: string;
  readonly ciBuildId?: string;
}
