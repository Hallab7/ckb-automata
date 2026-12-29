import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import {
  buildDeadlineCreation,
  buildRecurringCreation,
  deploymentRegistry,
  deriveAbsoluteBlockTriggerHash,
  parseBlockNumber,
  parseHash32,
  parseOutPoint,
  parseOperatorAutomationManifest,
} from "@ckb-automata/core";
import { JobDataV1 } from "@ckb-automata/molecule";
import {
  bytesFrom,
  Cell,
  ClientPublicTestnet,
  OutPoint,
  Script,
  SignerCkbPrivateKey,
  Transaction,
  WitnessArgs,
  hexFrom,
} from "@ckb-ccc/shell";
import { JsonRpcTransformers } from "@ckb-ccc/shell/advanced";
import postgres from "postgres";

import { decodeJob, jobCell } from "../../../../deploy/csr/csr-job.mjs";
import csrDeployment from "../../../../deploy/csr/testnet.json" with { type: "json" };
import {
  CsrChain,
  assertManifestBinding,
  csrCapacity,
  decodeStoredTransaction,
  paymentKey,
} from "./chain.ts";
import { CSR_FEE_CAP, CSR_SERVICE_ID, csrSchedule, planCsrPayment } from "./payment.ts";
import { CsrWorker } from "./worker.ts";

const bytes = await readFile(
  new URL("../../../../deploy/manifests/operator-automation-testnet.json", import.meta.url),
);
const operator = {
  ...parseOperatorAutomationManifest(JSON.parse(bytes.toString("utf8"))),
  manifestSha256: createHash("sha256").update(bytes).digest("hex"),
};
const loadedDeployment = await deploymentRegistry.load(operator.genesisHash);
assert.equal(loadedDeployment.status, "ok");
const { deployment } = loadedDeployment;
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
        outPoint: parseOutPoint({ txHash: `0x${"aa".repeat(32)}`, index: "0" }),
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

  const originalData = JobDataV1.unpack(bytesFrom(original.liveJob.outputData));
  const next = JobDataV1.pack({
    ...originalData,
    sequence: "1",
    not_before: "380",
    not_after: "392",
    remaining_runs: 2,
    remaining_budget: "12200000000",
    trigger_params_hash: [...deriveAbsoluteBlockTriggerHash(parseBlockNumber(380n))],
  });
  const liveJob = Cell.from({
    outPoint: { txHash: `0x${"bb".repeat(32)}`, index: 2 },
    cellOutput: {
      ...build.transaction.outputs[0]!,
      capacity: original.liveJob.cellOutput.capacity - 16_100_000_000n,
    },
    outputData: next,
  });
  const successor = await planCsrPayment({ ...original, liveJob, tip: 392n });
  assert.ok(successor);
  assert.equal(successor.payload, job.payload);
  assert.equal(successor.remainingRuns, 7);
});

test("manifest pin binds the active single-binary service to its code outpoint", () => {
  const code = OutPoint.from({ txHash: `0x${"ab".repeat(32)}`, index: 1 });
  const fields = [
    Buffer.from([1]),
    Buffer.from(CSR_SERVICE_ID.slice(2), "hex"),
    Buffer.from(code.toBytes()),
    ...Array.from({ length: 10 }, () => Buffer.alloc(4)),
    Buffer.from([0]),
  ];
  const header = Buffer.alloc((fields.length + 1) * 4);
  let offset = header.length;
  fields.forEach((field, index) => {
    header.writeUInt32LE(offset, (index + 1) * 4);
    offset += field.length;
  });
  header.writeUInt32LE(offset);
  const manifest = Buffer.concat([header, ...fields]);
  assert.doesNotThrow(() => assertManifestBinding(hexFrom(manifest), code));
  assert.throws(() => assertManifestBinding(hexFrom(manifest), { txHash: code.txHash, index: 0 }));
  manifest[manifest.length - 1] = 1;
  assert.throws(() => assertManifestBinding(hexFrom(manifest), code));
});

