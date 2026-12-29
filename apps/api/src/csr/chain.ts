import {
  parseHash32,
  type OperatorAutomationDeployment,
  type RegisteredDeployment,
} from "@ckb-automata/core";
import {
  CellOutput,
  ClientPublicTestnet,
  Script,
  SignerCkbPrivateKey,
  OutPoint,
  Transaction,
  WitnessArgs,
  hashCkb,
  bytesFrom,
  hexFrom,
  type Cell,
  type Hex,
  type OutPointLike,
  type TransactionLike,
} from "@ckb-ccc/shell";

import { decodeJob, jobCell, jobCellDeps, type CsrJob } from "../../../../deploy/csr/csr-job.mjs";
import deploymentJson from "../../../../deploy/csr/testnet.json" with { type: "json" };
import { createCkbClient, type CkbClient } from "../ckb-client.ts";
import { CSR_FEE_CAP, CSR_SERVICE_ID } from "./payment.ts";

const CAPACITY_PER_BYTE = 100_000_000n;
const MAX_PAGES = 16;
const PAGE_SIZE = 64;
const CREATE_FEE = 10_000n;
const REFUND_FEE = 10_000n;

export function paymentKey(payload: Hex): string {
  if (!/^0x434b41310[12][0-9a-f]{72}/.test(payload)) throw new Error("invalid CSR payment payload");
  return payload.slice(0, 84);
}

export function csrCapacity(job: CsrJob): bigint {
  const { cellOutput } = jobCell({ deployment: deploymentJson, serviceId: CSR_SERVICE_ID, job });
  return CellOutput.from(cellOutput).capacity + CREATE_FEE;
}

