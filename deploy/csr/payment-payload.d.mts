type Hex = `0x${string}`;
type Point = { readonly txHash: Hex; readonly index: number };
export function ckautomataPaymentPayload(input: {
  jobOutPoint: Point;
  campaignOutPoint?: Point;
  cellDeps: readonly { readonly outPoint: Point; readonly depType: "code" | "depGroup" }[];
  recipientLock: Hex;
  ownerLock: Hex;
}): Hex;
