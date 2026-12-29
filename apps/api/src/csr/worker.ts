import { hexFrom, Script, type Hex } from "@ckb-ccc/shell";
import type postgres from "postgres";
import type {
  Hash32,
  OperatorAutomationDeployment,
  RegisteredDeployment,
} from "@ckb-automata/core";

import { decodeJob, encodeJob } from "../../../../deploy/csr/csr-job.mjs";
import { CsrChain, csrCapacity, decodeStoredTransaction, paymentKey } from "./chain.ts";
import { planCsrPayment } from "./payment.ts";

type Sponsorship = {
  job_id: Hex;
  payment_key: string;
  tx_hash: Hex;
  signed_tx: Hex;
  job_data: Hex;
  state: "pending" | "funded";
};

export interface CsrLimits {
  readonly startBlock: bigint;
  readonly dailyCapacity: bigint;
  readonly outstandingCapacity: bigint;
  readonly allowlist: readonly Hex[];
  readonly excludedRecipientLocks?: readonly Hash32[];
}

export class CsrWorker {
  private readonly sql: postgres.Sql;
  private readonly chain: CsrChain;
  private readonly deployment: RegisteredDeployment;
  private readonly operator: OperatorAutomationDeployment;
  private readonly sponsor: Script;
  private readonly limits: CsrLimits;
  private cursor: { block: bigint; job: string } | undefined;

  constructor(
    sql: postgres.Sql,
    chain: CsrChain,
    deployment: RegisteredDeployment,
    operator: OperatorAutomationDeployment,
    sponsor: Script,
    limits: CsrLimits,
  ) {
    this.sql = sql;
    this.chain = chain;
    this.deployment = deployment;
    this.operator = operator;
    this.sponsor = sponsor;
    this.limits = limits;
  }