export class CsrChain {
  readonly reader: CkbClient;
  readonly #signingClient: ReturnType<typeof ClientPublicTestnet.open>;
  readonly #signer: SignerCkbPrivateKey;
  readonly #jobType = Script.from({
    codeHash: deploymentJson.scripts.job_type.code_hash,
    hashType: "data2",
    args: CSR_SERVICE_ID,
  });
  readonly #jobLock = Script.from({
    codeHash: deploymentJson.scripts.job_lock.code_hash,
    hashType: "data2",
    args: deploymentJson.registry_type_hash,
  });

  constructor(rpc: string, key: Hex) {
    this.reader = createCkbClient({
      rpcEndpoints: [rpc],
      indexerEndpoints: [rpc],
      timeoutMs: 8_000,
    });
    this.#signingClient = ClientPublicTestnet.open({ urls: [rpc], timeout: 8_000 });
    this.#signer = new SignerCkbPrivateKey(this.#signingClient.value, key);
  }

  async close() {
    await Promise.all([this.reader.close(), this.#signingClient.dispose()]);
  }

  async verify(
    deployment: RegisteredDeployment,
    serviceCode: OutPointLike,
    manifestPin: { point: OutPointLike; dataHash: Hex },
  ) {
    if (
      deployment.network !== "ckb_testnet" ||
      (await this.reader.getGenesisHash()) !== deployment.genesisHash
    ) {
      throw new Error("CSR requires CKB testnet");
    }
    for (const script of [deploymentJson.scripts.job_type, deploymentJson.scripts.job_lock]) {
      const cell = await this.reader.getCellLive({ txHash: script.tx_hash, index: script.index });
      if (!cell || hashCkb(cell.outputData) !== script.code_hash) {
        throw new Error("CSR deployment script is missing or mismatched");
      }
    }
    for (const name of ["demo-campaign-type", "campaign-lock"] as const) {
      const contract = deployment.contracts[name];
      const cell = await this.reader.getCellLive(contract.cellDep.outPoint);
      if (!cell || hashCkb(cell.outputData) !== contract.script.codeHash) {
        throw new Error("CKAutomata campaign dependency is missing or mismatched");
      }
    }
    const service = await this.reader.getCellLive(serviceCode);
    if (!service || hashCkb(service.outputData) !== CSR_SERVICE_ID) {
      throw new Error("CSR payment service code is missing or mismatched");
    }
    const manifest = await this.reader.getCellLive(manifestPin.point);
    if (
      !manifest ||
      hashCkb(manifest.outputData) !== manifestPin.dataHash ||
      manifest.cellOutput.type?.codeHash !== deploymentJson.scripts.service_manifest.code_hash ||
      manifest.cellOutput.type.hashType !== "data2" ||
      !manifest.cellOutput.lock.eq(service.cellOutput.lock)
    ) {
      throw new Error("CSR service manifest is missing or mismatched");
    }
    assertManifestBinding(manifest.outputData, serviceCode);
    return (await this.#signer.getRecommendedAddressObj()).script;
  }

  async #cells(script: Script, scriptType: "lock" | "type") {
    const result: Cell[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const next = await this.reader.findCellsPaged(
        {
          script,
          scriptType,
          scriptSearchMode: "exact",
          withData: true,
        },
        "asc",
        PAGE_SIZE,
        cursor,
      );
      result.push(...next.cells);
      if (next.cells.length < PAGE_SIZE) return result;
      if (next.lastCursor === cursor) break;
      cursor = next.lastCursor;
    }
    throw new Error("CSR indexer scan exceeds configured page limit");
  }

  async jobs() {
    const result = new Map<string, { cell: Cell; job: CsrJob }[]>();
    for (const cell of await this.#cells(this.#jobType, "type")) {
      if (!cell.cellOutput.lock.eq(this.#jobLock)) continue;
      let job: CsrJob;
      let key: string;
      try {
        job = decodeJob(cell.outputData);
        key = paymentKey(job.payload);
      } catch {
        continue;
      }
      const matches = result.get(key) ?? [];
      matches.push({ cell, job });
      result.set(key, matches);
    }
    return result;
  }

  async build(job: CsrJob, sponsor: Script, operator: OperatorAutomationDeployment) {
    if (job.refundLockHash !== sponsor.hash()) throw new Error("CSR refund lock mismatch");
    const { cellOutput, outputData } = jobCell({
      deployment: deploymentJson,
      serviceId: CSR_SERVICE_ID,
      job,
    });
    const funded = CellOutput.from(cellOutput);
    const minChange = BigInt(sponsor.occupiedSize + 8) * CAPACITY_PER_BYTE;
    const candidates = await this.#cells(sponsor, "lock");
    const candidate = candidates.find(
      (cell) =>
        cell.cellOutput.lock.eq(sponsor) &&
        cell.cellOutput.type === undefined &&
        cell.outputData === "0x" &&
        cell.cellOutput.capacity >= funded.capacity + CREATE_FEE + minChange,
    );
    if (!candidate) return undefined;
    const input = await this.reader.getCellLive(candidate.outPoint);
    if (
      !input ||
      !input.cellOutput.lock.eq(sponsor) ||
      input.cellOutput.type !== undefined ||
      input.outputData !== "0x" ||
      input.cellOutput.capacity !== candidate.cellOutput.capacity
    ) {
      return undefined;
    }
    const unsigned = Transaction.from({
      cellDeps: [...jobCellDeps(deploymentJson), operator.secp256k1Blake160.cellDep],
      inputs: [{ previousOutput: input.outPoint, since: 0n }],
      outputs: [
        cellOutput,
        { capacity: input.cellOutput.capacity - funded.capacity - CREATE_FEE, lock: sponsor },
      ],
      outputsData: [outputData, "0x"],
      witnesses: [hexFrom(WitnessArgs.from({ lock: `0x${"00".repeat(65)}` }).toBytes())],
    });
    const expected = unsigned.hash();
    const signed = await this.#signer.signOnlyTransaction(transactionLike(unsigned));
    if (signed.hash() !== expected || bytesLength(signed.getWitnessArgs(0)?.lock) !== 65) {
      throw new Error("CSR sponsor signing did not preserve the prepared transaction");
    }
    await this.reader.dryRun(transactionLike(signed), "passthrough");
    return { signed, parked: funded.capacity, fee: CREATE_FEE };
  }

  async refund(cell: Cell, job: CsrJob, sponsor: Script, tip: bigint) {
    if (
      tip < job.expiryBlock ||
      job.refundLockHash !== sponsor.hash() ||
      !cell.cellOutput.lock.eq(this.#jobLock) ||
      !cell.cellOutput.type?.eq(this.#jobType)
    )
      return;
    const live = await this.reader.getCellLive(cell.outPoint);
    if (
      !live ||
      live.outputData !== cell.outputData ||
      live.cellOutput.capacity !== cell.cellOutput.capacity
    )
      return;
    const fee = job.maxFeeShannons < REFUND_FEE ? job.maxFeeShannons : REFUND_FEE;
    const capacity = live.cellOutput.capacity - fee;
    if (
      fee <= 0n ||
      fee > CSR_FEE_CAP ||
      capacity < BigInt(sponsor.occupiedSize + 8) * CAPACITY_PER_BYTE
    ) {
      throw new Error("CSR refund capacity or fee is outside policy");
    }
    const tx = Transaction.from({
      cellDeps: jobCellDeps(deploymentJson),
      inputs: [{ previousOutput: live.outPoint, since: job.expiryBlock }],
      outputs: [{ capacity, lock: sponsor }],
      outputsData: ["0x"],
    });
    await this.reader.dryRun(transactionLike(tx), "passthrough");
    await this.broadcast(tx);
  }

  async broadcast(tx: Transaction) {
    if ((await this.reader.send(transactionLike(tx), "passthrough")) !== tx.hash()) {
      throw new Error("CSR node returned a different transaction hash");
    }
  }
}

export function assertManifestBinding(data: Hex, serviceCode: OutPointLike) {
  const bytes = bytesFrom(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fields = 14;
  const header = 4 * (fields + 1);
  if (
    bytes.length < header ||
    view.getUint32(0, true) !== bytes.length ||
    view.getUint32(4, true) !== header
  )
    throw new Error("Malformed CSR service manifest");
  const offsets = Array.from({ length: fields }, (_, index) => view.getUint32(4 + index * 4, true));
  offsets.push(bytes.length);
  if (offsets.some((value, index) => index > 0 && value < offsets[index - 1]!)) {
    throw new Error("Malformed CSR service manifest offsets");
  }
  const field = (index: number) => {
    const start = offsets[index]!;
    const end = offsets[index + 1]!;
    if (start > end || end > bytes.length) throw new Error("Malformed CSR service manifest");
    return bytes.slice(start, end);
  };
  if (
    hexFrom(field(0)) !== "0x01" ||
    hexFrom(field(1)) !== CSR_SERVICE_ID ||
    hexFrom(field(2)) !== hexFrom(OutPoint.from(serviceCode).toBytes()) ||
    hexFrom(field(3)) !== "0x00000000" ||
    hexFrom(field(4)) !== "0x00000000" ||
    hexFrom(field(5)) !== "0x00000000" ||
    hexFrom(field(13)) !== "0x00"
  ) {
    throw new Error("CSR manifest does not describe the approved single-binary service");
  }
}

function transactionLike(tx: Transaction): TransactionLike {
  return {
    version: tx.version,
    cellDeps: tx.cellDeps,
    headerDeps: tx.headerDeps,
    inputs: tx.inputs.map(({ previousOutput, since }) => ({ previousOutput, since })),
    outputs: tx.outputs.map(({ capacity, lock, type }) => ({ capacity, lock, type: type ?? null })),
    outputsData: tx.outputsData,
    witnesses: tx.witnesses,
  };
}

function bytesLength(value: Hex | undefined) {
  return value === undefined ? 0 : (value.length - 2) / 2;
}

export function decodeStoredTransaction(wire: Hex, expected: string) {
  const tx = Transaction.fromBytes(wire);
  if (tx.hash() !== parseHash32(expected)) throw new Error("Stored CSR transaction hash mismatch");
  return tx;
}
