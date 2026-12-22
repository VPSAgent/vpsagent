import { useEffect, useMemo, useState } from "react";
import type { FleetRecommendRequest, FleetRecommendResponse } from "../api";
import { ChevronRight } from "../components/Icons";
import { Notice } from "../components/Notice";
import { serverErrorMessage } from "../errors";
import { formatRoute } from "../server/routes";
import { useMainApi, useServers } from "../server/ServersProvider";
import { Badge } from "../servers/Badge";
import { PageFallback } from "../shell/PageFallback";
import { buildServerChoices, type ServerChoice } from "./server-choice";

type Kind = "app" | "database";

const KINDS: Record<Kind, { title: string; detail: string; diskMb: number }> = {
  app: { title: "App only", detail: "A website, tool or bot", diskMb: 768 },
  database: { title: "App with a database", detail: "Needs a bit more room", diskMb: 1280 },
};

/** The same limits the form for a new app uses. */
function describeApp(kind: Kind): FleetRecommendRequest {
  const { diskMb } = KINDS[kind];
  return {
    sourceType: "image",
    cpuLimit: "0.5",
    memoryLimitMb: 512,
    companions: kind === "database" ? [{ type: "postgres" }] : [],
    diskRequirements: [
      { role: "docker", peakGrowthMb: Math.round(diskMb * 0.65) },
      { role: "app_data", peakGrowthMb: Math.round(diskMb * 0.35) },
    ],
  };
}

const BADGES: Partial<Record<ServerChoice["fit"], { tone: "ok" | "warn"; label: string }>> = {
  best: { tone: "ok", label: "Suggested" },
  unsure: { tone: "warn", label: "May not fit" },
};

/** First step of a new app when there are several servers: where should it run? */
export function ChooseServerPage() {
  const api = useMainApi();
  const { servers, loading } = useServers();
  const [kind, setKind] = useState<Kind>("app");
  const [answers, setAnswers] = useState<Partial<Record<Kind, FleetRecommendResponse>>>({});
  const [error, setError] = useState<string | null>(null);
  const answer = answers[kind] ?? null;

  useEffect(() => {
    if (answer) return;
    let cancelled = false;
    setError(null);
    api
      .recommendFleetPlacement(describeApp(kind))
      .then((res) => {
        if (!cancelled) setAnswers((prev) => ({ ...prev, [kind]: res }));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(serverErrorMessage(err, "Could not compare your servers."));
      });
    return () => {
      cancelled = true;
    };
  }, [api, kind, answer]);

  const choices = useMemo(() => buildServerChoices(servers, answer), [servers, answer]);
  if (loading) return <PageFallback />;

  return (
    <div className="max-w-[760px] space-y-7">
      <fieldset>
        <legend className="section-title mb-3">What do you want to run?</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(Object.keys(KINDS) as Kind[]).map((id) => (
            <label key={id} className="choice-card">
              <input
                type="radio"
                name="app-kind"
                checked={kind === id}
                onChange={() => setKind(id)}
              />
              <span>
                <span className="block text-[15px] font-medium text-fg">{KINDS[id].title}</span>
                <span className="block text-[13px] text-muted">{KINDS[id].detail}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <section aria-labelledby="choose-server" aria-busy={!answer && !error}>
        <h2 id="choose-server" className="section-title">
          On which server?
        </h2>
        <p className="mb-3 mt-1 text-[14px] text-muted">
          {answer || error
            ? "Choose one to continue. Moving an app to another server later takes more work."
            : "Checking which server has the most room…"}
        </p>
        {error && (
          <div className="mb-3">
            <Notice tone="warn">{error} You can still choose a server yourself.</Notice>
          </div>
        )}
        <ul className="space-y-3">
          {choices.map((choice) => (
            <Choice key={choice.server.id} choice={choice} pending={!answer && !error} />
          ))}
        </ul>
      </section>
    </div>
  );
}

function Choice({ choice, pending }: { choice: ServerChoice; pending: boolean }) {
  const { server, fit, reason } = choice;
  const badge = BADGES[fit];
  const content = (
    <>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="min-w-0 truncate text-[16px] font-medium text-fg">{server.name}</span>
          {badge && <Badge tone={badge.tone} label={badge.label} />}
        </span>
        <span className="mt-0.5 block min-h-[20px] text-[14px] text-muted">
          {pending && fit !== "no" ? (
            <span className="inline-block h-3.5 w-52 max-w-full rounded skeleton-bar align-middle" />
          ) : (
            reason
          )}
        </span>
      </span>
      {fit !== "no" && <ChevronRight className="h-5 w-5 shrink-0 text-muted" />}
    </>
  );
  const look = "surface-panel flex min-h-[76px] items-center gap-4 px-4 py-3.5 sm:px-5";
  return (
    <li>
      {fit === "no" ? (
        <div className={`${look} border-dashed`}>{content}</div>
      ) : (
        <a
          href={formatRoute({ scope: server.id, page: "apps", newApp: true })}
          className={`${look} btn-press hover:border-muted ${
            fit === "best" ? "border-ok-line" : ""
          }`}
        >
          {content}
        </a>
      )}
    </li>
  );
}
