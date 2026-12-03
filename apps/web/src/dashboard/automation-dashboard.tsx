"use client";

import { Activity, BookOpenText, Landmark, Plus } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  createApiClient,
  type ApiJobList,
  type ApiQuery,
  type AutomataApiClient,
} from "@ckb-automata/api-client";

import { useWalletSession } from "../ccc/session.tsx";
import { createLiveDataProvider, LIVE_DATA_LABEL } from "../data-provider.ts";
import { browserWebEnvironment } from "../environment.ts";
import { usePublicDeploymentMetadata } from "../public-deployment-gate.tsx";
import { requestErrorMessage } from "../request-errors.ts";
import { readAutomationTitles } from "../setup/automation-title.ts";
import { latestObservedBlock, readNetworkTipBlock } from "../time/chain-time.ts";
import {
  AutomationDashboardView,
  type DashboardLoadState,
  type DashboardMode,
} from "./dashboard-view.tsx";
import type { DashboardJob, RecipientAmountsByJob } from "./dashboard-model.ts";
import { DaoHarvestDashboard } from "../dao-harvest/dao-harvest-dashboard.tsx";

const PAGE_SIZE = 12;
const DASHBOARD_REFRESH_MS = 15_000;
const EMPTY_ITEMS: ApiJobList["items"] = Object.freeze([]);

interface LoadedDashboardPage {
  readonly cursor?: ApiQuery<"JobsController_list">["cursor"];
  readonly loadedAt: string;
  readonly referenceBlock?: string;
  readonly response: ApiJobList;
}

interface DashboardSnapshot {
  readonly key: string;
  readonly pages: readonly LoadedDashboardPage[];
  readonly pageIndex: number;
  readonly recipientAmounts: RecipientAmountsByJob;
  readonly exactSummary: ApiJobList["summary"] | undefined;
}

// Kept in this browser tab so detail-page navigation can restore the list immediately.
let lastDashboard: DashboardSnapshot | undefined;
let dashboardSelection: { mode: DashboardMode; state: string; template: string } = {
  mode: "public",
  state: "",
  template: "",
};

function browserApiClient(): AutomataApiClient {
  const environment = browserWebEnvironment();
  return createApiClient({ baseUrl: environment.apiUrl });
}

