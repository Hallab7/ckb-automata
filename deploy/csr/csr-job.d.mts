import type { CellDepLike, CellOutputLike, Hex } from "@ckb-ccc/shell";

export interface CsrJob {
  readonly trigger:
    | { readonly kind: "AtBlock"; readonly block: bigint }
    | { readonly kind: "Every"; readonly blocks: bigint };
  readonly tipShannons: bigint;
  readonly maxFeeShannons: bigint;
  readonly maxCycles: bigint;
  readonly payload: Hex;
  readonly expiryBlock: bigint;
  readonly refundLockHash: Hex;
  readonly remainingRuns: number;
}

export type Deployment = typeof import("./testnet.json");
export function jobCell(input: { deployment: Deployment; serviceId: Hex; job: CsrJob }): {
  cellOutput: CellOutputLike;
  outputData: Hex;
};
export function jobCellDeps(deployment: Deployment): CellDepLike[];
export function decodeJob(data: Hex): CsrJob;
export function encodeJob(job: CsrJob): Hex;
