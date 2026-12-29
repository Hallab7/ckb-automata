import {
  CONTRACT_CAPACITY,
  deriveOperatorPayloadHash,
  hash32FromBytes,
  inspectJobData,
  isValidRecurringSchedule,
  operatorTakeoverBlock,
  parseBlockNumber,
  parseRunCount,
  parseShannons,
  unpackOperatorPayload,
  type Hash32,
  type OperatorAutomationDeployment,
  type RegisteredDeployment,
} from "@ckb-automata/core";
import { CampaignDataV1, RecurringPayloadV1 } from "@ckb-automata/molecule";
import {
  Script,
  WitnessArgs,
  bytesFrom,
  hexFrom,
  type Cell,
  type Hex,
  type Transaction,
} from "@ckb-ccc/shell";

import type { CsrJob } from "../../../../deploy/csr/csr-job.mjs";
import { ckautomataPaymentPayload } from "../../../../deploy/csr/payment-payload.mjs";

export const CSR_SERVICE_ID =
  "0x5b4f33ae35ece37ad809c1d7214f34348a80358e48751a0a1632f50aec438ae8" as const;
export const CSR_FEE_CAP = 100_000n;
export const CSR_MAX_CHECKS = 12n;
const EXPIRY_MARGIN = 120n;
const TIP = 100_000_000n;

export function csrSchedule(tip: bigint, takeover: bigint, interval?: bigint, runs = 1n) {
  if (tip < 0n || takeover <= 0n || runs < 1n || (interval !== undefined && interval < 2n)) {
    throw new RangeError("invalid CSR schedule");
  }
  const start = takeover > tip ? takeover : tip;
  if (interval === undefined) {
    return {
      trigger: { kind: "AtBlock", block: takeover },
      expiryBlock: parseBlockNumber(start + EXPIRY_MARGIN),
      remainingRuns: 1,
    } as const;
  }
  const blocks = interval >= 4n ? interval / 4n : 1n;
  // Create close to the first takeover to reduce paid checks before eligibility.
  if (tip + blocks < takeover) return undefined;
  const last = takeover + interval * (runs - 1n);
  const window = last > tip ? last - tip : 0n;
  const checks = (window + blocks - 1n) / blocks + 3n;
  if (checks > CSR_MAX_CHECKS) return undefined;
  return {
    trigger: { kind: "Every", blocks },
    expiryBlock: parseBlockNumber((last > start ? last : start) + blocks + EXPIRY_MARGIN),
    remainingRuns: Number(checks),
  } as const;
}

function operatorPayload(
  tx: Transaction,
  field: "inputType" | "outputType",
  policyHash: Hash32,
  payloadHash: Hash32,
) {
  for (const witness of tx.witnesses) {
    let bytes: Uint8Array;
    try {
      const value = WitnessArgs.fromBytes(witness)[field];
      if (!value) continue;
      bytes = bytesFrom(value);
    } catch {
      continue;
    }
    if (hash32FromBytes(deriveOperatorPayloadHash(bytesFrom(policyHash), bytes)) === payloadHash) {
      return unpackOperatorPayload(bytes);
    }
  }
  return undefined;
}

