import { connectLocalEngine, type DaemonStatus, getDaemonStatus } from "@eevee/engine";
import type { ReadinessArea, ReadinessIssue, SystemDiagnosticsResponse } from "@eevee/protocol";
import type { Command } from "commander";
import { CliExitError, EXIT_ERROR, formatCliError, printResult } from "../command-helpers.ts";
import { formatDaemonStatus } from "../lifecycle.ts";

const READINESS_AREA_ORDER: readonly ReadinessArea[] = [
  "engine",
  "router_model",
  "worker_model",
  "auth",
  "workspace",
];

export type DoctorReport = {
  readonly ready: boolean;
  readonly reachable: boolean;
  readonly daemon: DaemonStatus;
  readonly issues: readonly ReadinessIssue[];
  readonly diagnostics?: SystemDiagnosticsResponse;
};

function formatUptime(uptimeMs: number): string {
  const totalSeconds = Math.floor(uptimeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatReadinessIssues(issues: readonly ReadinessIssue[]): string[] {
  if (issues.length === 0) return ["Readiness: all checks passed."];
  const byArea = new Map<ReadinessArea, ReadinessIssue[]>();
  for (const issue of issues) {
    const bucket = byArea.get(issue.area);
    if (bucket === undefined) {
      byArea.set(issue.area, [issue]);
    } else {
      bucket.push(issue);
    }
  }

  const lines: string[] = ["Readiness issues:"];
  for (const area of READINESS_AREA_ORDER) {
    const bucket = byArea.get(area);
    if (bucket === undefined || bucket.length === 0) continue;
    lines.push(`  [${area}]`);
    for (const issue of bucket) {
      lines.push(`    - ${issue.code}: ${issue.message}`);
    }
  }
  return lines;
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    report.ready ? "Status: READY" : `Status: NOT READY (${report.issues.length} issue(s))`,
    `Daemon: ${formatDaemonStatus(report.daemon)}`,
    ...formatReadinessIssues(report.issues),
  ];

  if (report.diagnostics !== undefined) {
    const diag = report.diagnostics;
    lines.push(
      "",
      "Diagnostics:",
      `  Data dir: ${diag.dataDir}`,
      `  Uptime: ${formatUptime(diag.uptimeMs)}`,
    );
    if (diag.projects.length === 0) {
      lines.push("  Projects: none.");
    } else {
      lines.push(`  Projects (${diag.projects.length}):`);
      for (const project of diag.projects) {
        const activeTickets = project.activeTickets ?? 0;
        const totalTickets = project.totalTickets ?? 0;
        const pendingInbox = project.pendingInbox ?? 0;
        const dreamerSummary =
          project.dreamer !== undefined
            ? `dreamer: ${project.dreamer.state} (${project.dreamer.reason})`
            : `dreamerRunning=${project.dreamerRunning}`;
        lines.push(
          `    - ${project.id} (${project.title}) [${project.state}] — activeTickets=${activeTickets}, totalTickets=${totalTickets}, pendingInbox=${pendingInbox}, ${dreamerSummary}`,
        );
      }
    }
  }

  return lines.join("\n");
}

export async function inspectDoctor(env: NodeJS.ProcessEnv): Promise<DoctorReport> {
  const daemon = await getDaemonStatus({ env });
  try {
    const { client } = await connectLocalEngine(env);
    const [readiness, diagnostics] = await Promise.all([client.ready(), client.getDiagnostics()]);
    return {
      ready: readiness.ready,
      reachable: true,
      daemon,
      issues: readiness.issues,
      diagnostics,
    };
  } catch (error) {
    return {
      ready: false,
      reachable: false,
      daemon,
      issues: [
        {
          code: "engine_unreachable",
          area: "engine",
          message: formatCliError(error, false),
        },
      ],
    };
  }
}

export function registerDoctorCommands(program: Command, env: NodeJS.ProcessEnv): void {
  program
    .command("doctor")
    .description("Check Engine status, readiness issues, and system diagnostics")
    .option("--json", "Output JSON")
    .action(async (options: { json?: boolean }) => {
      const report = await inspectDoctor(env);
      printResult(report, options, formatDoctorReport);
      if (!report.ready) {
        throw new CliExitError(EXIT_ERROR, "", { printed: true });
      }
    });
}
