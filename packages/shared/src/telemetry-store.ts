import type { DatabaseSync } from "node:sqlite";
import { type StatementCache, createStatementCache } from "./sqlite-helpers.js";
import { type TelemetrySample, type TelemetrySampleInput, TelemetrySampleSchema } from "./types.js";

/** History of host measurements (CPU, memory, disk, network). Used through `RegistryStore`. */
export class TelemetryStore {
  private readonly stmt: StatementCache;
  private writeVersion = 0;

  constructor(db: DatabaseSync) {
    this.stmt = createStatementCache(db);
  }

  /** Goes up with every change to the history, so that caches know when to read it again. */
  getWriteVersion(): number {
    return this.writeVersion;
  }

  record(sample: TelemetrySampleInput): void {
    const parsed = TelemetrySampleSchema.parse(sample);
    this.stmt(
      `INSERT OR REPLACE INTO telemetry_samples (
          collected_at,
          cpu_percent, cpu_user_percent, cpu_system_percent, cpu_iowait_percent, cpu_steal_percent,
          load_1m, load_5m, load_15m,
          memory_used_mb, memory_total_mb, memory_percent,
          swap_used_mb, swap_total_mb, swap_percent,
          disk_used_gb, disk_total_gb, disk_percent,
          disk_read_kbps, disk_write_kbps, net_rx_kbps, net_tx_kbps,
          psi_cpu_some10, psi_memory_some10, psi_io_some10
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )`,
    ).run(
        parsed.collectedAt,
        parsed.cpuPercent,
        parsed.cpuUserPercent,
        parsed.cpuSystemPercent,
        parsed.cpuIowaitPercent,
        parsed.cpuStealPercent,
        parsed.load1m,
        parsed.load5m,
        parsed.load15m,
        parsed.memoryUsedMb,
        parsed.memoryTotalMb,
        parsed.memoryPercent,
        parsed.swapUsedMb,
        parsed.swapTotalMb,
        parsed.swapPercent,
        parsed.diskUsedGb,
        parsed.diskTotalGb,
        parsed.diskPercent,
        parsed.diskReadKbPerSec,
        parsed.diskWriteKbPerSec,
        parsed.netRxKbPerSec,
        parsed.netTxKbPerSec,
        parsed.psiCpuSome10,
        parsed.psiMemorySome10,
        parsed.psiIoSome10,
      );
    this.writeVersion += 1;
  }

  list(options?: {
    sinceIso?: string | undefined;
    limit?: number | undefined;
  }): TelemetrySample[] {
    const defaultLimit = options?.sinceIso ? 25_000 : 3_000;
    const limit = Math.min(
      Math.max(Math.trunc(options?.limit ?? defaultLimit), 1),
      25_000,
    );
    const rows = (
      options?.sinceIso
        ? this.stmt(
            `SELECT * FROM (
              SELECT * FROM telemetry_samples
              WHERE collected_at >= ?
              ORDER BY collected_at DESC
              LIMIT ?
            ) ORDER BY collected_at ASC`,
          ).all(options.sinceIso, limit)
        : this.stmt(
            `SELECT * FROM (
              SELECT * FROM telemetry_samples
              ORDER BY collected_at DESC
              LIMIT ?
            ) ORDER BY collected_at ASC`,
          ).all(limit)
    ) as Array<Record<string, unknown>>;

    // Rows are schema-validated on write in `record`, so skip the
    // per-row zod parse and map columns straight into the TelemetrySample shape.
    return rows.map((row) => ({
      collectedAt: String(row.collected_at),
      cpuPercent: Number(row.cpu_percent),
      cpuUserPercent:
        row.cpu_user_percent === null ? null : Number(row.cpu_user_percent),
      cpuSystemPercent:
        row.cpu_system_percent === null ? null : Number(row.cpu_system_percent),
      cpuIowaitPercent:
        row.cpu_iowait_percent === null ? null : Number(row.cpu_iowait_percent),
      cpuStealPercent:
        row.cpu_steal_percent === null ? null : Number(row.cpu_steal_percent),
      load1m: Number(row.load_1m),
      load5m: row.load_5m === null ? null : Number(row.load_5m),
      load15m: row.load_15m === null ? null : Number(row.load_15m),
      memoryUsedMb: Number(row.memory_used_mb),
      memoryTotalMb: Number(row.memory_total_mb),
      memoryPercent: Number(row.memory_percent),
      swapUsedMb: row.swap_used_mb === null ? null : Number(row.swap_used_mb),
      swapTotalMb:
        row.swap_total_mb === null ? null : Number(row.swap_total_mb),
      swapPercent: row.swap_percent === null ? null : Number(row.swap_percent),
      diskUsedGb: Number(row.disk_used_gb),
      diskTotalGb: Number(row.disk_total_gb),
      diskPercent: Number(row.disk_percent),
      diskReadKbPerSec:
        row.disk_read_kbps === null ? null : Number(row.disk_read_kbps),
      diskWriteKbPerSec:
        row.disk_write_kbps === null ? null : Number(row.disk_write_kbps),
      netRxKbPerSec:
        row.net_rx_kbps === null ? null : Number(row.net_rx_kbps),
      netTxKbPerSec:
        row.net_tx_kbps === null ? null : Number(row.net_tx_kbps),
      psiCpuSome10:
        row.psi_cpu_some10 === null ? null : Number(row.psi_cpu_some10),
      psiMemorySome10:
        row.psi_memory_some10 === null ? null : Number(row.psi_memory_some10),
      psiIoSome10:
        row.psi_io_some10 === null ? null : Number(row.psi_io_some10),
    }));
  }

  prune(olderThanIso: string): number {
    const res = this.stmt(
      "DELETE FROM telemetry_samples WHERE collected_at < ?",
    ).run(olderThanIso);
    const pruned = Number(res.changes ?? 0);
    if (pruned > 0) {
      this.writeVersion += 1;
    }
    return pruned;
  }
}
