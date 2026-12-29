import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import { deploymentRegistry, TESTNET_GENESIS_HASH, parseHash32 } from "@ckb-automata/core";
import { hexFrom } from "@ckb-ccc/shell";

import { loadOperatorAutomationDeployment } from "../operator-automation-manifest.ts";
import { CsrChain } from "./chain.ts";
import { CsrWorker } from "./worker.ts";

const SUPPORTED_OPERATOR_MANIFEST =
  "803e6837a5522bf2007ac0b3cc7454476287f8ffc971f7c8c8db84ec3fc753b7";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function integer(name: string) {
  const value = required(name);
  if (!/^[1-9][0-9]{0,18}$/.test(value)) throw new Error(`Invalid ${name}`);
  return BigInt(value);
}

function point(name: string) {
  const match = /^(0x[0-9a-f]{64}):(0|[1-9][0-9]{0,9})$/.exec(required(name));
  if (!match || Number(match[2]) > 0xffffffff) throw new Error(`Invalid ${name}`);
  return { txHash: hexFrom(match[1]!), index: Number(match[2]) };
}

async function run() {
  const [command, ...extraArgs] = process.argv.slice(2);
  if (
    extraArgs.length ||
    (command !== undefined && command !== "--check" && command !== "--status")
  ) {
    throw new Error("CSR worker accepts only --check or --status");
  }
  const provision = process.env["CSR_SPONSOR_ENABLED"] === "true";
  if (
    process.env["CKB_NETWORK"] !== "ckb_testnet" ||
    process.env["CKB_GENESIS_HASH"] !== TESTNET_GENESIS_HASH
  ) {
    throw new Error("CSR worker requires explicit CKB testnet configuration");
  }
  const rpc = required("CSR_RPC_URL");
  const rpcUrl = new URL(rpc);
  if (
    rpcUrl.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(rpcUrl.hostname) ||
    rpcUrl.username ||
    rpcUrl.password ||
    rpcUrl.search ||
    rpcUrl.hash
  ) {
    throw new Error("CSR_RPC_URL must address a local node");
  }
  const loaded = await deploymentRegistry.load(TESTNET_GENESIS_HASH);
  if (loaded.status !== "ok") throw new Error("Missing CKAutomata testnet deployment");
  const privateKey = required("CSR_SPONSOR_PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("Invalid CSR sponsor key");
  const database = required("DATABASE_URL");
  const runnerLock = parseHash32(required("CSR_RUNNER_LOCK_HASH"));
  const runnerPayout = parseHash32(process.env["CSR_RUNNER_PAYOUT_LOCK_HASH"] ?? runnerLock);
  const limits = {
    startBlock: integer("CSR_SPONSOR_START_BLOCK"),
    dailyCapacity: integer("CSR_DAILY_CAPACITY_SHANNONS"),
    outstandingCapacity: integer("CSR_OUTSTANDING_CAPACITY_SHANNONS"),
    allowlist: (process.env["CSR_PAYMENT_ALLOWLIST"] ?? "")
      .split(",")
      .filter(Boolean)
      .map((value) => hexFrom(parseHash32(value.trim()))),
    excludedRecipientLocks: [runnerLock, runnerPayout],
  };
  const manifest = {
    point: point("CSR_SERVICE_MANIFEST_OUTPOINT"),
    dataHash: hexFrom(parseHash32(required("CSR_SERVICE_MANIFEST_DATA_HASH"))),
  };
  const serviceCode = point("CSR_SERVICE_CODE_OUTPOINT");
  const chain = new CsrChain(rpc, hexFrom(privateKey));
  const sql = postgres(database, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 20,
    onnotice: () => undefined,
  });
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    const operator = await loadOperatorAutomationDeployment(
      fileURLToPath(
        new URL("../../../../deploy/manifests/operator-automation-testnet.json", import.meta.url),
      ),
      chain.reader,
      TESTNET_GENESIS_HASH,
    );
    if (operator.manifestSha256 !== SUPPORTED_OPERATOR_MANIFEST) {
      throw new Error("CSR only supports the pinned CKAutomata operator-automation deployment");
    }
    const sponsor = await chain.verify(loaded.deployment, serviceCode, manifest);
    const [registeredSponsor] = await sql`
      SELECT 1 FROM operator_registrations WHERE network_id='ckb_testnet' AND lock_hash=${sponsor.hash()}
    `;
    if (
      sponsor.hash() === operator.defaultPreferredOperatorLockHash ||
      sponsor.hash() === runnerLock ||
      sponsor.hash() === runnerPayout ||
      registeredSponsor
    ) {
      throw new Error("The sponsor must use a separate wallet");
    }
    const [network] = await sql<{ genesis_hash: string }[]>`
      SELECT genesis_hash FROM networks WHERE id='ckb_testnet'
    `;
    if (network?.genesis_hash !== TESTNET_GENESIS_HASH)
      throw new Error("Database testnet identity mismatch");
    const worker = new CsrWorker(sql, chain, loaded.deployment, operator, sponsor, limits);
    if (command === "--status") {
      const totals = await sql`
        SELECT state, count(*)::integer AS jobs, sum(reserved_capacity)::text AS shannons
        FROM csr_sponsorships GROUP BY state ORDER BY state
      `;
      const active = await sql`
        SELECT job_id, tx_hash, reserved_capacity::text, state, created_at
        FROM csr_sponsorships WHERE state IN ('pending','funded') ORDER BY created_at LIMIT 100
      `;
      console.log(JSON.stringify({ newSponsorship: provision, totals, active }));
      return;
    }
    if (command === "--check") {
      await sql`SELECT 1 FROM csr_sponsorships LIMIT 1`;
      const [chainTip, indexerTip] = await Promise.all([
        chain.reader.getTipHeader(),
        chain.reader.getIndexerTip(),
      ]);
      if (
        chainTip.number < indexerTip.blockNumber ||
        (chainTip.number === indexerTip.blockNumber && chainTip.hash !== indexerTip.blockHash) ||
        chainTip.number - indexerTip.blockNumber >=
          BigInt(loaded.deployment.confirmation.requiredDepth)
      ) {
        throw new Error("CSR requires a current chain indexer");
      }
      console.log("CSR testnet deployment, sponsor, database and indexer verified");
      return;
    }
    console.log(`CSR worker started (new sponsorship ${provision ? "enabled" : "paused"})`);
    while (!stop.signal.aborted) {
      try {
        await worker.tick(provision);
      } catch (error) {
        console.error("CSR tick failed", error instanceof Error ? error.name : "UnknownError");
      }
      if (!stop.signal.aborted)
        await wait(15_000, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await Promise.all([chain.close(), sql.end({ timeout: 5 })]);
  }
}

await run().catch((error) => {
  console.error("CSR startup failed", error instanceof Error ? error.name : "UnknownError");
  process.exitCode = 1;
});