export async function planCsrPayment(input: {
  deployment: RegisteredDeployment;
  operator: OperatorAutomationDeployment;
  creation: Transaction;
  outputIndex: number;
  jobId: Hex;
  sponsor: Script;
  excludedRecipientLocks?: readonly Hash32[];
  tip: bigint;
  liveJob: Cell;
  resolveLock(hash: Hash32): Promise<Script | undefined>;
  isLive(point: { txHash: Hex; index: number }): Promise<boolean>;
}): Promise<CsrJob | undefined> {
  const { deployment, operator, creation, outputIndex, sponsor } = input;
  if (deployment.network !== "ckb_testnet" || deployment.genesisHash !== operator.genesisHash) {
    throw new Error("CSR sponsorship requires the verified testnet deployment");
  }
  const output = creation.outputs[outputIndex];
  const data = creation.outputsData[outputIndex];
  if (
    !output?.type ||
    !data ||
    !output.lock.eq(Script.from({ ...operator.contracts.jobLock.script, args: "0x" }))
  )
    return undefined;
  const result = inspectJobData(data, {
    manifest: deployment.manifest,
    expectedGenesisHash: deployment.genesisHash,
    policyScript: output.type,
    operatorDeployment: operator,
  });
  if (result.status !== "ok") return undefined;
  const { job, policy } = result;
  if (
    job.jobId !== input.jobId ||
    job.sequence !== 0n ||
    job.notAfter === 0n ||
    job.remainingRuns === 0n
  ) {
    return undefined;
  }
  const deadline = policy.kind === "deadline" && policy.contract === "deadline-policy-v2";
  const recurring = policy.kind === "recurring" && policy.contract === "recurring-policy-v2";
  if (!deadline && !recurring) return undefined;
  if (
    !input.liveJob.cellOutput.lock.eq(output.lock) ||
    !input.liveJob.cellOutput.type?.eq(output.type)
  )
    return undefined;
  const active = inspectJobData(input.liveJob.outputData);
  if (
    active.status !== "ok" ||
    active.job.jobId !== job.jobId ||
    active.job.payloadHash !== job.payloadHash ||
    active.job.policyScriptHash !== job.policyScriptHash ||
    active.job.cancelLockHash !== job.cancelLockHash ||
    active.job.reward !== job.reward ||
    active.job.remainingRuns === 0n ||
    active.job.sequence + active.job.remainingRuns !== job.remainingRuns
  )
    return undefined;
  const envelope = operatorPayload(
    creation,
    deadline ? "inputType" : "outputType",
    job.policyScriptHash,
    job.payloadHash,
  );
  if (
    !envelope ||
    operatorTakeoverBlock(job.notBefore, envelope.selection.takeoverDelayBlocks) !== job.notAfter
  ) {
    return undefined;
  }
  const txHash = creation.hash();
  const jobOutPoint = { txHash, index: outputIndex };
  let campaignOutPoint;
  let recipientHash: Hash32;
  let interval: bigint | undefined;
  let contracts = [operator.contracts.jobLock, operator.contracts.recurringPolicy];
  const application = envelope.applicationPayload;
  if (deadline) {
    if (
      application.length !== 33 ||
      application[0] !== 1 ||
      hexFrom(application.slice(1)) !== policy.campaignTypeHash
    ) {
      return undefined;
    }
    const expectedType = deployment.contracts["demo-campaign-type"];
    const matches = creation.outputs.flatMap((cell, index) =>
      cell.type?.hash() === policy.campaignTypeHash &&
      cell.type.codeHash === expectedType.script.codeHash &&
      cell.type.hashType === expectedType.script.hashType
        ? [index]
        : [],
    );
    if (matches.length !== 1) return undefined;
    const campaignIndex = matches[0]!;
    const campaign = CampaignDataV1.unpack(bytesFrom(creation.outputsData[campaignIndex]!));
    const pledged = BigInt(campaign.pledged.toString());
    if (
      campaign.version !== 1 ||
      campaign.state !== 0 ||
      pledged < BigInt(campaign.target.toString()) ||
      BigInt(campaign.deadline_since.toString()) !== job.notBefore ||
      creation.outputs[campaignIndex]!.capacity !== CONTRACT_CAPACITY.campaignCellV1 + pledged ||
      job.remainingRuns !== 1n ||
      job.remainingBudget !== job.reward ||
      output.capacity !== CONTRACT_CAPACITY.jobCellV1 + job.reward ||
      !creation.outputs[campaignIndex]!.lock.eq(
        Script.from({
          ...deployment.contracts["campaign-lock"].script,
          args: "0x",
        }),
      )
    )
      return undefined;
    recipientHash = hash32FromBytes(Uint8Array.from(campaign.success_lock_hash));
    campaignOutPoint = { txHash, index: campaignIndex };
    contracts = [operator.contracts.jobLock, operator.contracts.deadlinePolicy];
  } else {
    const value = RecurringPayloadV1.unpack(application);
    const amount = parseShannons(value.amount.toString());
    interval = parseBlockNumber(value.interval_blocks.toString());
    const totalRuns = parseRunCount(BigInt(value.total_runs));
    if (
      value.version !== 1 ||
      value.final_refund_kind !== 0 ||
      !isValidRecurringSchedule({
        amount,
        intervalBlocks: parseBlockNumber(interval),
        firstNotBefore: parseBlockNumber(value.first_not_before.toString()),
        totalRuns,
        finalRefundKind: 0,
      }) ||
      totalRuns !== job.remainingRuns ||
      BigInt(value.first_not_before.toString()) !== job.notBefore ||
      BigInt(value.reward.toString()) !== job.reward ||
      hash32FromBytes(Uint8Array.from(value.owner_lock_hash)) !== job.cancelLockHash ||
      job.remainingBudget !== job.reward * totalRuns ||
      output.capacity !== CONTRACT_CAPACITY.jobCellV1 + (amount + job.reward) * totalRuns
    )
      return undefined;
    recipientHash = hash32FromBytes(Uint8Array.from(value.recipient_lock_hash));
  }
  const refundLockHash = sponsor.hash();
  if (
    recipientHash === refundLockHash ||
    input.excludedRecipientLocks?.includes(recipientHash) ||
    job.cancelLockHash === refundLockHash ||
    envelope.selection.preferredExecutorLockHash === refundLockHash
  )
    return undefined;
  if (deadline) {
    if (
      input.liveJob.outPoint.txHash !== txHash ||
      input.liveJob.outPoint.index !== BigInt(outputIndex)
    ) {
      return undefined;
    }
  } else if (
    interval === undefined ||
    active.job.notBefore !== job.notBefore + interval * active.job.sequence ||
    operatorTakeoverBlock(active.job.notBefore, envelope.selection.takeoverDelayBlocks) !==
      active.job.notAfter ||
    active.job.remainingBudget !== job.reward * active.job.remainingRuns ||
    input.liveJob.cellOutput.capacity !==
      CONTRACT_CAPACITY.jobCellV1 +
        ((output.capacity - CONTRACT_CAPACITY.jobCellV1) / job.remainingRuns) *
          active.job.remainingRuns
  )
    return undefined;
  const timing = csrSchedule(input.tip, active.job.notAfter, interval, active.job.remainingRuns);
  if (!timing) return undefined;
  const [recipient, owner] = await Promise.all([
    input.resolveLock(recipientHash),
    input.resolveLock(job.cancelLockHash),
  ]);
  if (
    recipient?.hash() !== recipientHash ||
    owner?.hash() !== job.cancelLockHash ||
    (campaignOutPoint && !(await input.isLive(campaignOutPoint)))
  )
    return undefined;
  const dependencies = [
    ...contracts,
    ...(deadline
      ? [deployment.contracts["demo-campaign-type"], deployment.contracts["campaign-lock"]]
      : []),
  ].map(({ cellDep }) => ({
    outPoint: { txHash: hexFrom(cellDep.outPoint.txHash), index: Number(cellDep.outPoint.index) },
    depType: cellDep.depType,
  }));
  return {
    ...timing,
    tipShannons: TIP,
    maxFeeShannons: CSR_FEE_CAP,
    maxCycles: 60_000_000n,
    refundLockHash,
    payload: ckautomataPaymentPayload({
      jobOutPoint,
      ...(campaignOutPoint ? { campaignOutPoint } : {}),
      cellDeps: dependencies,
      recipientLock: hexFrom(recipient.toBytes()),
      ownerLock: hexFrom(owner.toBytes()),
    }),
  };
}
