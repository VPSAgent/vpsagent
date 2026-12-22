import { Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { buttonPrimary } from "./components/PageHeader";
import { watchSessionEnd } from "./api/http";
import type { SessionInfo } from "./api";
import { Logo } from "./brand/Logo";
import { AllServersProvider } from "./data/AllServersProvider";
import { SessionProvider } from "./data/SessionProvider";
import { errorMessage } from "./errors";
import { ServersProvider, useMainApi, useServers } from "./server/ServersProvider";
import { Dashboard } from "./shell/Dashboard";
import { ManagedServerPage } from "./shell/ManagedServer";
import { SetupAndAuth } from "./shell/pages";

function CenteredCard({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
      <div className="surface-panel px-6 py-6 max-w-sm w-full text-center space-y-3">
        {children}
      </div>
    </div>
  );
}

/** On the first visit, one short wait instead of a page that changes under your hands. */
function WhenServersKnown({ children }: { children: ReactNode }) {
  if (!useServers().firstVisit) return children;
  return (
    <CenteredCard>
      <p className="text-sm text-muted">Loading…</p>
    </CenteredCard>
  );
}

/** Decides between signing in, setting up and the dashboard itself. */
export function App() {
  const api = useMainApi();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A setup link opens the setup directly, also on a server managed from elsewhere.
  const [emergencyAccess, setEmergencyAccess] = useState(() =>
    window.location.hash.includes("claim="),
  );

  const loadSession = useCallback(async () => {
    setError(null);
    try {
      setSession(await api.getSession());
    } catch (err) {
      setError(errorMessage(err, "Could not reach your server."));
    }
  }, [api]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  // Signed out on another device or after a long time: show the sign-in page.
  useEffect(() => watchSessionEnd(() => void loadSession()), [loadSession]);

  if (!session) {
    return (
      <CenteredCard>
        {error ? (
          <>
            <Logo className="mb-2" />
            <p className="text-sm font-medium text-fg">Can’t reach this server</p>
            <p className="text-[13px] text-muted">{error}</p>
            <button
              type="button"
              onClick={() => void loadSession()}
              className={buttonPrimary}
            >
              Try again
            </button>
          </>
        ) : (
          <p className="text-sm text-muted">Connecting…</p>
        )}
      </CenteredCard>
    );
  }

  if (!session.claimed || !session.authenticated) {
    if (session.managedBy && !emergencyAccess) {
      return (
        <ManagedServerPage
          origin={session.managedBy.origin}
          onEmergencyAccess={() => setEmergencyAccess(true)}
        />
      );
    }
    return (
      <Suspense
        fallback={
          <CenteredCard>
            <p className="text-sm text-muted">Loading…</p>
          </CenteredCard>
        }
      >
        <SetupAndAuth session={session} onAuthenticated={loadSession} />
      </Suspense>
    );
  }

  return (
    <SessionProvider session={session} onSession={setSession} onReload={loadSession}>
      <ServersProvider>
        <AllServersProvider>
          <WhenServersKnown>
            <Dashboard />
          </WhenServersKnown>
        </AllServersProvider>
      </ServersProvider>
    </SessionProvider>
  );
}
