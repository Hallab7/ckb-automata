import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildDeadlineCreation,
  buildRecurringCreation,
  deploymentRegistry,
  parseHash32,
  parseOperatorAutomationManifest,
} from "@ckb-automata/core";
import { Cell, Script, Transaction, hexFrom } from "@ckb-ccc/shell";

import { decodeJob, jobCell } from "../../../../deploy/csr/csr-job.mjs";
import csrDeployment from "../../../../deploy/csr/testnet.json" with { type: "json" };
import { decodeStoredTransaction, paymentKey } from "./chain.ts";
import { CSR_FEE_CAP, CSR_SERVICE_ID, csrSchedule, planCsrPayment } from "./payment.ts";

const bytes = await readFile(
  new URL("../../../../deploy/manifests/operator-automation-testnet.json", import.meta.url),
);
const operator = {
  ...parseOperatorAutomationManifest(JSON.parse(bytes.toString("utf8"))),
  manifestSha256: createHash("sha256").update(bytes).digest("hex"),
};
const result = await deploymentRegistry.load(operator.genesisHash);
assert.equal(result.status, "ok");
const { deployment } = result;
const wallet = (byte: string) =>
  Script.from({
    codeHash: deployment.manifest.secp256k1Blake160.codeHash,
    hashType: "type",
    args: `0x${byte.repeat(20)}`,
  });
const [owner, recipient, sponsor] = [wallet("11"), wallet("22"), wallet("33")] as const;
const hashes = {
  ownerLockHash: parseHash32(owner.hash()),
  recipientLockHash: parseHash32(recipient.hash()),
};
const terms = {
  deployment,
  creatorNonce: "7",
  reward: "6100000000",
  creationFee: {
    transactionBytes: { minimum: "1", maximum: "1" },
    feeRatePerKilobyte: { minimum: "0", maximum: "0" },
  },
  operator: {
    deployment: operator,
    preferredExecutorLockHash: operator.defaultPreferredOperatorLockHash,
  },
};
const payment = (target = "10000000000") =>
  buildDeadlineCreation({
    ...terms,
    target,
    pledges: [
      {
        outPoint: { txHash: parseHash32(`0x${"aa".repeat(32)}`), index: 0n } as never,
        refundLockHash: hashes.ownerLockHash,
        amount: "10000000000",
      },
    ],
    deadlineBlock: "200",
    successLockHash: hashes.recipientLockHash,
    cancelLockHash: hashes.ownerLockHash,
  });

function input(
  build: ReturnType<typeof payment> | ReturnType<typeof buildRecurringCreation>,
  outputIndex: number,
) {
  const creation = Transaction.from(build.transaction as never);
  const outPoint = { txHash: creation.hash(), index: outputIndex };
  const liveJob = Cell.from({
    outPoint,
    cellOutput: build.transaction.outputs[outputIndex]!,
    outputData: creation.outputsData[outputIndex]!,
  });
  return {
    deployment,
    operator,
    creation,
    outputIndex,
    jobId: hexFrom(build.jobId),
    liveJob,
    sponsor,
    tip: 200n,
    resolveLock: async (hash: string) =>
      [owner, recipient].find((script) => script.hash() === hash),
    isLive: async () => true,
  };
}

test("scheduled sponsor job commits takeover, recipient and refund and funds the explicit cap", async () => {
  const original = input(payment(), 1);
  const job = await planCsrPayment(original);
  assert.ok(job);
  assert.equal(job.trigger.kind, "AtBlock");
  assert.equal(job.remainingRuns, 1);
  assert.equal(job.refundLockHash, sponsor.hash());
  assert.equal(job.maxFeeShannons, CSR_FEE_CAP);
  assert.equal(paymentKey(job.payload), `0x434b413101${original.creation.hash().slice(2)}01000000`);
  const cell = jobCell({ deployment: csrDeployment, serviceId: CSR_SERVICE_ID, job });
  assert.deepEqual(decodeJob(cell.outputData), job);
  const tx = Transaction.from({ outputs: [cell.cellOutput], outputsData: [cell.outputData] });
  assert.equal(decodeStoredTransaction(hexFrom(tx.toBytes()), tx.hash()).hash(), tx.hash());
  assert.throws(() => decodeStoredTransaction(hexFrom(tx.toBytes()), `0x${"00".repeat(32)}`));
});

test("unsupported scheduled refund, missing campaign and refund lock collision are excluded", async () => {
  assert.equal(await planCsrPayment(input(payment("20000000000"), 1)), undefined);
  const original = input(payment(), 1);
  assert.equal(await planCsrPayment({ ...original, isLive: async () => false }), undefined);
  assert.equal(await planCsrPayment({ ...original, sponsor: recipient }), undefined);
  assert.equal(await planCsrPayment({ ...original, resolveLock: async () => owner }), undefined);
});

test("recurring payment uses a bounded relative schedule and waits before sponsoring", async () => {
  const build = buildRecurringCreation({
    ...terms,
    ...hashes,
    amount: "10000000000",
    intervalBlocks: "180",
    firstNotBefore: "200",
    totalRuns: "3",
  });
  const original = input(build, 0);
  assert.equal(await planCsrPayment({ ...original, tip: 1n }), undefined);
  const job = await planCsrPayment({ ...original, tip: 212n });
  assert.ok(job);
  assert.deepEqual(job.trigger, { kind: "Every", blocks: 45n });
  assert.equal(job.remainingRuns, 11);
  assert.equal(paymentKey(job.payload), `0x434b413102${original.creation.hash().slice(2)}00000000`);
  assert.equal(csrSchedule(212n, 212n, 180n, 4n), undefined);
});
