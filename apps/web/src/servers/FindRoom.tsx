import { useCallback, useRef, useState } from "react";
import type { FleetRecommendRequest, FleetRecommendResponse } from "../api";
import { Search, ShieldCheck } from "../components/Icons";
import { Notice } from "../components/Notice";
import { SectionHeading, buttonPrimary, buttonSecondary } from "../components/PageHeader";
import { TextField } from "../components/TextField";
import { errorMessage } from "../errors";
import { formatMbRoom, formatMcpuRoom } from "../fleet-display";
import { MAIN_SERVER_ID } from "../server/routes";
import { useMainApi, useServers } from "../server/ServersProvider";
import { Badge } from "./Badge";
import { OpenServerLink } from "./OpenServerLink";

/** Suggests the server with the most room for a new app. */
export function FindRoom() {
  const api = useMainApi();
  const { servers } = useServers();
  const findServer = (id: string, isMain?: boolean) =>
    servers.find((s) => s.id === (isMain ? MAIN_SERVER_ID : id));
  const [findCpu, setFindCpu] = useState("0.5");
  const [findRamMb, setFindRamMb] = useState(512);
  const [findPostgres, setFindPostgres] = useState(false);
  const [findRedis, setFindRedis] = useState(false);
  const [findTemplate, setFindTemplate] = useState<"" | "t3-code">("");
  const [findArch, setFindArch] = useState<"" | "amd64" | "arm64">("");
  const [findDiskMb, setFindDiskMb] = useState(768);
  const [recommendBusy, setRecommendBusy] = useState(false);
  const [recommendError, setRecommendError] = useState<string | null>(null);
  const [recommendation, setRecommendation] = useState<FleetRecommendResponse | null>(
    null,
  );
  const recommendSeqRef = useRef(0);

  const invalidateRecommendation = useCallback(() => {
    recommendSeqRef.current += 1;
    setRecommendation(null);
    setRecommendError(null);
    setRecommendBusy(false);
  }, []);

  const applyPreset = (preset: "default" | "pg" | "pg-redis" | "t3") => {
    invalidateRecommendation();
    if (preset === "default") {
      setFindTemplate("");
      setFindCpu("0.5");
      setFindRamMb(512);
      setFindPostgres(false);
      setFindRedis(false);
      setFindDiskMb(768);
    } else if (preset === "pg") {
      setFindTemplate("");
      setFindCpu("0.5");
      setFindRamMb(512);
      setFindPostgres(true);
      setFindRedis(false);
      setFindDiskMb(1280);
    } else if (preset === "pg-redis") {
      setFindTemplate("");
      setFindCpu("0.5");
      setFindRamMb(512);
      setFindPostgres(true);
      setFindRedis(true);
      setFindDiskMb(1536);
    } else {
      setFindTemplate("t3-code");
      setFindCpu("2");
      setFindRamMb(4096);
      setFindPostgres(false);
      setFindRedis(false);
      setFindDiskMb(4096);
    }
  };

  const handleFindRoom = useCallback(async () => {
    const seq = ++recommendSeqRef.current;
    setRecommendBusy(true);
    setRecommendError(null);
    setRecommendation(null);
    try {
      const companions: Array<{ type: "postgres" | "redis" }> = [];
      if (findPostgres) companions.push({ type: "postgres" });
      if (findRedis) companions.push({ type: "redis" });
      const payload: FleetRecommendRequest = {
        sourceType: findTemplate === "t3-code" ? "git" : "image",
        ...(findTemplate ? { template: findTemplate } : {}),
        cpuLimit: findCpu,
        memoryLimitMb: findRamMb,
        companions,
        requiredArch: findArch || null,
        diskRequirements: [
          { role: "docker", peakGrowthMb: Math.max(128, Math.round(findDiskMb * 0.65)) },
          { role: "app_data", peakGrowthMb: Math.max(64, Math.round(findDiskMb * 0.35)) },
        ],
      };
      const res = await api.recommendFleetPlacement(payload);
      if (recommendSeqRef.current !== seq) return;
      setRecommendation(res);
    } catch (err) {
      if (recommendSeqRef.current !== seq) return;
      setRecommendation(null);
      setRecommendError(errorMessage(err, "Could not calculate server fit."));
    } finally {
      if (recommendSeqRef.current === seq) {
        setRecommendBusy(false);
      }
    }
  }, [findCpu, findRamMb, findPostgres, findRedis, findTemplate, api, findArch, findDiskMb]);

  return (
    <div className="space-y-5">
      <div className="surface-panel p-5 space-y-4">
        <SectionHeading title="Describe the new app" />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => applyPreset("default")}
            className={buttonSecondary}
          >
            Default app (0.5 CPU / 512 MiB)
          </button>
          <button
            type="button"
            onClick={() => applyPreset("pg")}
            className={buttonSecondary}
          >
            App + Postgres
          </button>
          <button
            type="button"
            onClick={() => applyPreset("pg-redis")}
            className={buttonSecondary}
          >
            App + Postgres + Redis
          </button>
          <button
            type="button"
            onClick={() => applyPreset("t3")}
            className={buttonSecondary}
          >
            T3 Code (2 CPU / 4 GiB)
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <TextField
            label="App CPU limit (cores)"
            type="text"
            mono
            value={findCpu}
            onChange={(value) => {
              invalidateRecommendation();
              setFindCpu(value);
            }}
          />
          <TextField
            label="App RAM limit (MiB)"
            type="number"
            min={64} max={131072}
            mono
            value={findRamMb}
            onChange={(value) => {
              invalidateRecommendation();
              setFindRamMb(Number(value) || 512);
            }}
          />
          <TextField
            label="Estimated disk needed (MiB)"
            type="number"
            min={128}
            mono
            value={findDiskMb}
            onChange={(value) => {
              invalidateRecommendation();
              setFindDiskMb(Number(value) || 768);
            }}
          />
          <label className="block space-y-1 text-xs">
            <span className="text-muted">Required CPU chip</span>
            <select
              value={findArch}
              onChange={(e) => {
                invalidateRecommendation();
                setFindArch(e.target.value as "" | "amd64" | "arm64");
              }}
              className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
            >
              <option value="">Any chip</option>
              <option value="amd64">amd64 (x86_64)</option>
              <option value="arm64">arm64 (ARM)</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-sm text-fg-2">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={findPostgres}
              onChange={(e) => {
                invalidateRecommendation();
                setFindPostgres(e.target.checked);
              }}
            />
            Include Postgres (+0.5 CPU, +256 MiB)
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={findRedis}
              onChange={(e) => {
                invalidateRecommendation();
                setFindRedis(e.target.checked);
              }}
            />
            Include Redis (+0.25 CPU, +128 MiB)
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={recommendBusy}
            onClick={() => void handleFindRoom()}
            className={buttonPrimary}
          >
            <Search className="h-3.5 w-3.5" />
            {recommendBusy ? "Checking servers…" : "Find best server"}
          </button>
          <span className="text-xs text-muted">
            Nothing is reserved. Open the chosen server to deploy.
          </span>
        </div>

        <Notice tone="bad" size="sm">{recommendError}</Notice>
      </div>

      {recommendation && (
        <div className="space-y-4">
          <div className="surface-panel p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-fg">
                {recommendation.shortlist.summary}
              </h3>
              <span className="text-xs text-subtle">
                Checked {recommendation.shortlist.all.length} servers
              </span>
            </div>

            {recommendation.shortlist.recommended ? (
              (() => {
                const top = recommendation.shortlist.recommended!;
                const meta = recommendation.serverMeta[top.serverId];
                const target = findServer(top.serverId, meta?.isLocal);
                return (
                  <div className="rounded-[10px] border border-ok-line bg-ok-soft p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ShieldCheck className="h-4 w-4 text-ok" />
                        <span className="font-semibold text-fg">
                          Best choice: {meta?.label ?? top.serverId}
                        </span>
                        {top.pressureTier === 1 && (
                          <Badge tone="warn" label="Already fairly busy" />
                        )}
                      </div>
                      <p className="text-xs text-fg-2">
                        Room left after placing this app: RAM{" "}
                        <strong>{formatMbRoom(top.room.ramAfterMb)}</strong> · CPU{" "}
                        <strong>{formatMcpuRoom(top.room.cpuAfterMcpu)}</strong> · Disk{" "}
                        <strong>{formatMbRoom(top.room.minDiskAfterMb)}</strong>
                        {top.limitingResource
                          ? ` (tightest: ${top.limitingResource})`
                          : ""}
                      </p>
                    </div>
                    {target && (
                      <OpenServerLink
                        server={target}
                        page="apps"
                        newApp
                        label={`New app on ${target.name}`}
                        className={buttonPrimary}
                      />
                    )}
                  </div>
                );
              })()
            ) : (
              <p className="text-sm text-warn">
                No single server has enough confirmed room right now. One app cannot be split across multiple small servers.
              </p>
            )}
          </div>

          <div className="surface-panel p-5 space-y-3">
            <SectionHeading title="All servers" />
            <div className="divide-y divide-line">
              {recommendation.shortlist.all.map((entry) => {
                const meta = recommendation.serverMeta[entry.serverId];
                const target = findServer(entry.serverId, meta?.isLocal);
                return (
                  <div
                    key={entry.serverId}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-fg">
                          {meta?.label ?? entry.serverId}
                        </span>
                        <Badge
                          tone={entry.verdict === "fit"
                              ? entry.pressureTier === 0
                                ? "ok"
                                : "warn"
                              : entry.verdict === "needs_local_review"
                                ? "warn"
                                : "bad"}
                          label={entry.verdict === "fit"
                            ? entry.pressureTier === 0
                              ? "Fits cleanly"
                              : "Fits with warnings"
                            : entry.verdict === "needs_local_review"
                              ? "Check that server"
                              : "Does not fit"}
                        />
                      </div>
                      {entry.reasons.length > 0 ? (
                        <p className="text-xs text-muted">
                          {entry.reasons.map((r) => r.message).join(" ")}
                        </p>
                      ) : (
                        <p className="text-xs text-muted">
                          Remaining after app: {formatMbRoom(entry.room.ramAfterMb)} RAM,{" "}
                          {formatMcpuRoom(entry.room.cpuAfterMcpu)},{" "}
                          {formatMbRoom(entry.room.minDiskAfterMb)} disk.
                        </p>
                      )}
                    </div>
                    {entry.verdict === "fit" && target && (
                      <OpenServerLink
                        server={target}
                        page="apps"
                        newApp
                        label="New app here"
                        className={buttonSecondary}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