test("sponsor signs only its funding input and submits a bounded transaction to RPC preflight", async () => {
  const privateKey = `0x${"56".repeat(32)}` as const;
  const signingClient = ClientPublicTestnet.open({ urls: ["http://127.0.0.1:1/"] });
  const payer = (
    await new SignerCkbPrivateKey(signingClient.value, privateKey).getRecommendedAddressObj()
  ).script;
  await signingClient.dispose();
  const job = await planCsrPayment({ ...input(payment(), 1), sponsor: payer });
  assert.ok(job);
  const capacity = 160_000_000_000n;
  const original = Transaction.from({ outputs: [{ capacity, lock: payer }], outputsData: ["0x"] });
  const rpcOriginal = JsonRpcTransformers.transactionFrom(original as never);
  const output = rpcOriginal.outputs[0];
  const outpoint = { tx_hash: original.hash(), index: "0x0" };
  const calls: string[] = [];
  let submitted: unknown;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as { method: string; id: number; params: unknown[] };
    calls.push(message.method);
    let result: unknown;
    switch (message.method) {
      case "get_cells":
        result = {
          last_cursor: "0x01",
          objects: [
            {
              output,
              output_data: "0x",
              out_point: outpoint,
              block_number: "0x12",
              tx_index: "0x0",
            },
          ],
        };
        break;
      case "get_live_cell":
        result = { status: "live", cell: { output, data: { content: "0x" } } };
        break;
      case "get_transaction":
        result = {
          transaction: rpcOriginal,
          tx_status: {
            status: "committed",
            block_number: "0x12",
            block_hash: `0x${"55".repeat(32)}`,
          },
          cycles: "0x100",
        };
        break;
      case "test_tx_pool_accept":
        submitted = message.params[0];
        result = { cycles: "0x100" };
        break;
      default:
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Unexpected RPC" },
          }),
        );
        return;
    }
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const chain = new CsrChain(`http://127.0.0.1:${address.port}/`, privateKey);
  try {
    const planned = await chain.build(job, payer, operator);
    assert.ok(planned);
    assert.equal(planned.signed.inputs.length, 1);
    assert.equal(planned.signed.inputs[0]?.previousOutput.txHash, original.hash());
    assert.equal(planned.signed.outputs[1]?.lock.hash(), payer.hash());
    assert.equal(planned.signed.outputs[1]?.capacity, capacity - csrCapacity(job));
    const signature = WitnessArgs.fromBytes(planned.signed.witnesses[0]!).lock;
    assert.match(signature ?? "", /^0x[0-9a-f]{130}$/);
    assert.notEqual(signature, `0x${"00".repeat(65)}`);
    assert.ok(submitted);
    assert.equal(calls.includes("send_transaction"), false);
  } finally {
    await chain.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

const databaseUrl = process.env["CSR_TEST_DATABASE_URL"];
test(
  "concurrent sponsorship persists one transaction before broadcast and reconciles it after restart",
  {
    skip: databaseUrl === undefined,
  },
  async () => {
    assert.ok(databaseUrl);
    const url = new URL(databaseUrl);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.username, "csr_test");
    const sql = postgres(databaseUrl, { max: 4 });
    try {
      const initial = input(payment(), 1);
      const lock = initial.creation.outputs[1]!.type!;
      const createdHash = initial.creation.hash();
      const blockHash = hexFrom(`0x${"bc".repeat(32)}`);
      await sql`
      INSERT INTO networks (id,genesis_hash,rpc_profile,confirmation_depth,deployment_manifest_hash)
      VALUES ('ckb_testnet',${deployment.genesisHash},'testnet-public',5,${deployment.manifestSha256})
    `;
      await sql`
      INSERT INTO jobs (network_id,job_id,outpoint_tx_hash,outpoint_index,sequence,owner_lock_hash,
        policy_script_hash,policy_kind,state,capacity,data,block_number,block_hash,transaction_index)
      VALUES ('ckb_testnet',${initial.jobId},${createdHash},1,0,${owner.hash()},${lock.hash()},
        'deadline','live',${initial.liveJob.cellOutput.capacity.toString()},${Buffer.from(initial.liveJob.outputData.slice(2), "hex")},190,${blockHash},0)
    `;
      await sql`
      INSERT INTO job_versions (network_id,job_id,sequence,outpoint_tx_hash,outpoint_index,status,capacity,data,observed_block_number,observed_block_hash)
      SELECT network_id,job_id,sequence,outpoint_tx_hash,outpoint_index,'live',capacity,data,block_number,block_hash FROM jobs
    `;
      for (const script of [owner, recipient]) {
        await sql`
        INSERT INTO lock_resolutions (network_id,lock_hash,code_hash,hash_type,args)
        VALUES ('ckb_testnet',${script.hash()},${script.codeHash},${script.hashType},${script.args})
      `;
      }
      let confirmations = false;
      let schedules = new Map<
        string,
        { job: NonNullable<Awaited<ReturnType<typeof planCsrPayment>>>; cell: Cell }[]
      >();
      let sent = 0;
      let refunds = 0;
      let tip = 220n;
      const chain = {
        reader: {
          getTipHeader: async () => ({ number: tip, hash: blockHash }),
          getIndexerTip: async () => ({ blockNumber: tip, blockHash }),
          getTransactionStatus: async (hash: string) =>
            hash === createdHash
              ? { status: "committed", blockHash, blockNumber: 190n, transaction: initial.creation }
              : confirmations
                ? { status: "committed", blockHash, blockNumber: 220n }
                : { status: "pending" },
          getCellLive: async () => initial.liveJob,
        },
        jobs: async () => schedules,
        build: async (job: NonNullable<Awaited<ReturnType<typeof planCsrPayment>>>) => {
          const output = jobCell({ deployment: csrDeployment, serviceId: CSR_SERVICE_ID, job });
          const signed = Transaction.from({
            outputs: [output.cellOutput],
            outputsData: [output.outputData],
          });
          schedules = new Map([
            [
              paymentKey(job.payload),
              [
                {
                  job,
                  cell: Cell.from({
                    ...output,
                    outPoint: { txHash: signed.hash(), index: 0 },
                  }),
                },
              ],
            ],
          ]);
          return { signed, parked: signed.outputs[0]!.capacity, fee: 10_000n };
        },
        broadcast: async (transaction: Transaction) => {
          const [pending] =
            await sql`SELECT state FROM csr_sponsorships WHERE tx_hash=${transaction.hash()}`;
          assert.equal(pending?.["state"], "pending");
          sent += 1;
        },
        refund: async () => {
          refunds += 1;
        },
      };
      const worker = () =>
        new CsrWorker(sql, chain as never, deployment, operator, sponsor, {
          startBlock: 189n,
          dailyCapacity: 300_000_000_000n,
          outstandingCapacity: 300_000_000_000n,
          allowlist: [initial.jobId],
        });
      await Promise.all([worker().tick(true), worker().tick(true)]);
      assert.equal(sent, 1);
      confirmations = true;
      tip += 10n;
      await worker().tick(false);
      assert.equal((await sql`SELECT state FROM csr_sponsorships`)[0]?.["state"], "funded");
      tip += 1_000n;
      await worker().tick(false);
      assert.equal(refunds, 1);
      schedules.clear();
      await worker().tick(false);
      assert.equal((await sql`SELECT state FROM csr_sponsorships`)[0]?.["state"], "settled");
    } finally {
      await sql.end({ timeout: 5 });
    }
  },
);