async function loadRecipientAmounts(
  api: AutomataApiClient,
  jobs: readonly DashboardJob[],
): Promise<RecipientAmountsByJob> {
  const entries = await Promise.all(
    jobs.map(async (job) => {
      try {
        const terms = await api.getJobTerms(job.jobId);
        return [job.jobId, terms.payout] as const;
      } catch {
        return [job.jobId, null] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

async function loadDashboardPage(
  api: AutomataApiClient,
  responsePromise: Promise<ApiJobList>,
  verifiedNetwork?: Awaited<ReturnType<AutomataApiClient["network"]>>,
): Promise<LoadedDashboardPage> {
  const [response, network] = await Promise.all([
    responsePromise,
    verifiedNetwork === undefined
      ? api.network().catch(() => undefined)
      : Promise.resolve(verifiedNetwork),
  ]);
  const referenceBlock = latestObservedBlock(
    readNetworkTipBlock(network),
    response.indexCheckpoint?.blockNumber,
    ...response.items.map((job) => job.source.block.number),
  );
  return {
    loadedAt: new Date().toISOString(),
    ...(referenceBlock === undefined ? {} : { referenceBlock }),
    response,
  };
}

function fullSummaryQuery(query: ApiQuery<"JobsController_list">): ApiQuery<"JobsController_list"> {
  return { ...query, limit: 1, summary: "full" };
}

export function AutomationDashboard() {
  const session = useWalletSession();
  const apiResult = useMemo(() => {
    try {
      const provider = createLiveDataProvider(browserApiClient);
      return { api: provider.load() } as const;
    } catch {
      return { api: undefined } as const;
    }
  }, []);
  const harvestSetupHref = useMemo(() => {
    try {
      const environment = browserWebEnvironment();
      if (environment.daoHarvestV3SetupEnabled) return "/automations/new/dao-harvest-v3";
      if (environment.daoHarvestV2SetupEnabled) return "/automations/new/dao-harvest-v2";
    } catch {
      // An unconfigured deployment cannot offer setup.
    }
    return undefined;
  }, []);
  const [selection, setSelection] = useState(() => dashboardSelection);
  const { mode, state: stateFilter, template: templateFilter } = selection;
  const updateSelection = (next: typeof dashboardSelection) => {
    dashboardSelection = next;
    setSelection(next);
  };
  const owner = mode === "owner" && session.status === "ready" ? session.ownerLockHash : undefined;
  const ownerState =
    mode !== "owner"
      ? undefined
      : session.status !== "ready"
        ? "owner_required"
        : session.detailsStatus === "loading"
          ? "loading"
          : owner === undefined
            ? "error"
            : undefined;
  const scope = JSON.stringify([mode, owner, ownerState, stateFilter, templateFilter]);

  return (
    <div className="harvest-workspace">
      <header className="harvest-workspace__hero">
        <div>
          <span className="harvest-workspace__network">CKB Testnet</span>
          <h1>Nervos DAO Harvest</h1>
          <p>
            Track your original CKB deposit and see when your next compensation harvest can run.
          </p>
          <Link className="harvest-workspace__action" href={harvestSetupHref ?? "/how-it-works"}>
            {harvestSetupHref ? (
              <Plus aria-hidden="true" size={18} />
            ) : (
              <BookOpenText aria-hidden="true" size={18} />
            )}
            {harvestSetupHref ? "Set up harvest" : "Read the harvest guide"}
          </Link>
        </div>
        <div aria-hidden="true" className="harvest-workspace__art">
          <span className="harvest-workspace__mark">
            <Landmark size={46} strokeWidth={1.35} />
          </span>
        </div>
      </header>
      <div className="harvest-workspace__toolbar">
        <div aria-label="Automation ownership" className="automation-mode" role="group">
          <button
            aria-pressed={mode === "owner"}
            onClick={() => updateSelection({ ...selection, mode: "owner" })}
            type="button"
          >
            My automations
          </button>
          <button
            aria-pressed={mode === "public"}
            onClick={() => updateSelection({ ...selection, mode: "public" })}
            type="button"
          >
            Public testnet
          </button>
        </div>
        <Link className="harvest-workspace__payments-link" href="#payment-automations">
          Scheduled &amp; recurring payments
        </Link>
      </div>
      <div className="harvest-workspace__content">
        <DaoHarvestDashboard mode={mode} />
        <aside aria-label="Dashboard resources" className="harvest-resources">
          <h2>Explore your workspace</h2>
          <Link href="/activity">
            <Activity aria-hidden="true" size={20} />
            <span>
              <strong>Recent activity</strong>
              <small>Follow transactions and execution attempts.</small>
            </span>
          </Link>
          <Link href="/how-it-works">
            <BookOpenText aria-hidden="true" size={20} />
            <span>
              <strong>Harvest guide</strong>
              <small>See how withdrawals mature and payouts reach your wallet.</small>
            </span>
          </Link>
        </aside>
      </div>
      <PaymentDashboard
        api={apiResult.api}
        cacheKey={scope}
        key={scope}
        mode={mode}
        owner={owner}
        ownerState={ownerState}
        stateFilter={stateFilter}
        templateFilter={templateFilter}
        onStateChange={(state) => updateSelection({ ...selection, state })}
        onTemplateChange={(template) => updateSelection({ ...selection, template })}
        onModeChange={(mode) => updateSelection({ ...selection, mode })}
      />
    </div>
  );
}

function PaymentDashboard({
  api,
  cacheKey,
  mode,
  owner,
  ownerState,
  stateFilter,
  templateFilter,
  onStateChange,
  onTemplateChange,
  onModeChange,
}: Readonly<{
  api: AutomataApiClient | undefined;
  cacheKey: string;
  mode: DashboardMode;
  owner: string | undefined;
  ownerState: DashboardLoadState | undefined;
  stateFilter: string;
  templateFilter: string;
  onStateChange: (value: string) => void;
  onTemplateChange: (value: string) => void;
  onModeChange: (value: DashboardMode) => void;
}>) {
  const session = useWalletSession();
  const verifiedNetwork = usePublicDeploymentMetadata();
  const [initial] = useState(() => (lastDashboard?.key === cacheKey ? lastDashboard : undefined));
  const [pages, setPages] = useState(initial?.pages ?? []);
  const [pageIndex, setPageIndex] = useState(initial?.pageIndex ?? 0);
  const [recipientAmounts, setRecipientAmounts] = useState(initial?.recipientAmounts ?? {});
  const [exactSummary, setExactSummary] = useState(initial?.exactSummary);
  const [summaryAmountsLoading, setSummaryAmountsLoading] = useState(initial === undefined);
  const [loadState, setLoadState] = useState<DashboardLoadState>(initial ? "ready" : "loading");
  const [paginationError, setPaginationError] = useState<string>();
  const [loadingPage, setLoadingPage] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [titles, setTitles] = useState<Readonly<Record<string, string>>>({});
  const nextRequest = useRef<AbortController | undefined>(undefined);
  const currentPage = pages[pageIndex];
  const cursor = currentPage?.cursor;
  const items = currentPage?.response.items ?? EMPTY_ITEMS;

  useEffect(() => setTitles(readAutomationTitles(window.localStorage)), [items]);
  useEffect(() => {
    if (pages.length === 0 || ownerState !== undefined) return;
    lastDashboard = { key: cacheKey, pages, pageIndex, recipientAmounts, exactSummary };
  }, [cacheKey, exactSummary, ownerState, pageIndex, pages, recipientAmounts]);
  useEffect(() => () => nextRequest.current?.abort(), []);

  const query = useMemo<ApiQuery<"JobsController_list">>(
    () => ({
      limit: PAGE_SIZE,
      ...(stateFilter
        ? { state: stateFilter as NonNullable<ApiQuery<"JobsController_list">["state"]> }
        : {}),
      ...(templateFilter
        ? { template: templateFilter as NonNullable<ApiQuery<"JobsController_list">["template"]> }
        : {}),
      summary: "compact",
    }),
    [stateFilter, templateFilter],
  );

  const list = useCallback(
    (request: ApiQuery<"JobsController_list">) =>
      owner === undefined ? api!.listJobs(request) : api!.listAccountJobs(owner, request),
    [api, owner],
  );

  useEffect(() => {
    if (api === undefined || ownerState !== undefined || loadingPage) return;
    let active = true;
    let refreshing = false;
    let initialNetwork = verifiedNetwork;
    const refresh = async () => {
      if (refreshing || nextRequest.current !== undefined) return;
      refreshing = true;
      try {
        const request = list(cursor === undefined ? query : { ...query, cursor });
        const page = await loadDashboardPage(api, request, initialNetwork);
        initialNetwork = undefined;
        if (!active || nextRequest.current !== undefined) return;
        setPages((current) => {
          const next =
            current[pageIndex]?.response.page.nextCursor === page.response.page.nextCursor
              ? [...current]
              : current.slice(0, pageIndex + 1);
          next[pageIndex] = { ...page, cursor };
          return next;
        });
        setLoadState("ready");
        const [amounts, summary] = await Promise.all([
          loadRecipientAmounts(api, page.response.items),
          list(fullSummaryQuery(query)).catch(() => undefined),
        ]);
        if (!active || nextRequest.current !== undefined) return;
        setRecipientAmounts(amounts);
        if (summary !== undefined) setExactSummary(summary.summary);
        setSummaryAmountsLoading(false);
      } catch {
        if (active && nextRequest.current === undefined) {
          setLoadState((current) => (current === "ready" ? current : "error"));
        }
      } finally {
        refreshing = false;
      }
    };

    void refresh();
    const timer = setInterval(() => void refresh(), DASHBOARD_REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [api, cursor, list, loadingPage, ownerState, pageIndex, query, refreshKey, verifiedNetwork]);

  const loadNextPage = () => {
    if (api === undefined || ownerState !== undefined || nextRequest.current !== undefined) return;
    if (pages[pageIndex + 1] !== undefined) {
      setPageIndex(pageIndex + 1);
      setPaginationError(undefined);
      return;
    }
    const nextCursor = currentPage?.response.page.nextCursor;
    if (nextCursor == null) return;

    const request = new AbortController();
    nextRequest.current = request;
    setLoadingPage(true);
    setPaginationError(undefined);
    void loadDashboardPage(api, list({ ...query, cursor: nextCursor }))
      .then((page) => {
        if (request.signal.aborted) return;
        setPages((current) => [
          ...current.slice(0, pageIndex + 1),
          { ...page, cursor: nextCursor },
        ]);
        setPageIndex(pageIndex + 1);
      })
      .catch((reason: unknown) => {
        if (!request.signal.aborted) setPaginationError(requestErrorMessage("dashboard", reason));
      })
      .finally(() => {
        if (request.signal.aborted) return;
        nextRequest.current = undefined;
        setLoadingPage(false);
      });
  };

  return (
    <AutomationDashboardView
      embedded
      checkpointAt={currentPage?.loadedAt}
      checkpointBlock={currentPage?.referenceBlock}
      dataSourceLabel={LIVE_DATA_LABEL}
      hasNextPage={currentPage?.response.page.nextCursor != null}
      hasPreviousPage={pageIndex > 0}
      items={items}
      pendingItems={currentPage?.response.pendingItems ?? []}
      loadState={ownerState ?? (api === undefined ? "error" : loadState)}
      loadingPage={loadingPage}
      mode={mode}
      pageIndex={pageIndex}
      pageSize={PAGE_SIZE}
      paginationError={paginationError}
      recipientAmounts={recipientAmounts}
      summary={exactSummary ?? currentPage?.response.summary}
      summaryAmountsLoading={summaryAmountsLoading}
      totalItems={currentPage?.response.page.totalItems ?? 0}
      onConnect={session.open}
      onNextPage={loadNextPage}
      onPreviousPage={() => {
        setPageIndex((current) => Math.max(0, current - 1));
        setPaginationError(undefined);
      }}
      onModeChange={onModeChange}
      onRetry={() => {
        if (ownerState !== undefined) session.refreshDetails();
        setPaginationError(undefined);
        setRefreshKey((current) => current + 1);
      }}
      onStateChange={onStateChange}
      onTemplateChange={onTemplateChange}
      stateFilter={stateFilter}
      templateFilter={templateFilter}
      titles={titles}
    />
  );
}