  async tick(provision: boolean) {
    const [tip, indexer] = await Promise.all([
      this.chain.reader.getTipHeader(),
      this.chain.reader.getIndexerTip(),
    ]);
    const depth = BigInt(this.deployment.confirmation.requiredDepth);
    if (
      tip.number < depth ||
      tip.number < indexer.blockNumber ||
      (tip.number === indexer.blockNumber && tip.hash !== indexer.blockHash) ||
      tip.number - indexer.blockNumber >= depth
    ) {
      throw new Error("CSR requires a current chain indexer");
    }
    const stable = tip.number - depth + 1n;
    const pending = await this.sql<Sponsorship[]>`
      SELECT job_id, payment_key, tx_hash, signed_tx, job_data, state
      FROM csr_sponsorships WHERE state IN ('pending', 'funded')
      ORDER BY created_at
    `;
    if (!provision && pending.length === 0) return;
    const jobs = await this.chain.jobs();
    for (const item of pending) {
      const funded = decodeJob(item.job_data);
      if (funded.refundLockHash !== this.sponsor.hash())
        throw new Error("CSR sponsor identity changed");
      const status = await this.chain.reader.getTransactionStatus(item.tx_hash);
      if (status?.status === "rejected" && item.state === "pending") {
        await this
          .sql`UPDATE csr_sponsorships SET state='rejected' WHERE tx_hash=${item.tx_hash} AND state='pending'`;
        continue;
      }
      if (
        status?.status !== "committed" ||
        status.blockNumber === undefined ||
        status.blockNumber > stable ||
        status.blockNumber > indexer.blockNumber
      ) {
        if (
          (!status || status.status === "unknown") &&
          item.state === "pending" &&
          provision &&
          tip.number < funded.expiryBlock &&
          !jobs.has(item.payment_key)
        ) {
          await this.chain.broadcast(decodeStoredTransaction(item.signed_tx, item.tx_hash));
        }
        if (item.state === "pending" && tip.number >= funded.expiryBlock) {
          console.warn("CSR pending sponsorship needs reconciliation", item.tx_hash);
        }
        continue;
      }
      const matches = (jobs.get(item.payment_key) ?? []).filter(
        ({ job }) =>
          job.remainingRuns > 0 &&
          job.remainingRuns <= funded.remainingRuns &&
          encodeJob({ ...job, remainingRuns: funded.remainingRuns }) === item.job_data,
      );
      if (matches.length > 1) throw new Error("Multiple matching sponsored CSR cells");
      const active = matches[0];
      if (active) {
        if (item.state === "pending") {
          await this
            .sql`UPDATE csr_sponsorships SET state='funded' WHERE tx_hash=${item.tx_hash} AND state='pending'`;
        }
        if (tip.number >= funded.expiryBlock)
          await this.chain.refund(active.cell, active.job, this.sponsor, tip.number);
      } else if (indexer.blockNumber === tip.number) {
        // The complete, caught-up job scan has no current output in this schedule.
        await this
          .sql`UPDATE csr_sponsorships SET state='settled' WHERE tx_hash=${item.tx_hash} AND state IN ('pending', 'funded')`;
      }
    }
    if (!provision) return;
    let cursorBlock = this.cursor?.block ?? this.limits.startBlock;
    let cursorJob = this.cursor?.job ?? "";
    for (let page = 0; page < 8; page += 1) {
      const batch = await this.sql<
        {
          job_id: Hex;
          tx_hash: Hex;
          output_index: string;
          height: string;
          block_hash: Hex;
          live_tx_hash: Hex;
          live_index: string;
        }[]
      >`
        SELECT j.job_id, v.outpoint_tx_hash AS tx_hash, v.outpoint_index::text AS output_index,
          v.observed_block_number::text AS height, v.observed_block_hash AS block_hash,
          j.outpoint_tx_hash AS live_tx_hash, j.outpoint_index::text AS live_index
        FROM jobs j JOIN job_versions v ON v.network_id=j.network_id AND v.job_id=j.job_id
        WHERE j.network_id='ckb_testnet' AND j.state='live' AND j.policy_kind IN ('deadline','recurring')
          AND v.sequence=0 AND v.status <> 'orphaned' AND j.block_number <= ${stable.toString()}
          AND (v.observed_block_number,j.job_id) > (${cursorBlock.toString()}::numeric,${cursorJob})
          AND (${this.limits.allowlist.length === 0} OR j.job_id = ANY(${this.sql.array([...this.limits.allowlist], 1043)}::varchar[]))
          AND NOT EXISTS (SELECT 1 FROM csr_sponsorships s WHERE s.job_id=j.job_id)
        ORDER BY v.observed_block_number,j.job_id LIMIT 64
      `;
      for (const candidate of batch) {
        cursorBlock = BigInt(candidate.height);
        cursorJob = candidate.job_id;
        const source = await this.chain.reader.getTransactionStatus(candidate.tx_hash);
        if (
          source?.status !== "committed" ||
          source.blockHash !== candidate.block_hash ||
          source.blockNumber !== cursorBlock ||
          source.transaction.hash() !== candidate.tx_hash
        )
          continue;
        const liveJob = await this.chain.reader.getCellLive({
          txHash: candidate.live_tx_hash,
          index: BigInt(candidate.live_index),
        });
        if (!liveJob) continue;
        const job = await planCsrPayment({
          deployment: this.deployment,
          operator: this.operator,
          creation: source.transaction,
          outputIndex: Number(candidate.output_index),
          jobId: candidate.job_id,
          sponsor: this.sponsor,
          ...(this.limits.excludedRecipientLocks === undefined
            ? {}
            : {
                excludedRecipientLocks: this.limits.excludedRecipientLocks,
              }),
          tip: tip.number,
          liveJob,
          isLive: async (point) => (await this.chain.reader.getCellLive(point)) !== undefined,
          resolveLock: async (hash) => {
            const [known] = await this.sql<
              { code_hash: Hex; hash_type: "data" | "type" | "data1"; args: Hex }[]
            >`
              SELECT code_hash, hash_type, args FROM lock_resolutions
              WHERE network_id='ckb_testnet' AND lock_hash=${hash}
            `;
            if (known)
              return Script.from({
                codeHash: known.code_hash,
                hashType: known.hash_type,
                args: known.args,
              });
            // The owner lock is often visible in the creation transaction's funding inputs.
            for (const input of source.transaction.inputs.slice(0, 32)) {
              const previous = await this.chain.reader.getTransactionStatus(
                input.previousOutput.txHash,
              );
              const lock =
                previous?.status === "committed"
                  ? previous.transaction.outputs[Number(input.previousOutput.index)]?.lock
                  : undefined;
              if (lock?.hash() === hash) return lock;
            }
            return undefined;
          },
        });
        if (!job || jobs.has(paymentKey(job.payload))) continue;
        const reserved = csrCapacity(job);
        const prepared = await this.sql.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtextextended('ckautomata-csr-sponsor',0))`;
          const [budget] = await tx<{ daily: string; outstanding: string; blocked: boolean }[]>`
            SELECT coalesce(sum(reserved_capacity) FILTER (WHERE created_at >= now() - interval '24 hours'),0)::text AS daily,
              coalesce(sum(reserved_capacity) FILTER (WHERE state IN ('funded','pending')),0)::text AS outstanding,
              coalesce(bool_or(state='pending' OR job_id=${candidate.job_id}),false) AS blocked
            FROM csr_sponsorships
          `;
          if (
            !budget ||
            budget.blocked ||
            BigInt(budget.daily) + reserved > this.limits.dailyCapacity ||
            BigInt(budget.outstanding) + reserved > this.limits.outstandingCapacity
          )
            return;
          const built = await this.chain.build(job, this.sponsor, this.operator);
          if (!built) return;
          if (built.parked + built.fee !== reserved)
            throw new Error("CSR funding capacity changed");
          await tx`
            INSERT INTO csr_sponsorships (job_id,payment_key,tx_hash,signed_tx,job_data,reserved_capacity)
            VALUES (${candidate.job_id},${paymentKey(job.payload)},${built.signed.hash()},
              ${hexFrom(built.signed.toBytes())},${encodeJob(job)},${reserved.toString()})
          `;
          return built.signed;
        });
        if (prepared) {
          this.cursor = { block: cursorBlock, job: cursorJob };
          await this.chain.broadcast(prepared);
          console.log("CSR sponsorship submitted", candidate.job_id, prepared.hash());
          return;
        }
      }
      if (batch.length < 64) {
        this.cursor = undefined;
        return;
      }
    }
    this.cursor = { block: cursorBlock, job: cursorJob };
  }
}
