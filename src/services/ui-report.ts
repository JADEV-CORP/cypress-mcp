// Copyright (c) 2026 JADEV GROUP SARL
// SPDX-License-Identifier: Apache-2.0

// Turns the layout checks the browser sent, one per test, into one report for
// the run. Tests often end on the same page, some at several viewports, so a
// fault is listed once with the tests and viewports that saw it.
import type {
  CypressRunResult,
  UiFinding,
  UiReport,
  UiSeverity,
} from "../types/results.js";
import type { ContextPayload, UiPayload } from "./run-workspace.js";

const SEVERITY_ORDER: Readonly<Record<UiSeverity, number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

/** The result with the layout check of its tests, when the run asked for it. */
export function attachUiReport(
  result: CypressRunResult,
  payloads: readonly ContextPayload[],
  requested: boolean | undefined,
): CypressRunResult {
  return requested ? { ...result, ui: buildUiReport(payloads) } : result;
}

/** Exported for tests. */
export function buildUiReport(payloads: readonly ContextPayload[]): UiReport {
  // With retries a test sends one check per attempt: the last one counts.
  const last = new Map<string, { title: string; ui: UiPayload }>();
  for (const { spec, title, ui } of payloads) {
    if (ui) last.set(`${spec ?? ""}\n${title}`, { title, ui });
  }

  const findings = new Map<
    string,
    UiFinding & { viewports: string[]; tests: string[] }
  >();
  const failed: { test: string; error: string }[] = [];
  let checked = 0;
  let withoutPage = 0;
  let partial = 0;
  let undecided = 0;
  let frames = 0;
  let more = 0;

  for (const { title, ui } of last.values()) {
    if (ui.skipped === "no page") {
      withoutPage++;
      continue;
    }
    if (ui.skipped !== undefined) {
      failed.push({ test: title, error: String(ui.error ?? ui.skipped) });
      continue;
    }
    checked++;
    if (ui.partial) partial++;
    undecided += ui.undecided ?? 0;
    frames += ui.frames ?? 0;
    more += ui.more ?? 0;
    for (const entry of ui.findings ?? []) {
      const url = String(ui.url ?? "");
      const viewport = String(ui.viewport ?? "");
      const key = [url, entry.kind, entry.element].join("\n");
      const known = findings.get(key);
      if (known) {
        if (!known.tests.includes(title)) known.tests.push(title);
        if (!known.viewports.includes(viewport)) known.viewports.push(viewport);
        continue;
      }
      findings.set(key, {
        kind: String(entry.kind),
        severity: severityOf(entry.severity),
        element: String(entry.element),
        text: String(entry.text),
        message: String(entry.message),
        url,
        viewports: [viewport],
        tests: [title],
      });
    }
  }

  return {
    checked,
    withoutPage,
    failed,
    partial,
    undecided,
    frames,
    more,
    findings: [...findings.values()].sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
    ),
  };
}

function severityOf(value: string): UiSeverity {
  return value === "error" || value === "warning" ? value : "info";
}
