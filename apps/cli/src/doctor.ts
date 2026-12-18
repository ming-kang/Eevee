import { stat } from "node:fs/promises";
import {
  dataDirLayout,
  ENGINE_VERSION,
  type EngineRuntimeState,
  resolveDataDir,
} from "@eevee/engine/runtime";
import type { ReadinessIssue, ReadinessReport } from "@eevee/protocol";
import { API_PREFIX } from "@eevee/protocol";
import { type Crash, listRecentCrashes } from "./crashes.ts";
import {
  getEngineStatus,
  meetsNodeRequirement,
  portFromUrl,
  REQUIRED_NODE_VERSION,
} from "./lifecycle.ts";

type DoctorCrashEntry = {
  readonly at: string;
  readonly pid: number;
  readonly kind: Crash["kind"];
  readonly reported: boolean;
};

type DoctorReadiness =
  | {
      readonly checked: false;
      readonly reason: string;
    }
  | {
      readonly checked: true;
      readonly ready: boolean;
      readonly issues: readonly ReadinessIssue[];
      readonly error?: string;
    };

type DoctorReport = {
  readonly ok: boolean;
  readonly node: {
    readonly version: string;
    readonly required: string;
    readonly ok: boolean;
  };
  readonly dataDir: {
    readonly path: string;
    readonly exists: boolean;
  };
  readonly engine: {
    readonly running: boolean;
    readonly version: string;
    readonly pid?: number;
    readonly url?: string;
    readonly port?: number;
  };
  readonly crashes: readonly DoctorCrashEntry[];
  readonly readiness: DoctorReadiness;
};

type DoctorOptions = {
  readonly json?: boolean;
  readonly nodeVersion?: string;
  readonly getStatus?: (env: NodeJS.ProcessEnv) => Promise<EngineRuntimeState | undefined>;
  readonly fetch?: typeof globalThis.fetch;
};

function isReadinessIssue(value: unknown): value is ReadinessIssue {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "area" in value &&
    typeof value.area === "string"
  );
}

function isReadinessReport(value: unknown): value is ReadinessReport {
  return (
    typeof value === "object" &&
    value !== null &&
    "ready" in value &&
    typeof value.ready === "boolean" &&
    "issues" in value &&
    Array.isArray(value.issues) &&
    value.issues.every(isReadinessIssue)
  );
}

async function checkDirectoryExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function fetchReadiness(
  url: string,
  fetchFn: typeof globalThis.fetch,
): Promise<DoctorReadiness> {
  try {
    const response = await fetchFn(`${url}${API_PREFIX}/ready`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) {
      return {
        checked: true,
        ready: false,
        issues: [],
        error: `HTTP ${response.status} from ${API_PREFIX}/ready`,
      };
    }
    const body: unknown = await response.json();
    if (!isReadinessReport(body)) {
      return {
        checked: true,
        ready: false,
        issues: [],
        error: "Invalid readiness response payload",
      };
    }
    return {
      checked: true,
      ready: body.ready,
      issues: body.issues,
    };
  } catch (error) {
    return {
      checked: true,
      ready: false,
      issues: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runDoctor(
  env: NodeJS.ProcessEnv,
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const nodeVersion = options.nodeVersion ?? process.version;
  const nodeOk = meetsNodeRequirement(nodeVersion);
  const layout = dataDirLayout(resolveDataDir(env));
  const dataDirExists = await checkDirectoryExists(layout.root);
  const getStatus = options.getStatus ?? getEngineStatus;
  const state = await getStatus(env);
  const crashes: DoctorCrashEntry[] = listRecentCrashes(layout.root).map((crash) => ({
    at: new Date(crash.at).toISOString(),
    pid: crash.pid,
    kind: crash.kind,
    reported: crash.reported === true,
  }));

  const port = state ? portFromUrl(state.url) : undefined;
  const engine = state
    ? {
        running: true,
        version: ENGINE_VERSION,
        pid: state.pid,
        url: state.url,
        ...(port !== undefined ? { port } : {}),
      }
    : {
        running: false,
        version: ENGINE_VERSION,
      };

  const readiness: DoctorReadiness = state
    ? await fetchReadiness(state.url, options.fetch ?? globalThis.fetch)
    : { checked: false, reason: "Engine is stopped" };

  const ok = nodeOk && (!readiness.checked || (readiness.error === undefined && readiness.ready));

  return {
    ok,
    node: {
      version: nodeVersion,
      required: REQUIRED_NODE_VERSION,
      ok: nodeOk,
    },
    dataDir: {
      path: layout.root,
      exists: dataDirExists,
    },
    engine,
    crashes,
    readiness,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(
    `[${report.node.ok ? "ok" : "fail"}] Node.js ${report.node.version} (requires ${report.node.required})`,
  );
  lines.push(
    `[${report.dataDir.exists ? "ok" : "info"}] Data directory: ${report.dataDir.path}${report.dataDir.exists ? "" : " (not created yet)"}`,
  );
  if (report.engine.running) {
    lines.push(
      `[ok] Engine: running at ${report.engine.url} (pid ${report.engine.pid}, v${report.engine.version})`,
    );
  } else {
    lines.push(`[info] Engine: stopped (v${report.engine.version})`);
  }

  if (report.crashes.length === 0) {
    lines.push("[ok] Crash log: no recent crashes");
  } else {
    lines.push(`[warn] Crash log: ${report.crashes.length} recent crash(es)`);
    for (const crash of report.crashes) {
      lines.push(`  - ${crash.at} (pid ${crash.pid}, ${crash.kind})`);
    }
  }

  if (!report.readiness.checked) {
    lines.push(`[info] Readiness: skipped (${report.readiness.reason})`);
  } else if (report.readiness.error) {
    lines.push(`[fail] Readiness: ${report.readiness.error}`);
  } else if (report.readiness.ready) {
    lines.push("[ok] Readiness: ready (models, auth, workspaces, engine)");
  } else {
    lines.push(`[warn] Readiness: ${report.readiness.issues.length} issue(s)`);
    for (const issue of report.readiness.issues) {
      lines.push(`  - [${issue.area}] ${issue.message}`);
    }
  }

  return lines.join("\n");
}

export async function printDoctor(
  env: NodeJS.ProcessEnv,
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const report = await runDoctor(env, options);
  if (options.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(formatDoctorReport(report));
  }
  if (!report.ok) process.exitCode = 1;
  return report;
}
