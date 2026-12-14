import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  computeServerTimeOffsetMs,
  isMcpTokenActive,
  msUntilNextTokenExpiry,
  type CapacityAdmissionStatusResponse,
  type FleetGrantView,
  type FleetRecommendRequest,
  type FleetRecommendResponse,
  type FleetServerOverviewEntry,
  type FleetServersOverviewResponse,
  type FleetStatusOverviewResponse,
  type McpTokenRecord,
  type SessionInfo,
} from "../api";
import {
  formatLastContactAge,
  formatMbRoom,
  formatMcpuRoom,
  getPressureBadges,
  getServerHealthBadge,
  getVerifiedOpenServerUrl,
  matchesDisconnectConfirmation,
  selectServerAndClearForms,
  shouldApplyServerResponse,
  sortFleetServersProblemsFirst,
  type FleetBadge,
  type ServerSelectionState,
} from "../fleet-display";
import {
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from "./Icons";
import {
  PageHeader,
  SectionHeading,
  buttonGhost,
  buttonPrimary,
  buttonSecondary,
} from "./PageHeader";

type SubView = "all" | "find-room" | "ai-access" | "connect";

function badgeClass(tone: FleetBadge["tone"]): string {
  switch (tone) {
    case "ok":
      return "border border-ok-line bg-ok-soft text-ok";
    case "warn":
      return "border border-warn-line bg-warn-soft text-warn";
    case "bad":
      return "border border-bad-line bg-bad-soft text-bad";
    case "muted":
      return "border border-line bg-surface-2 text-muted";
  }
}

function defaultSuggestedOrigin(session: SessionInfo): string {
  if (session.setup.tailscaleServeEnabled && session.setup.tailscaleDomain) {
    return `https://${session.setup.tailscaleDomain}`;
  }
  if (session.setup.domain && session.setup.httpsActive) {
    return `https://${session.setup.domain}`;
  }
  if (typeof window !== "undefined" && window.location.protocol === "https:") {
    return window.location.origin;
  }
  return "";
}

export function ServersTab({ session }: { session: SessionInfo }) {
  const twoFactorEnabled = Boolean(session.twoFactor?.enabled);

  const [subView, setSubView] = useState<SubView>("all");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [overview, setOverview] = useState<FleetServersOverviewResponse | null>(null);
  const [status, setStatus] = useState<FleetStatusOverviewResponse | null>(null);
  const [admissionStatus, setAdmissionStatus] =
    useState<CapacityAdmissionStatusResponse | null>(null);
  const [admissionPassphrase, setAdmissionPassphrase] = useState("");
  const [admissionTotp, setAdmissionTotp] = useState("");
  const [admissionBusy, setAdmissionBusy] = useState(false);
  const [admissionNotice, setAdmissionNotice] = useState<string | null>(null);
  const [admissionError, setAdmissionError] = useState<string | null>(null);

  // Selected server state (cleared atomically on switch; guards against late responses)
  const [selection, setSelection] = useState<ServerSelectionState>({
    selectedServerId: null,
    requestGeneration: 0,
    editLabel: "",
    editOrigin: "",
    disconnectConfirmName: "",
    actionError: null,
    actionNotice: null,
  });
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  const [actionBusy, setActionBusy] = useState(false);
  const [disconnectPassphrase, setDisconnectPassphrase] = useState("");
  const [disconnectTotp, setDisconnectTotp] = useState("");

  // Find room form & result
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
  const loadSeqRef = useRef(0);

  // Connect & Pairing forms (step-up owner password + optional 2FA)
  const [hubOriginInput, setHubOriginInput] = useState(() =>
    defaultSuggestedOrigin(session),
  );
  const [hubPassphrase, setHubPassphrase] = useState("");
  const [hubTotp, setHubTotp] = useState("");
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteOrigin, setInviteOrigin] = useState("");
  const [invitePassphrase, setInvitePassphrase] = useState("");
  const [inviteTotp, setInviteTotp] = useState("");
  const [createdInvite, setCreatedInvite] = useState<{
    inviteId: string;
    inviteCode: string;
    hubOrigin: string;
    expiresAt: string;
  } | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [confirmInviteId, setConfirmInviteId] = useState<string | null>(null);
  const [confirmInvitePass, setConfirmInvitePass] = useState("");
  const [confirmInviteTotp, setConfirmInviteTotp] = useState("");

  // Member pairing form
  const [memberHubOrigin, setMemberHubOrigin] = useState("");
  const [memberInviteId, setMemberInviteId] = useState("");
  const [memberInviteCode, setMemberInviteCode] = useState("");
  const [memberPassphrase, setMemberPassphrase] = useState("");
  const [memberTotp, setMemberTotp] = useState("");
  const [pairingNotice, setPairingNotice] = useState<string | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);

  // Fleet AI Grants (PR 6: explicit expiring server_read / app_only grants)
  const [grants, setGrants] = useState<FleetGrantView[]>([]);
  const [mcpTokens, setMcpTokens] = useState<McpTokenRecord[]>([]);
  const [aiAccessError, setAiAccessError] = useState<string | null>(null);
  const [tokenClockOffsetMs, setTokenClockOffsetMs] = useState(0);
  const [tokenNowTick, setTokenNowTick] = useState(() => Date.now());
  const [grantTokenId, setGrantTokenId] = useState("");
  const [grantLabel, setGrantLabel] = useState("Read-only fleet view");
  const [grantServerIds, setGrantServerIds] = useState<string[]>([]);
  const [grantAllowRestarts, setGrantAllowRestarts] = useState(false);
  const [grantAppServerId, setGrantAppServerId] = useState("");
  const [grantAppSlug, setGrantAppSlug] = useState("");
  const [grantAppTargets, setGrantAppTargets] = useState<
    Array<{ serverId: string; slug: string }>
  >([]);
  const [grantExpiresHours, setGrantExpiresHours] = useState(24);
  const [grantPassphrase, setGrantPassphrase] = useState("");
  const [grantTotp, setGrantTotp] = useState("");
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantNotice, setGrantNotice] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);

  const loadFleet = useCallback(async (isManual = false, fresh = false) => {
    const seq = ++loadSeqRef.current;
    const useFresh = isManual || fresh;
    if (isManual) setRefreshing(true);
    try {
      const [
        serversSettled,
        statusSettled,
        grantsSettled,
        tokensSettled,
        admissionSettled,
      ] = await Promise.allSettled([
        api.getFleetServers({ fresh: useFresh }),
        api.getFleetStatus({ fresh: useFresh }),
        api.listFleetGrants({ fresh: useFresh }),
        api.listTokens({ fresh: useFresh }),
        api.getAdmissionStatus({ fresh: useFresh }),
      ]);
      if (loadSeqRef.current !== seq) return;

      if (admissionSettled.status === "fulfilled") {
        setAdmissionStatus(admissionSettled.value);
      }

      const coreErrors: string[] = [];
      if (serversSettled.status === "fulfilled") {
        setOverview(serversSettled.value);
      } else {
        coreErrors.push(
          serversSettled.reason instanceof Error
            ? serversSettled.reason.message
            : "Could not load server overview.",
        );
      }
      if (statusSettled.status === "fulfilled") {
        setStatus(statusSettled.value);
      } else {
        coreErrors.push(
          statusSettled.reason instanceof Error
            ? statusSettled.reason.message
            : "Could not load hub/member status.",
        );
      }
      setLoadError(coreErrors.length > 0 ? coreErrors.join(" ") : null);

      const accessErrors: string[] = [];
      if (grantsSettled.status === "fulfilled") {
        setGrants(grantsSettled.value.grants);
      } else {
        accessErrors.push(
          grantsSettled.reason instanceof Error
            ? grantsSettled.reason.message
            : "Could not load fleet AI grants.",
        );
      }
      if (tokensSettled.status === "fulfilled") {
        setMcpTokens(tokensSettled.value.tokens);
        setTokenClockOffsetMs(
          computeServerTimeOffsetMs(tokensSettled.value.serverNow),
        );
        setTokenNowTick(Date.now());
      } else {
        accessErrors.push(
          tokensSettled.reason instanceof Error
            ? tokensSettled.reason.message
            : "Could not load AI visitor passes.",
        );
      }
      setAiAccessError(accessErrors.length > 0 ? accessErrors.join(" ") : null);
    } finally {
      if (loadSeqRef.current === seq) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadFleet(false, false);
  }, [loadFleet]);

  useEffect(() => {
    const nextMs = msUntilNextTokenExpiry(
      mcpTokens,
      tokenNowTick + tokenClockOffsetMs,
    );
    if (nextMs === null) return;
    const timer = window.setTimeout(() => {
      setTokenNowTick(Date.now());
    }, Math.min(nextMs, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [mcpTokens, tokenNowTick, tokenClockOffsetMs]);

  const sortedServers = useMemo(
    () => sortFleetServersProblemsFirst(overview?.servers ?? []),
    [overview],
  );

  const selectedServer: FleetServerOverviewEntry | null = useMemo(() => {
    if (!selection.selectedServerId) return null;
    return (
      sortedServers.find((s) => s.serverId === selection.selectedServerId) ?? null
    );
  }, [sortedServers, selection.selectedServerId]);

  const handleSelectServer = useCallback((server: FleetServerOverviewEntry) => {
    setSelection((prev) => selectServerAndClearForms(prev, server));
    setDisconnectPassphrase("");
    setDisconnectTotp("");
  }, []);

  const handleCopy = useCallback(async (field: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  }, []);

  const handleTogglePause = useCallback(
    async (server: FleetServerOverviewEntry) => {
      const targetId = server.serverId;
      const gen = selectionRef.current.requestGeneration;
      const wasPaused =
        server.placementPaused ?? server.operationalState === "paused";
      setActionBusy(true);
      try {
        if (server.isLocal) {
          if (wasPaused) {
            await api.resumeLocalPlacements();
          } else {
            await api.pauseLocalPlacements();
          }
        } else if (wasPaused) {
          await api.resumeFleetMember(targetId);
        } else {
          await api.pauseFleetMember(targetId);
        }
        await loadFleet(false, true);
        if (shouldApplyServerResponse(selectionRef.current, targetId, gen)) {
          setSelection((prev) => ({
            ...prev,
            actionError: null,
            actionNotice: wasPaused
              ? `Resumed new app placements on "${server.label}".`
              : `Paused new app placements on "${server.label}". Running apps were not touched.`,
          }));
        }
      } catch (err) {
        if (shouldApplyServerResponse(selectionRef.current, targetId, gen)) {
          setSelection((prev) => ({
            ...prev,
            actionNotice: null,
            actionError:
              err instanceof Error ? err.message : "Could not update placement state.",
          }));
        }
      } finally {
        setActionBusy(false);
      }
    },
    [loadFleet],
  );

  const handleSaveOwnerMeta = useCallback(
    async (server: FleetServerOverviewEntry) => {
      const targetId = server.serverId;
      const gen = selectionRef.current.requestGeneration;
      setActionBusy(true);
      try {
        await api.updateFleetMember(targetId, {
          label: selection.editLabel.trim(),
          dashboardOrigin: selection.editOrigin.trim(),
        });
        await loadFleet(false, true);
        if (shouldApplyServerResponse(selectionRef.current, targetId, gen)) {
          setSelection((prev) => ({
            ...prev,
            actionError: null,
            actionNotice: "Saved server name and verified address.",
          }));
        }
      } catch (err) {
        if (shouldApplyServerResponse(selectionRef.current, targetId, gen)) {
          setSelection((prev) => ({
            ...prev,
            actionNotice: null,
            actionError:
              err instanceof Error ? err.message : "Could not update server details.",
          }));
        }
      } finally {
        setActionBusy(false);
      }
    },
    [selection.editLabel, selection.editOrigin, loadFleet],
  );

  const handleDisconnectMember = useCallback(
    async (server: FleetServerOverviewEntry) => {
      if (!matchesDisconnectConfirmation(selection.disconnectConfirmName, server.label)) {
        return;
      }
      const targetId = server.serverId;
      const gen = selectionRef.current.requestGeneration;
      setActionBusy(true);
      try {
        await api.revokeFleetMember(targetId, {
          passphrase: disconnectPassphrase,
          ...(twoFactorEnabled ? { totpCode: disconnectTotp } : {}),
        });
        if (shouldApplyServerResponse(selectionRef.current, targetId, gen)) {
          setDisconnectPassphrase("");
          setDisconnectTotp("");
          setSelection((prev) => selectServerAndClearForms(prev, null));
        }
        await loadFleet(false, true);
      } catch (err) {
        if (shouldApplyServerResponse(selectionRef.current, targetId, gen)) {
          setSelection((prev) => ({
            ...prev,
            actionNotice: null,
            actionError:
              err instanceof Error ? err.message : "Could not disconnect server.",
          }));
        }
      } finally {
        setActionBusy(false);
      }
    },
    [
      selection.disconnectConfirmName,
      disconnectPassphrase,
      disconnectTotp,
      twoFactorEnabled,
      loadFleet,
    ],
  );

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
      setRecommendError(
        err instanceof Error ? err.message : "Could not calculate server fit.",
      );
    } finally {
      if (recommendSeqRef.current === seq) {
        setRecommendBusy(false);
      }
    }
  }, [findCpu, findRamMb, findPostgres, findRedis, findTemplate, findArch, findDiskMb]);

  const handleEnableHub = async () => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      await api.enableFleetHub({
        hubOrigin: hubOriginInput.trim(),
        passphrase: hubPassphrase,
        ...(twoFactorEnabled ? { totpCode: hubTotp } : {}),
      });
      setHubPassphrase("");
      setHubTotp("");
      setPairingNotice("Hub mode is enabled. You can now create one-time server invites.");
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : "Could not enable hub mode.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCreateInvite = async () => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      const res = await api.createFleetInvite({
        label: inviteLabel.trim(),
        dashboardOrigin: inviteOrigin.trim(),
        passphrase: invitePassphrase,
        ...(twoFactorEnabled ? { totpCode: inviteTotp } : {}),
      });
      setCreatedInvite({
        inviteId: res.inviteId,
        inviteCode: res.inviteCode,
        hubOrigin: res.hubOrigin,
        expiresAt: res.expiresAt,
      });
      setInviteLabel("");
      setInviteOrigin("");
      setInvitePassphrase("");
      setInviteTotp("");
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : "Could not create invite.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleConfirmInviteOnHub = async (inviteId: string) => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      const res = await api.confirmFleetInvite(inviteId, {
        passphrase: confirmInvitePass,
        ...(twoFactorEnabled ? { totpCode: confirmInviteTotp } : {}),
      });
      setConfirmInviteId(null);
      setConfirmInvitePass("");
      setConfirmInviteTotp("");
      setPairingNotice(
        `Confirmed "${res.member.label}". Now click Confirm on that server to finish linking.`,
      );
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : "Could not confirm pairing.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handlePairAsMember = async () => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      const res = await api.pairMemberWithHub({
        hubOrigin: memberHubOrigin.trim(),
        inviteId: memberInviteId.trim(),
        inviteCode: memberInviteCode.trim(),
        passphrase: memberPassphrase,
        ...(twoFactorEnabled ? { totpCode: memberTotp } : {}),
      });
      setMemberInviteCode("");
      setMemberPassphrase("");
      setMemberTotp("");
      setPairingNotice(
        `Verification code ready: ${res.sasCode}. Compare it with the hub, confirm on the hub first, then click Activate here.`,
      );
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : "Could not start pairing.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleConfirmAsMember = async () => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      await api.confirmMemberPairing({
        passphrase: memberPassphrase,
        ...(twoFactorEnabled ? { totpCode: memberTotp } : {}),
      });
      setMemberPassphrase("");
      setMemberTotp("");
      setPairingNotice("Connected! This server now sends read-only health summaries to the hub.");
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(
        err instanceof Error ? err.message : "Could not activate link yet.",
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const handleRotateMemberKey = async () => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      const res = await api.rotateMemberKey({
        passphrase: memberPassphrase,
        ...(twoFactorEnabled ? { totpCode: memberTotp } : {}),
      });
      setMemberPassphrase("");
      setMemberTotp("");
      setPairingNotice(
        `Rotated link signing key cleanly (generation ${res.pairingGeneration}).`,
      );
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : "Could not rotate key.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleRevokeMemberLink = async () => {
    setPairingBusy(true);
    setPairingError(null);
    setPairingNotice(null);
    try {
      await api.revokeMemberLink({
        passphrase: memberPassphrase,
        ...(twoFactorEnabled ? { totpCode: memberTotp } : {}),
      });
      setMemberPassphrase("");
      setMemberTotp("");
      setPairingNotice(
        "Disconnected from hub. Your apps, databases, domains, and backups were not touched.",
      );
      await loadFleet(false, true);
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : "Could not disconnect.");
    } finally {
      setPairingBusy(false);
    }
  };

  const quarantinedCount = sortedServers.filter(
    (s) => s.operationalState === "quarantined",
  ).length;
  const attentionCount = sortedServers.filter(
    (s) =>
      s.operationalState !== "active" || s.pressureWarnings.length > 0,
  ).length;

  const activeTokens = useMemo(
    () =>
      mcpTokens.filter((t) =>
        isMcpTokenActive(t, tokenNowTick + tokenClockOffsetMs),
      ),
    [mcpTokens, tokenNowTick, tokenClockOffsetMs],
  );

  const activeGrantCount = useMemo(
    () => grants.filter((g) => g.status === "active").length,
    [grants],
  );

  const toggleGrantServerId = useCallback((serverId: string) => {
    setGrantServerIds((prev) =>
      prev.includes(serverId)
        ? prev.filter((id) => id !== serverId)
        : [...prev, serverId],
    );
  }, []);

  const handleAddAppTarget = useCallback(() => {
    const cleanSlug = grantAppSlug.trim().toLowerCase();
    if (!grantAppServerId || !cleanSlug) return;
    setGrantAppTargets((prev) => {
      if (
        prev.some(
          (t) => t.serverId === grantAppServerId && t.slug === cleanSlug,
        )
      ) {
        return prev;
      }
      return [...prev, { serverId: grantAppServerId, slug: cleanSlug }];
    });
    setGrantAppSlug("");
  }, [grantAppServerId, grantAppSlug]);

  const handleToggleAdmission = useCallback(async () => {
    if (!admissionStatus || !admissionPassphrase) return;
    const nextEnforced = !admissionStatus.enforced;
    setAdmissionBusy(true);
    setAdmissionError(null);
    setAdmissionNotice(null);
    try {
      await api.setAdmissionEnforced({
        enforced: nextEnforced,
        passphrase: admissionPassphrase,
        ...(twoFactorEnabled && admissionTotp.trim()
          ? { totpCode: admissionTotp.trim() }
          : {}),
      });
      setAdmissionPassphrase("");
      setAdmissionTotp("");
      setAdmissionNotice(
        nextEnforced
          ? "Overload protection is now ON. This server will check free RAM, CPU, and disk before starting new work."
          : "Overload protection turned OFF. New deploys and backups will not be blocked locally.",
      );
      await loadFleet(false, true);
    } catch (err) {
      setAdmissionError(
        err instanceof Error
          ? err.message
          : "Could not update overload protection.",
      );
    } finally {
      setAdmissionBusy(false);
    }
  }, [
    admissionStatus,
    admissionPassphrase,
    admissionTotp,
    twoFactorEnabled,
    loadFleet,
  ]);

  const handleCreateGrant = useCallback(async () => {
    setGrantBusy(true);
    setGrantError(null);
    setGrantNotice(null);
    try {
      const effectiveAppTargets = grantAllowRestarts ? grantAppTargets : [];
      await api.createFleetGrant({
        tokenId: grantTokenId,
        label:
          grantLabel.trim() ||
          (effectiveAppTargets.length > 0
            ? "Fleet app restart proposals"
            : "Read-only fleet view"),
        serverReadIds: grantServerIds,
        appTargets: effectiveAppTargets,
        expiresInHours: grantExpiresHours,
        passphrase: grantPassphrase,
        ...(grantTotp.trim() ? { totpCode: grantTotp.trim() } : {}),
      });
      setGrantPassphrase("");
      setGrantTotp("");
      setGrantServerIds([]);
      setGrantAppTargets([]);
      setGrantAllowRestarts(false);
      setGrantNotice(
        "Fleet access granted. It takes effect immediately and expires automatically.",
      );
      await loadFleet(false, true);
    } catch (err) {
      setGrantError(
        err instanceof Error ? err.message : "Could not create fleet grant.",
      );
    } finally {
      setGrantBusy(false);
    }
  }, [
    grantTokenId,
    grantLabel,
    grantServerIds,
    grantAllowRestarts,
    grantAppTargets,
    grantExpiresHours,
    grantPassphrase,
    grantTotp,
    loadFleet,
  ]);

  const handleRevokeGrant = useCallback(
    async (grantId: string) => {
      setGrantBusy(true);
      setGrantError(null);
      setGrantNotice(null);
      try {
        await api.revokeFleetGrant(grantId);
        setGrantNotice(
          "Fleet access revoked. The AI pass loses access on its very next request.",
        );
        await loadFleet(false, true);
      } catch (err) {
        setGrantError(
          err instanceof Error ? err.message : "Could not revoke fleet grant.",
        );
      } finally {
        setGrantBusy(false);
      }
    },
    [loadFleet],
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Servers"
        description="See health and room for new apps across independent VPSs. Each server keeps its own login, apps, secrets, and backups."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadFleet(true)}
              disabled={refreshing}
              className={buttonSecondary}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
              />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setSubView("find-room")}
              className={subView === "find-room" ? buttonPrimary : buttonSecondary}
            >
              <Search className="h-3.5 w-3.5" />
              Find room
            </button>
            <button
              type="button"
              onClick={() => setSubView("connect")}
              className={subView === "connect" ? buttonPrimary : buttonPrimary}
            >
              <Plus className="h-3.5 w-3.5" />
              Add / pair server
            </button>
          </div>
        }
      />

      {/* Sub-navigation pills */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
        {(
          [
            { id: "all", label: `All servers (${sortedServers.length})` },
            { id: "find-room", label: "Find room" },
            { id: "ai-access", label: `AI access (${activeGrantCount})` },
            { id: "connect", label: "Connect & pairing" },
          ] as const
        ).map((tabItem) => (
          <button
            key={tabItem.id}
            type="button"
            onClick={() => setSubView(tabItem.id)}
            className={`btn-press rounded-[7px] px-3 py-1.5 text-[13px] font-medium cursor-pointer ${
              subView === tabItem.id
                ? "bg-surface-2 text-fg border border-line-strong"
                : "text-muted hover:text-fg hover:bg-surface"
            }`}
          >
            {tabItem.label}
          </button>
        ))}
        <span className="ml-auto text-xs text-subtle">
          Read-only cache · opening dashboards sends zero server traffic
        </span>
      </div>

      {loadError && (
        <div className="rounded-[10px] border border-bad-line bg-bad-soft px-4 py-3 text-sm text-bad">
          {loadError}
        </div>
      )}

      {quarantinedCount > 0 && (
        <div className="rounded-[10px] border border-bad-line bg-bad-soft px-4 py-3.5 flex items-start gap-3">
          <ShieldAlert className="h-5 w-5 text-bad shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold text-bad">
              {quarantinedCount}{" "}
              {quarantinedCount === 1 ? "server is" : "servers are"} quarantined
            </p>
            <p className="mt-0.5 text-fg-2">
              A conflicting identity or cloned VPS snapshot was detected. Sharing is blocked until you verify the real server and pair it again.
            </p>
          </div>
        </div>
      )}

      {/* SUB-VIEW 1: ALL SERVERS */}
      {subView === "all" && (
        <div className="space-y-5">
          {loading ? (
            <div className="surface-panel p-6 text-sm text-muted">
              Loading server summaries…
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="surface-panel p-4">
                  <p className="text-xs text-muted">Total servers</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums text-fg">
                    {sortedServers.length}
                  </p>
                </div>
                <div className="surface-panel p-4">
                  <p className="text-xs text-muted">Quiet &amp; healthy</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums text-ok">
                    {sortedServers.length - attentionCount}
                  </p>
                </div>
                <div className="surface-panel p-4">
                  <p className="text-xs text-muted">Needs attention</p>
                  <p
                    className={`mt-1 text-2xl font-semibold tabular-nums ${
                      attentionCount > 0 ? "text-warn" : "text-fg"
                    }`}
                  >
                    {attentionCount}
                  </p>
                </div>
                <div className="surface-panel p-4">
                  <p className="text-xs text-muted">Role</p>
                  <p className="mt-1 text-sm font-medium text-fg">
                    {overview?.hubEnabled
                      ? "Hub (Overview)"
                      : status?.memberLink?.status === "active"
                        ? "Connected member"
                        : "Single server"}
                  </p>
                </div>
              </div>

              <div className="grid gap-3">
                {sortedServers.map((server) => {
                  const healthBadge = getServerHealthBadge(server);
                  const pressureBadges = getPressureBadges(server.pressureWarnings);
                  const openUrl = getVerifiedOpenServerUrl(server.dashboardOrigin);
                  const isSelected = selection.selectedServerId === server.serverId;

                  return (
                    <div
                      key={server.serverId}
                      className={`surface-panel p-4 transition-colors ${
                        isSelected ? "border-ram" : "hover:border-line-strong"
                      }`}
                    >
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => handleSelectServer(server)}
                          className="text-left min-w-0 flex-1 cursor-pointer"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <Layers className="h-4 w-4 text-muted shrink-0" />
                            <span className="text-[15px] font-semibold text-fg truncate">
                              {server.label}
                            </span>
                            <span
                              className={`inline-flex items-center rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${badgeClass(
                                healthBadge.tone,
                              )}`}
                            >
                              {healthBadge.label}
                            </span>
                            <span className="rounded-[5px] border border-line bg-well px-1.5 py-0.5 font-mono text-[11px] text-muted">
                              {server.arch}
                            </span>
                            {pressureBadges.map((pb) => (
                              <span
                                key={pb.label}
                                className={`inline-flex items-center rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${badgeClass(
                                  pb.tone,
                                )}`}
                              >
                                {pb.label}
                              </span>
                            ))}
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                            <span>
                              Last contact: {formatLastContactAge(server.lastContactAgeSeconds)}
                            </span>
                            {server.sampleAgeSeconds !== null && (
                              <span>
                                Reading age: {formatLastContactAge(server.sampleAgeSeconds)}
                              </span>
                            )}
                            <span>
                              Apps:{" "}
                              {server.counts ? `${server.counts.appsTotal}` : "—"}
                            </span>
                            {openUrl && (
                              <span className="font-mono text-subtle truncate max-w-[260px]">
                                {openUrl}
                              </span>
                            )}
                          </div>
                        </button>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {!server.isLocal && openUrl && (
                            <a
                              href={openUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={buttonSecondary}
                            >
                              Open server
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => handleSelectServer(server)}
                            className={buttonGhost}
                          >
                            {isSelected ? "Selected" : "Details"}
                          </button>
                        </div>
                      </div>

                      {/* Current readings vs separate Room for new apps */}
                      <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div className="surface-well rounded-[8px] p-3">
                          <p className="text-[11px] font-medium uppercase tracking-wide text-subtle">
                            Current availability
                          </p>
                          <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
                            <div>
                              <span className="text-muted block">RAM free</span>
                              <span className="font-medium text-fg tabular-nums">
                                {formatMbRoom(server.snapshot.memory.availableMb)}
                              </span>
                            </div>
                            <div>
                              <span className="text-muted block">CPU usage</span>
                              <span className="font-medium text-fg tabular-nums">
                                {server.snapshot.cpu.avgUtilization1mPercent !== null
                                  ? `${server.snapshot.cpu.avgUtilization1mPercent}%`
                                  : "—"}
                              </span>
                            </div>
                            <div>
                              <span className="text-muted block">Cores</span>
                              <span className="font-medium text-fg tabular-nums">
                                {server.operationalState === "metrics_unavailable"
                                  ? "—"
                                  : server.snapshot.cpu.cores}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="surface-well rounded-[8px] p-3">
                          <div className="flex items-center justify-between gap-2">
                            <p className="text-[11px] font-medium uppercase tracking-wide text-subtle">
                              Room for new apps (after safety reserves)
                            </p>
                            <span
                              className={`text-[11px] font-medium ${
                                server.baselineFit.verdict === "fit"
                                  ? "text-ok"
                                  : server.baselineFit.verdict === "needs_local_review"
                                    ? "text-warn"
                                    : "text-muted"
                              }`}
                            >
                              {server.baselineFit.verdict === "fit"
                                ? "Ready for default app"
                                : server.baselineFit.verdict === "needs_local_review"
                                  ? "Needs local review"
                                  : "Not eligible"}
                            </span>
                          </div>
                          <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
                            <div>
                              <span className="text-muted block">RAM room</span>
                              <span className="font-medium text-ram tabular-nums">
                                {formatMbRoom(server.room.ramRoomMb)}
                              </span>
                            </div>
                            <div>
                              <span className="text-muted block">CPU room</span>
                              <span className="font-medium text-cpu tabular-nums">
                                {formatMcpuRoom(server.room.cpuRoomMcpu)}
                              </span>
                            </div>
                            <div>
                              <span className="text-muted block">Disk room</span>
                              <span className="font-medium text-disk tabular-nums">
                                {formatMbRoom(server.room.minDiskRoomMb)}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Selected server controls panel */}
              {selectedServer && (
                <div className="surface-panel p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-base font-semibold text-fg">
                        {selectedServer.label}
                      </h3>
                      <p className="text-xs text-muted font-mono">
                        ID: {selectedServer.serverId}
                        {selectedServer.pairingGeneration !== null
                          ? ` · key gen ${selectedServer.pairingGeneration}`
                          : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {!selectedServer.isLocal &&
                        getVerifiedOpenServerUrl(selectedServer.dashboardOrigin) && (
                          <a
                            href={
                              getVerifiedOpenServerUrl(selectedServer.dashboardOrigin)!
                            }
                            target="_blank"
                            rel="noopener noreferrer"
                            className={buttonPrimary}
                          >
                            Open server dashboard
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      {selectedServer.operationalState !== "quarantined" && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void handleTogglePause(selectedServer)}
                          className={buttonSecondary}
                        >
                          {(selectedServer.placementPaused ??
                          selectedServer.operationalState === "paused")
                            ? "Resume placements"
                            : "Pause placements"}
                        </button>
                      )}
                    </div>
                  </div>

                  {selection.actionNotice && (
                    <p className="rounded-[8px] border border-ok-line bg-ok-soft px-3 py-2 text-xs text-ok">
                      {selection.actionNotice}
                    </p>
                  )}
                  {selection.actionError && (
                    <p className="rounded-[8px] border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
                      {selection.actionError}
                    </p>
                  )}

                  {selectedServer.baselineFit.reasons.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-fg-2">Current notes</p>
                      <ul className="space-y-1 text-xs text-muted">
                        {selectedServer.baselineFit.reasons.map((r, idx) => (
                          <li key={`${r.code}-${idx}`}>• {r.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {!selectedServer.isLocal && (
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-line">
                      {/* Rename / verified origin (hub-owner-local only) */}
                      <div className="space-y-3">
                        <p className="text-xs font-semibold text-fg">
                          Name &amp; verified address (saved only on this hub)
                        </p>
                        <label className="block space-y-1 text-xs">
                          <span className="text-muted">Server name</span>
                          <input
                            type="text"
                            value={selection.editLabel}
                            onChange={(e) =>
                              setSelection((prev) => ({
                                ...prev,
                                editLabel: e.target.value,
                              }))
                            }
                            className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                          />
                        </label>
                        <label className="block space-y-1 text-xs">
                          <span className="text-muted">Verified dashboard https:// origin</span>
                          <input
                            type="url"
                            value={selection.editOrigin}
                            onChange={(e) =>
                              setSelection((prev) => ({
                                ...prev,
                                editOrigin: e.target.value,
                              }))
                            }
                            className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                          />
                        </label>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void handleSaveOwnerMeta(selectedServer)}
                          className={buttonSecondary}
                        >
                          Save name &amp; address
                        </button>
                      </div>

                      {/* Named Disconnect with step-up auth */}
                      <div className="space-y-3">
                        <p className="text-xs font-semibold text-bad">
                          Disconnect server
                        </p>
                        <p className="text-xs text-muted">
                          Ends sharing immediately. Never deletes apps, databases, domains, or backups on that server.
                        </p>
                        <label className="block space-y-1 text-xs">
                          <span className="text-muted">
                            Type <strong className="text-fg">{selectedServer.label}</strong> to confirm
                          </span>
                          <input
                            type="text"
                            value={selection.disconnectConfirmName}
                            onChange={(e) =>
                              setSelection((prev) => ({
                                ...prev,
                                disconnectConfirmName: e.target.value,
                              }))
                            }
                            placeholder={selectedServer.label}
                            className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                          />
                        </label>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="password"
                            value={disconnectPassphrase}
                            onChange={(e) => setDisconnectPassphrase(e.target.value)}
                            placeholder="Owner password"
                            className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                          />
                          {twoFactorEnabled && (
                            <input
                              type="text"
                              value={disconnectTotp}
                              onChange={(e) => setDisconnectTotp(e.target.value)}
                              placeholder="2FA code"
                              className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                            />
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={
                            actionBusy ||
                            !matchesDisconnectConfirmation(
                              selection.disconnectConfirmName,
                              selectedServer.label,
                            ) ||
                            !disconnectPassphrase
                          }
                          onClick={() => void handleDisconnectMember(selectedServer)}
                          className="btn-press inline-flex items-center justify-center min-h-[36px] rounded-[7px] border border-bad-line bg-bad-soft px-3.5 py-1.5 text-[13px] font-semibold text-bad hover:bg-bad/20 disabled:opacity-40 cursor-pointer"
                        >
                          Disconnect {selectedServer.label}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Local overload protection (opt-in admission control) */}
              {admissionStatus && (
                <div className="surface-panel p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-fg">
                        Local overload protection (admission control)
                      </h3>
                      <p className="text-xs text-muted mt-0.5">
                        When ON, this server reserves room before launching apps, rebuilds, or backups so two heavy jobs cannot overload the VPS at once.
                      </p>
                    </div>
                    <span
                      className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${badgeClass(
                        admissionStatus.enforced ? "ok" : "muted",
                      )}`}
                    >
                      {admissionStatus.enforced ? "Enforced (ON)" : "Off (advisory only)"}
                    </span>
                  </div>

                  {admissionNotice && (
                    <p className="rounded-[8px] border border-ok-line bg-ok-soft px-3 py-2 text-xs text-ok">
                      {admissionNotice}
                    </p>
                  )}
                  {admissionError && (
                    <p className="rounded-[8px] border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
                      {admissionError}
                    </p>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={admissionPassphrase}
                      onChange={(e) => setAdmissionPassphrase(e.target.value)}
                      placeholder="Owner password to confirm"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    />
                    {twoFactorEnabled && (
                      <input
                        type="text"
                        value={admissionTotp}
                        onChange={(e) => setAdmissionTotp(e.target.value)}
                        placeholder="2FA code"
                        className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                      />
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      disabled={admissionBusy || !admissionPassphrase}
                      onClick={() => void handleToggleAdmission()}
                      className={admissionStatus.enforced ? buttonSecondary : buttonPrimary}
                    >
                      {admissionBusy
                        ? "Updating…"
                        : admissionStatus.enforced
                          ? "Turn off overload protection"
                          : "Turn on overload protection"}
                    </button>
                    {admissionStatus.activeHolds.length > 0 && (
                      <span className="text-xs text-muted">
                        Active reservations: {admissionStatus.activeHolds.length}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* SUB-VIEW 2: FIND ROOM */}
      {subView === "find-room" && (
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
              <label className="block space-y-1 text-xs">
                <span className="text-muted">App CPU limit (cores)</span>
                <input
                  type="text"
                  value={findCpu}
                  onChange={(e) => {
                    invalidateRecommendation();
                    setFindCpu(e.target.value);
                  }}
                  className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-muted">App RAM limit (MiB)</span>
                <input
                  type="number"
                  min={64}
                  max={131072}
                  value={findRamMb}
                  onChange={(e) => {
                    invalidateRecommendation();
                    setFindRamMb(Number(e.target.value) || 512);
                  }}
                  className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-muted">Estimated disk needed (MiB)</span>
                <input
                  type="number"
                  min={128}
                  value={findDiskMb}
                  onChange={(e) => {
                    invalidateRecommendation();
                    setFindDiskMb(Number(e.target.value) || 768);
                  }}
                  className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                />
              </label>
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
                Suggestions reserve nothing. Open the chosen server to deploy.
              </span>
            </div>

            {recommendError && (
              <p className="rounded-[8px] border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
                {recommendError}
              </p>
            )}
          </div>

          {recommendation && (
            <div className="space-y-4">
              <div className="surface-panel p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-fg">
                    {recommendation.shortlist.summary}
                  </h3>
                  <span className="text-xs text-subtle">
                    Checked {recommendation.shortlist.all.length} servers locally
                  </span>
                </div>

                {recommendation.shortlist.recommended ? (
                  (() => {
                    const top = recommendation.shortlist.recommended!;
                    const meta = recommendation.serverMeta[top.serverId];
                    const openUrl = getVerifiedOpenServerUrl(meta?.dashboardOrigin);
                    return (
                      <div className="rounded-[10px] border border-ok-line bg-ok-soft p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <ShieldCheck className="h-4 w-4 text-ok" />
                            <span className="font-semibold text-fg">
                              Best choice: {meta?.label ?? top.serverId}
                            </span>
                            {top.pressureTier === 1 && (
                              <span className="rounded-[5px] border border-warn-line bg-warn-soft px-2 py-0.5 text-[11px] text-warn">
                                Moderate pressure warning
                              </span>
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
                        {!meta?.isLocal && openUrl && (
                          <a
                            href={openUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={buttonPrimary}
                          >
                            Open {meta?.label ?? top.serverId}
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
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
                <SectionHeading title="Every server evaluated" />
                <div className="divide-y divide-line">
                  {recommendation.shortlist.all.map((entry) => {
                    const meta = recommendation.serverMeta[entry.serverId];
                    const openUrl = getVerifiedOpenServerUrl(meta?.dashboardOrigin);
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
                            <span
                              className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${badgeClass(
                                entry.verdict === "fit"
                                  ? entry.pressureTier === 0
                                    ? "ok"
                                    : "warn"
                                  : entry.verdict === "needs_local_review"
                                    ? "warn"
                                    : "bad",
                              )}`}
                            >
                              {entry.verdict === "fit"
                                ? entry.pressureTier === 0
                                  ? "Fits cleanly"
                                  : "Fits with warnings"
                                : entry.verdict === "needs_local_review"
                                  ? "Needs local review"
                                  : "Excluded"}
                            </span>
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
                        {entry.verdict === "fit" && !meta?.isLocal && openUrl && (
                          <a
                            href={openUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={buttonSecondary}
                          >
                            Open server
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUB-VIEW 3: AI FLEET ACCESS GRANTS */}
      {subView === "ai-access" && (
        <div className="space-y-5">
          <div className="surface-panel p-5 space-y-4">
            <SectionHeading title="Grant expiring multi-server AI access" />
            <p className="text-xs text-muted">
              Existing AI visitor passes stay strictly local to this server (even full-access passes) until you add an expiring fleet grant here. Newly paired servers never inherit access automatically.
            </p>

            {aiAccessError && (
              <p className="rounded-[8px] border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
                {aiAccessError}
              </p>
            )}
            {grantNotice && (
              <p className="rounded-[8px] border border-ok-line bg-ok-soft px-3 py-2 text-xs text-ok">
                {grantNotice}
              </p>
            )}
            {grantError && (
              <p className="rounded-[8px] border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
                {grantError}
              </p>
            )}

            {activeTokens.length === 0 ? (
              <p className="text-xs text-muted">
                No active AI visitor passes yet. Create one in the <strong>Access keys</strong> tab first, then choose which servers it can view here.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted">AI visitor pass</span>
                    <select
                      value={grantTokenId}
                      onChange={(e) => setGrantTokenId(e.target.value)}
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    >
                      <option value="">Choose an active pass…</option>
                      {activeTokens.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name} ({t.scope})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted">Label</span>
                    <input
                      type="text"
                      value={grantLabel}
                      onChange={(e) => setGrantLabel(e.target.value)}
                      placeholder="Read-only fleet view"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    />
                  </label>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted">Auto-expires after</span>
                    <select
                      value={grantExpiresHours}
                      onChange={(e) => setGrantExpiresHours(Number(e.target.value))}
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    >
                      <option value={1}>1 hour</option>
                      <option value={24}>24 hours</option>
                      <option value={24 * 7}>7 days</option>
                      <option value={24 * 30}>30 days</option>
                    </select>
                  </label>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-medium text-fg-2">
                    1. Read server capacity &amp; placement (optional)
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {sortedServers.map((s) => {
                      const checked = grantServerIds.includes(s.serverId);
                      return (
                        <button
                          key={s.serverId}
                          type="button"
                          onClick={() => toggleGrantServerId(s.serverId)}
                          className={`rounded-[7px] border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                            checked
                              ? "border-ok-line bg-ok-soft text-ok"
                              : "border-line bg-well text-muted hover:text-fg"
                          }`}
                        >
                          {checked ? "✓ " : ""}
                          {s.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2.5 pt-2 border-t border-line">
                  <label className="inline-flex items-start gap-2 text-xs text-fg-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={grantAllowRestarts}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setGrantAllowRestarts(checked);
                        if (!checked) {
                          setGrantAppTargets([]);
                          if (grantLabel === "Fleet app restart proposals") {
                            setGrantLabel("Read-only fleet view");
                          }
                        } else if (grantLabel === "Read-only fleet view") {
                          setGrantLabel("Fleet app restart proposals");
                        }
                      }}
                      className="mt-0.5"
                    />
                    <span>
                      <strong className="text-fg">
                        2. Allow proposing app restarts for specific apps
                      </strong>{" "}
                      (optional, off by default — reveals zero server totals or metrics, and every restart still requires your local approval on that server)
                    </span>
                  </label>
                  {grantAllowRestarts && (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={grantAppServerId}
                          onChange={(e) => setGrantAppServerId(e.target.value)}
                          className="rounded-[7px] border border-line bg-well px-3 py-2 text-xs text-fg"
                        >
                          <option value="">Choose server…</option>
                          {sortedServers.map((s) => (
                            <option key={s.serverId} value={s.serverId}>
                              {s.label}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={grantAppSlug}
                          onChange={(e) => setGrantAppSlug(e.target.value)}
                          placeholder="App name (e.g. shop)"
                          className="rounded-[7px] border border-line bg-well px-3 py-2 text-xs font-mono text-fg"
                        />
                        <button
                          type="button"
                          onClick={handleAddAppTarget}
                          disabled={!grantAppServerId || !grantAppSlug.trim()}
                          className={buttonSecondary}
                        >
                          Add app
                        </button>
                      </div>
                      {grantAppTargets.length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {grantAppTargets.map((t) => {
                            const srv = sortedServers.find(
                              (s) => s.serverId === t.serverId,
                            );
                            return (
                              <span
                                key={`${t.serverId}:${t.slug}`}
                                className="inline-flex items-center gap-1.5 rounded-[6px] border border-line bg-surface-2 px-2.5 py-1 text-xs text-fg"
                              >
                                <span>
                                  {srv?.label ?? t.serverId} /{" "}
                                  <strong className="font-mono">{t.slug}</strong>
                                </span>
                                <button
                                  type="button"
                                  aria-label={`Remove ${t.slug}`}
                                  onClick={() =>
                                    setGrantAppTargets((prev) =>
                                      prev.filter(
                                        (x) =>
                                          !(
                                            x.serverId === t.serverId &&
                                            x.slug === t.slug
                                          ),
                                      ),
                                    )
                                  }
                                  className="text-muted hover:text-bad cursor-pointer"
                                >
                                  ×
                                </button>
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-line">
                  <input
                    type="password"
                    value={grantPassphrase}
                    onChange={(e) => setGrantPassphrase(e.target.value)}
                    placeholder="Owner password to confirm"
                    className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                  />
                  {twoFactorEnabled && (
                    <input
                      type="text"
                      value={grantTotp}
                      onChange={(e) => setGrantTotp(e.target.value)}
                      placeholder="2FA code"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                    />
                  )}
                </div>
                <button
                  type="button"
                  disabled={
                    grantBusy ||
                    !grantTokenId ||
                    !grantPassphrase ||
                    (grantServerIds.length === 0 &&
                      (!grantAllowRestarts || grantAppTargets.length === 0))
                  }
                  onClick={() => void handleCreateGrant()}
                  className={buttonPrimary}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Grant expiring access
                </button>
              </div>
            )}
          </div>

          <div className="surface-panel p-5 space-y-3">
            <SectionHeading title={`Fleet AI grants (${grants.length})`} />
            {grants.length === 0 ? (
              <p className="text-xs text-muted">
                No fleet AI grants created yet. Every AI pass can only see this local server.
              </p>
            ) : (
              <div className="space-y-2.5">
                {grants.map((g) => (
                  <div
                    key={g.id}
                    className="rounded-[8px] border border-line bg-well p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-fg">
                          {g.label}
                        </span>
                        <span
                          className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${badgeClass(
                            g.status === "active"
                              ? "ok"
                              : g.status === "expired"
                                ? "muted"
                                : "bad",
                          )}`}
                        >
                          {g.status === "active"
                            ? "Active"
                            : g.status === "expired"
                              ? "Expired"
                              : "Revoked"}
                        </span>
                        {g.tokenName && (
                          <span className="text-xs text-muted">
                            Pass: <strong className="text-fg-2">{g.tokenName}</strong>
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted">
                        {g.serverReadIds.length > 0
                          ? `Read servers: ${g.serverReadIds
                              .map((id) => g.serverLabels[id] ?? id)
                              .join(", ")}`
                          : "No server-wide read access"}
                        {g.appTargets.length > 0
                          ? ` · App-only targets: ${g.appTargets
                              .map(
                                (t) =>
                                  `${g.serverLabels[t.serverId] ?? t.serverId}/${t.slug}`,
                              )
                              .join(", ")}`
                          : ""}
                      </p>
                      <p className="text-[11px] text-subtle">
                        Expires{" "}
                        {new Date(g.effectiveExpiresAt ?? g.expiresAt).toLocaleString()}
                        {g.parentPassExpired ? " (parent AI pass inactive)" : ""}
                        {g.lastUsedAt
                          ? ` · Last used ${new Date(g.lastUsedAt).toLocaleString()}`
                          : " · Never used"}
                      </p>
                    </div>
                    {g.status === "active" && (
                      <button
                        type="button"
                        disabled={grantBusy}
                        onClick={() => void handleRevokeGrant(g.id)}
                        className="btn-press inline-flex items-center justify-center min-h-[32px] rounded-[7px] border border-bad-line bg-bad-soft px-3 py-1 text-xs font-semibold text-bad hover:bg-bad/20 cursor-pointer shrink-0"
                      >
                        Revoke now
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-VIEW 4: CONNECT & PAIRING */}
      {subView === "connect" && (
        <div className="space-y-5">
          {pairingNotice && (
            <div className="rounded-[10px] border border-ok-line bg-ok-soft px-4 py-3 text-sm text-ok">
              {pairingNotice}
            </div>
          )}
          {pairingError && (
            <div className="rounded-[10px] border border-bad-line bg-bad-soft px-4 py-3 text-sm text-bad">
              {pairingError}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* HUB SIDE */}
            <div className="surface-panel p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-cpu" />
                <h3 className="text-base font-semibold text-fg">
                  Use this server as your Hub
                </h3>
              </div>

              {status === null ? (
                <div className="space-y-2 text-xs text-muted">
                  <p>
                    {loading
                      ? "Checking hub status…"
                      : "Could not load hub status. Refresh to check whether Hub mode is enabled."}
                  </p>
                  {!loading && (
                    <button
                      type="button"
                      onClick={() => void loadFleet(true, true)}
                      className={buttonSecondary}
                    >
                      Retry
                    </button>
                  )}
                </div>
              ) : !status.hubEnabled ? (
                <div className="space-y-3">
                  <p className="text-xs text-muted">
                    Turning on Hub mode lets other VPSAgent servers send read-only health check-ins here over HTTPS (preferring Tailscale <code className="text-fg-2">*.ts.net</code> when enabled).
                  </p>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted">This hub&apos;s https:// address</span>
                    <input
                      type="url"
                      value={hubOriginInput}
                      onChange={(e) => setHubOriginInput(e.target.value)}
                      placeholder="https://hub.example.ts.net"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                    />
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={hubPassphrase}
                      onChange={(e) => setHubPassphrase(e.target.value)}
                      placeholder="Owner password"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    />
                    {twoFactorEnabled && (
                      <input
                        type="text"
                        value={hubTotp}
                        onChange={(e) => setHubTotp(e.target.value)}
                        placeholder="2FA code"
                        className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                      />
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={pairingBusy || !hubOriginInput || !hubPassphrase}
                    onClick={() => void handleEnableHub()}
                    className={buttonPrimary}
                  >
                    Enable Hub mode
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="surface-well rounded-[8px] p-3 text-xs space-y-1">
                    <p className="text-ok font-medium">Hub mode active</p>
                    <p className="font-mono text-fg-2 break-all">
                      {status.hubOrigin}
                    </p>
                  </div>

                  {/* Create one-time invite */}
                  <div className="space-y-2.5 border-t border-line pt-3">
                    <p className="text-xs font-semibold text-fg">
                      1. Create a 5-minute single-use invite
                    </p>
                    <input
                      type="text"
                      value={inviteLabel}
                      onChange={(e) => setInviteLabel(e.target.value)}
                      placeholder="Server name (e.g. Paris - Production)"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    />
                    <input
                      type="url"
                      value={inviteOrigin}
                      onChange={(e) => setInviteOrigin(e.target.value)}
                      placeholder="That server's dashboard https:// origin"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="password"
                        value={invitePassphrase}
                        onChange={(e) => setInvitePassphrase(e.target.value)}
                        placeholder="Owner password"
                        className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                      />
                      {twoFactorEnabled && (
                        <input
                          type="text"
                          value={inviteTotp}
                          onChange={(e) => setInviteTotp(e.target.value)}
                          placeholder="2FA code"
                          className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                        />
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={
                        pairingBusy || !inviteLabel || !inviteOrigin || !invitePassphrase
                      }
                      onClick={() => void handleCreateInvite()}
                      className={buttonPrimary}
                    >
                      Create one-time invite
                    </button>
                  </div>

                  {createdInvite && (
                    <div className="rounded-[9px] border border-warn-line bg-warn-soft p-3.5 space-y-2 text-xs">
                      <p className="font-semibold text-warn">
                        One-time invite (shown once · expires in 5 minutes)
                      </p>
                      <p className="text-fg-2">
                        Paste these only into the other server&apos;s signed-in dashboard. Never share in chat or AI prompts.
                      </p>
                      <div className="space-y-1.5 font-mono">
                        <div className="flex items-center justify-between gap-2 bg-well rounded px-2.5 py-1.5">
                          <span className="truncate">ID: {createdInvite.inviteId}</span>
                          <button
                            type="button"
                            aria-label="Copy invite ID"
                            onClick={() =>
                              void handleCopy("inviteId", createdInvite.inviteId)
                            }
                            className="text-muted hover:text-fg cursor-pointer"
                          >
                            {copiedField === "inviteId" ? (
                              <Check className="h-3.5 w-3.5 text-ok" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                        <div className="flex items-center justify-between gap-2 bg-well rounded px-2.5 py-1.5">
                          <span className="truncate">Code: {createdInvite.inviteCode}</span>
                          <button
                            type="button"
                            aria-label="Copy invite code"
                            onClick={() =>
                              void handleCopy("inviteCode", createdInvite.inviteCode)
                            }
                            className="text-muted hover:text-fg cursor-pointer"
                          >
                            {copiedField === "inviteCode" ? (
                              <Check className="h-3.5 w-3.5 text-ok" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Pending invites waiting for SAS confirmation */}
                  {(status.invites ?? []).filter(
                    (i) => i.status === "pending_confirmation",
                  ).length > 0 && (
                    <div className="space-y-2.5 border-t border-line pt-3">
                      <p className="text-xs font-semibold text-fg">
                        2. Confirm matching verification code
                      </p>
                      {status.invites
                        .filter((i) => i.status === "pending_confirmation")
                        .map((inv) => (
                          <div
                            key={inv.id}
                            className="surface-well rounded-[8px] p-3 space-y-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-fg">{inv.label}</span>
                              <span className="font-mono text-ok font-semibold">
                                Code: {inv.sasCode}
                              </span>
                            </div>
                            <p className="text-muted">
                              Confirm this exact code appears on {inv.dashboardOrigin} before activating.
                            </p>
                            {confirmInviteId === inv.id ? (
                              <div className="space-y-2">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                  <input
                                    type="password"
                                    value={confirmInvitePass}
                                    onChange={(e) => setConfirmInvitePass(e.target.value)}
                                    placeholder="Owner password"
                                    className="w-full rounded-[7px] border border-line bg-surface px-2.5 py-1.5 text-xs text-fg"
                                  />
                                  {twoFactorEnabled && (
                                    <input
                                      type="text"
                                      value={confirmInviteTotp}
                                      onChange={(e) => setConfirmInviteTotp(e.target.value)}
                                      placeholder="2FA code"
                                      className="w-full rounded-[7px] border border-line bg-surface px-2.5 py-1.5 text-xs font-mono text-fg"
                                    />
                                  )}
                                </div>
                                <button
                                  type="button"
                                  disabled={pairingBusy || !confirmInvitePass}
                                  onClick={() => void handleConfirmInviteOnHub(inv.id)}
                                  className={buttonPrimary}
                                >
                                  Confirm code &amp; activate
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmInviteId(inv.id)}
                                className={buttonSecondary}
                              >
                                Code matches — confirm
                              </button>
                            )}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* MEMBER SIDE */}
            <div className="surface-panel p-5 space-y-4">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-ram" />
                <h3 className="text-base font-semibold text-fg">
                  Connect this server to a Hub
                </h3>
              </div>

              {status === null ? (
                <div className="space-y-2 text-xs text-muted">
                  <p>
                    {loading
                      ? "Checking member connection status…"
                      : "Could not load member connection status. Refresh to retry."}
                  </p>
                  {!loading && (
                    <button
                      type="button"
                      onClick={() => void loadFleet(true, true)}
                      className={buttonSecondary}
                    >
                      Retry
                    </button>
                  )}
                </div>
              ) : status.memberLink &&
              (status.memberLink.status === "active" ||
                status.memberLink.status === "pending_confirmation" ||
                status.memberLink.status === "repair_required") ? (
                <div className="space-y-3 text-xs">
                  <div className="surface-well rounded-[8px] p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-fg">Hub connection</span>
                      <span
                        className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${badgeClass(
                          status.memberLink.status === "active" ? "ok" : "warn",
                        )}`}
                      >
                        {status.memberLink.status === "active"
                          ? "Connected (read-only)"
                          : status.memberLink.status === "pending_confirmation"
                            ? "Waiting for verification"
                            : "Re-pair required"}
                      </span>
                    </div>
                    <p className="font-mono text-fg-2 break-all">
                      {status.memberLink.hubOrigin}
                    </p>
                    {status.memberLink.sasCode &&
                      status.memberLink.status === "pending_confirmation" && (
                        <p className="text-ok font-mono font-semibold">
                          Verification code: {status.memberLink.sasCode}
                        </p>
                      )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={memberPassphrase}
                      onChange={(e) => setMemberPassphrase(e.target.value)}
                      placeholder="Owner password"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    />
                    {twoFactorEnabled && (
                      <input
                        type="text"
                        value={memberTotp}
                        onChange={(e) => setMemberTotp(e.target.value)}
                        placeholder="2FA code"
                        className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                      />
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {status.memberLink.status === "pending_confirmation" && (
                      <button
                        type="button"
                        disabled={pairingBusy || !memberPassphrase}
                        onClick={() => void handleConfirmAsMember()}
                        className={buttonPrimary}
                      >
                        Confirm code &amp; activate
                      </button>
                    )}
                    {status.memberLink.status === "active" && (
                      <button
                        type="button"
                        disabled={pairingBusy || !memberPassphrase}
                        onClick={() => void handleRotateMemberKey()}
                        className={buttonSecondary}
                      >
                        Rotate signing key
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pairingBusy || !memberPassphrase}
                      onClick={() => void handleRevokeMemberLink()}
                      className="btn-press inline-flex items-center justify-center min-h-[36px] rounded-[7px] border border-bad-line bg-bad-soft px-3.5 py-1.5 text-[13px] font-semibold text-bad hover:bg-bad/20 disabled:opacity-40 cursor-pointer"
                    >
                      Disconnect from hub
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-muted">
                    Enter the one-time invite created on your Hub server. This server connects outbound over HTTPS and shares read-only health numbers only.
                  </p>
                  <input
                    type="url"
                    value={memberHubOrigin}
                    onChange={(e) => setMemberHubOrigin(e.target.value)}
                    placeholder="Hub https:// origin"
                    className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                  />
                  <input
                    type="text"
                    value={memberInviteId}
                    onChange={(e) => setMemberInviteId(e.target.value)}
                    placeholder="Invite ID (inv_...)"
                    className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                  />
                  <input
                    type="password"
                    value={memberInviteCode}
                    onChange={(e) => setMemberInviteCode(e.target.value)}
                    placeholder="One-time invite code"
                    className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="password"
                      value={memberPassphrase}
                      onChange={(e) => setMemberPassphrase(e.target.value)}
                      placeholder="Owner password"
                      className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm text-fg"
                    />
                    {twoFactorEnabled && (
                      <input
                        type="text"
                        value={memberTotp}
                        onChange={(e) => setMemberTotp(e.target.value)}
                        placeholder="2FA code"
                        className="w-full rounded-[7px] border border-line bg-well px-3 py-2 text-sm font-mono text-fg"
                      />
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={
                      pairingBusy ||
                      !memberHubOrigin ||
                      !memberInviteId ||
                      !memberInviteCode ||
                      !memberPassphrase
                    }
                    onClick={() => void handlePairAsMember()}
                    className={buttonPrimary}
                  >
                    Start pairing
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
