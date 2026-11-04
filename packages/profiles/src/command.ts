import { statSync } from "node:fs";
import type { LoadedProfile } from "./loader.js";
import {
  isProfileFile,
  layoutErrors,
  listProfileFiles,
  loadProfile,
  ProfileError,
} from "./loader.js";
import type { ValidationError } from "./types.js";

export interface FileReport {
  readonly path: string;
  readonly ok: boolean;
  readonly errors: readonly ValidationError[];
}

export interface ValidateReport {
  readonly files: readonly FileReport[];
  readonly checked: number;
  readonly failed: number;
}

export interface ValidateResult {
  readonly ok: boolean;
  readonly report: ValidateReport;
}

/**
 * The work behind `retrysafe profile validate`. Each path is a profile file or a directory of
 * them. Files inside a directory must also sit at <provider>/<operation>.yaml and be unique.
 * ok is false when any file fails, or when no profile file was found at all.
 */
export function validateCommand(paths: readonly string[]): ValidateResult {
  const reports = new Map<string, ValidationError[]>();
  const record = (path: string, errors: readonly ValidationError[]) => {
    reports.set(path, [...(reports.get(path) ?? []), ...errors]);
  };

  for (const target of paths) {
    let isDir: boolean;
    try {
      isDir = statSync(target).isDirectory();
    } catch (error) {
      record(target, [{ path: "$", message: `cannot read path: ${String(error)}` }]);
      continue;
    }
    const files = isDir ? listProfileFiles(target) : [target];
    const loaded: LoadedProfile[] = [];
    for (const file of files) {
      if (!isDir && !isProfileFile(file)) {
        record(file, [{ path: "$", message: "not a .yaml or .yml file" }]);
        continue;
      }
      try {
        loaded.push({ path: file, profile: loadProfile(file) });
        record(file, []);
      } catch (error) {
        if (error instanceof ProfileError) record(file, error.errors);
        else throw error;
      }
    }
    if (isDir) {
      for (const [file, errors] of layoutErrors(target, loaded)) record(file, errors);
    }
  }

  const files: FileReport[] = [...reports].map(([path, errors]) => ({
    path,
    ok: errors.length === 0,
    errors,
  }));
  const failed = files.filter((f) => !f.ok).length;
  const ok = failed === 0 && files.length > 0;
  return { ok, report: { files, checked: files.length, failed } };
}

/** Plain-text rendering of a report, one line per problem. */
export function formatReport(report: ValidateReport): string {
  if (report.checked === 0) return "No profile files found.";
  const lines: string[] = [];
  for (const file of report.files) {
    if (file.ok) lines.push(`ok    ${file.path}`);
    else {
      lines.push(`FAIL  ${file.path}`);
      for (const e of file.errors) lines.push(`        ${e.path}: ${e.message}`);
    }
  }
  lines.push(
    report.failed === 0
      ? `${report.checked} profile(s) valid.`
      : `${report.failed} of ${report.checked} profile(s) invalid.`,
  );
  return lines.join("\n");
}
