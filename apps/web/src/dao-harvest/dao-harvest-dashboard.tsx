"use client";

import { Clock3, Landmark, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import {
  createApiClient,
  type AutomataApiClient,
  type ApiDaoHarvestV3,
} from "@ckb-automata/api-client";
import { Button, InlineNotice } from "@ckb-automata/ui";

import { LoadingShell } from "../scaffold/loading-shell.tsx";
import { useWalletSession } from "../ccc/session.tsx";
import type { DashboardMode } from "../dashboard/dashboard-view.tsx";
import { browserWebEnvironment } from "../environment.ts";
import { readAutomationTitles } from "../setup/automation-title.ts";
import { publicOnlyDaoAutomations, visibleDaoAutomations } from "./dashboard-visibility.ts";
import { daoHarvestPresentation, formatHarvestPrincipal } from "./presentation.ts";
import { daoHarvestV2Presentation, harvestV2Amount } from "./v2-presentation.ts";

const V3_STATUS = {
  deposited: {
    label: "Waiting",
    detail: "Waiting for the next DAO withdrawal window",
    tone: "info",
  },
  withdrawing: {
    label: "Withdrawing",
    detail: "Compensation can be claimed after DAO maturity",
    tone: "info",
  },
  owner_withdrawing: {
    label: "Owner exit",
    detail: "View the maturity and owner withdrawal details",
    tone: "warning",
  },
  completed: { label: "Completed", detail: "All approved harvests are complete", tone: "success" },
  recovered: { label: "Recovered", detail: "The owner recovered this position", tone: "neutral" },
  closed: { label: "Closed", detail: "This harvest position is closed", tone: "neutral" },
} as const satisfies Record<
  ApiDaoHarvestV3["state"],
  { label: string; detail: string; tone: string }
>;

function HarvestPositionLink({
  amount,
  detail,
  href,
  progress,
  status,
  title,
}: Readonly<{
  amount: string;
  detail: string;
  href: string;
  progress: string;
  status: { label: string; tone: string };
  title: string;
}>) {
  return (
    <Link className="harvest-position" href={href}>
      <span aria-hidden="true" className="harvest-position__icon">
        <Landmark size={18} />
      </span>
      <div className="harvest-position__copy">
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
      <dl className="harvest-position__facts">
        <div>
          <dt>Original deposit</dt>
          <dd>{amount}</dd>
        </div>
        <div>
          <dt>Harvests completed</dt>
          <dd>{progress}</dd>
        </div>
      </dl>
      <span className={`ui-status ui-status--${status.tone}`}>{status.label}</span>
    </Link>
  );
}

function loadHarvestPositions(client: AutomataApiClient) {
  return Promise.all([
    client.listDaoHarvest({ limit: 20 }),
    client.listDaoHarvestV2({ limit: 20 }),
    client.listDaoHarvestV3({ limit: 20 }),
  ]);
}

// The feeds are public. Owner filtering still uses the current wallet every render.
let lastHarvestPositions: Awaited<ReturnType<typeof loadHarvestPositions>> | undefined;
const HARVEST_REFRESH_MS = 15_000;

export function DaoHarvestDashboard({ mode }: Readonly<{ mode: DashboardMode }>) {
  const session = useWalletSession();
  const client = useMemo(() => {
    try {
      return createApiClient({ baseUrl: browserWebEnvironment().apiUrl });
    } catch {
      return undefined;
    }
  }, []);
  const [positions, setPositions] = useState(() => lastHarvestPositions);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [titles, setTitles] = useState<Readonly<Record<string, string>>>({});
  const [legacy, v2, v3] = positions ?? [];
  const items = legacy?.items ?? [];
  const pendingItems = legacy?.pendingItems ?? [];
  const v2Items = v2?.items ?? [];
  const v2PendingItems = v2?.pendingItems ?? [];
  const v3Items = v3?.items ?? [];
  const state =
    positions !== undefined ? "ready" : failed || client === undefined ? "error" : "loading";

  useEffect(() => setTitles(readAutomationTitles(window.localStorage)), [positions]);
  useEffect(() => {
    if (client === undefined) return;
    let active = true;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const result = await loadHarvestPositions(client);
        if (!active) return;
        lastHarvestPositions = result;
        setPositions(result);
        setFailed(false);
      } catch {
        if (active) setFailed(true);
      } finally {
        refreshing = false;
      }
    };

    void refresh();
    const timer = setInterval(() => void refresh(), HARVEST_REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [client, retry]);

  const ownerLockHash = session.status === "ready" ? session.ownerLockHash : undefined;
  const walletRequired = mode === "owner" && session.status !== "ready";
  const walletLoading =
    mode === "owner" && session.status === "ready" && session.detailsStatus === "loading";
  const walletUnavailable =
    mode === "owner" && session.status === "ready" && !walletLoading && ownerLockHash === undefined;
  const showPositions = !walletRequired && !walletLoading && !walletUnavailable;
  const visibleItems = visibleDaoAutomations(items, mode, ownerLockHash);
  const visiblePending = visibleDaoAutomations(pendingItems, mode, ownerLockHash);
  const visibleV2Items = visibleDaoAutomations(v2Items, mode, ownerLockHash);
  const visibleV3Items = visibleDaoAutomations(v3Items, mode, ownerLockHash);
  const visibleV2PendingItems = publicOnlyDaoAutomations(v2PendingItems, mode);
  const positionCount = visibleItems.length + visibleV2Items.length + visibleV3Items.length;
  const pendingCount = visiblePending.length + visibleV2PendingItems.length;
  const hasRecords = positionCount + pendingCount > 0;

  return (
    <section className="harvest-dashboard" aria-labelledby="harvest-dashboard-title">
      <header className="harvest-dashboard__header">
        <div>
          <span className="harvest-dashboard__icon">
            <Landmark aria-hidden="true" size={20} />
          </span>
          <div>
            <h2 id="harvest-dashboard-title">
              {mode === "owner" ? "My harvest positions" : "Public harvest positions"}
            </h2>
            <p>View withdrawal stages, original deposits, and harvest progress.</p>
          </div>
        </div>
        {showPositions && state === "ready" ? (
          <span className="harvest-dashboard__count">
            {positionCount} {positionCount === 1 ? "position" : "positions"} shown
            {pendingCount > 0 ? `, ${pendingCount} pending` : ""}
          </span>
        ) : null}
      </header>
      {walletRequired ? (
        <InlineNotice title="Connect your wallet to see your harvests" tone="info">
          <Button onClick={session.open} tone="secondary">
            Connect wallet
          </Button>
        </InlineNotice>
      ) : null}
      {walletUnavailable ? (
        <InlineNotice title="Wallet details unavailable" tone="warning">
          <Button onClick={session.refreshDetails} tone="secondary">
            Refresh wallet details
          </Button>
        </InlineNotice>
      ) : null}
      {walletLoading || (showPositions && state === "loading") ? (
        <LoadingShell layout="list" />
      ) : null}
      {showPositions && state === "error" ? (
        <InlineNotice title="Could not load harvest positions" tone="danger">
          <p>Please try again.</p>
          <Button
            icon={<RefreshCw size={16} />}
            onClick={() => {
              setFailed(false);
              setRetry((value) => value + 1);
            }}
            tone="secondary"
          >
            Try again
          </Button>
        </InlineNotice>
      ) : null}
      {showPositions && state === "ready" && !hasRecords ? (
        <div className="harvest-dashboard__empty">
          <p>
            {mode === "owner"
              ? "No harvest positions for this wallet yet."
              : "No public testnet harvests found."}
          </p>
        </div>
      ) : null}
      {showPositions && state === "ready" && hasRecords ? (
        <div className="harvest-dashboard__rows">
          {visibleV3Items.map((item) => {
            const status = V3_STATUS[item.state];
            return (
              <HarvestPositionLink
                amount={harvestV2Amount(item.principalCapacity)}
                detail={status.detail}
                href={`/automations/dao-harvest-v3/${encodeURIComponent(item.jobId)}`}
                key={item.jobId}
                progress={`${item.progress.cycle} of ${item.progress.totalCycles}`}
                status={status}
                title={titles[item.jobId] ?? "Harvest compensation"}
              />
            );
          })}
          {visibleV2PendingItems.map((item) => (
            <div className="harvest-row harvest-row--pending" key={item.transactionHash}>
              <div>
                <strong>Harvest compensation</strong>
                <span>
                  {item.status === "submitting"
                    ? "Submitting to CKB testnet"
                    : "Waiting for testnet confirmation"}
                </span>
              </div>
              <div>
                <span className="ui-status ui-status--info">
                  {item.status === "submitting" ? "Submitting" : "Confirming"}
                </span>
                <small>Original amount stays protected</small>
              </div>
              <Clock3 aria-hidden="true" size={17} />
            </div>
          ))}
          {visibleV2Items.map((item) => {
            const presentation = daoHarvestV2Presentation(item);
            return (
              <HarvestPositionLink
                amount={harvestV2Amount(item.protectedAmount)}
                detail={presentation.action}
                href={`/automations/dao-harvest-v2/${encodeURIComponent(item.jobId)}`}
                key={item.jobId}
                progress={`${presentation.completedCycles} of ${presentation.totalCycles}`}
                status={{
                  label: presentation.statusLabel,
                  tone:
                    presentation.status === "recovery"
                      ? "danger"
                      : presentation.status === "completed"
                        ? "neutral"
                        : "info",
                }}
                title={titles[item.jobId] ?? "Harvest compensation"}
              />
            );
          })}
          {visiblePending.map((item) => {
            const confirmations = Math.min(Number(item.confirmations), item.requiredConfirmations);
            const statusLabel =
              item.status === "submitting"
                ? "Submitting"
                : item.status === "confirming"
                  ? "Confirming"
                  : "Waiting";
            const action =
              item.status === "submitting"
                ? "Submitting to CKB testnet"
                : item.status === "confirming"
                  ? `${confirmations}/${item.requiredConfirmations} confirmations`
                  : "Preparing automation details";
            return (
              <div className="harvest-row harvest-row--pending" key={item.jobId}>
                <div>
                  <strong>{titles[item.jobId] ?? "Harvest compensation"}</strong>
                  <span>{action}</span>
                </div>
                <div>
                  <span className="ui-status ui-status--info">{statusLabel}</span>
                  <strong>{formatHarvestPrincipal(item.principal)}</strong>
                  <small>0 of {item.progress.totalCycles} harvests</small>
                </div>
                <Clock3 aria-hidden="true" size={17} />
              </div>
            );
          })}
          {visibleItems.map((item) => {
            const presentation = daoHarvestPresentation(item);
            return (
              <HarvestPositionLink
                amount={formatHarvestPrincipal(item.principal)}
                detail={presentation.action}
                href={`/automations/dao-harvest/${encodeURIComponent(item.jobId)}`}
                key={item.jobId}
                progress={`${presentation.completedCycles} of ${presentation.totalCycles}`}
                status={{
                  label: presentation.statusLabel,
                  tone:
                    presentation.status === "recovery"
                      ? "danger"
                      : presentation.status === "completed"
                        ? "neutral"
                        : "info",
                }}
                title={titles[item.jobId] ?? "Harvest compensation"}
              />
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
