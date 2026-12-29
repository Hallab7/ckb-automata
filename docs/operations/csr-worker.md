# Operate the CKAutomata CSR sponsor

The sponsor is a separate, testnet-only process. It funds one CSR job per admitted payment schedule through a dedicated sponsor wallet. CKAutomata’s API, dashboard, and executors continue to use their existing deployment. Install and supervise the CSR runner and a full CKB testnet node with the Indexer enabled on a continuously available host. Approve the pinned CKAutomata service on the runner.

## Configure and start

Apply the repository database migrations and register the standard CKAutomata testnet network. Build the API package and launch the sponsor on the host that exposes the indexed testnet node over loopback.

| Environment variable                                               | Value                                                                                                                                               |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                     | CKAutomata testnet PostgreSQL connection URL.                                                                                                       |
| `CKB_NETWORK`, `CKB_GENESIS_HASH`                                  | `ckb_testnet` and the genesis hash in the CKAutomata operator-automation manifest.                                                                  |
| `CSR_RPC_URL`                                                      | Local indexed testnet node, for example `http://127.0.0.1:8114`.                                                                                    |
| `CSR_SPONSOR_PRIVATE_KEY`                                          | Dedicated, funded testnet-only secp256k1 key from the host secret manager. Fund it with a plain cell large enough for the job, its fee, and change. |
| `CSR_RUNNER_LOCK_HASH`                                             | Full lock hash of the approved runner's signing wallet. The sponsor must use a different wallet from the runner and the CKAutomata executors.       |
| `CSR_RUNNER_PAYOUT_LOCK_HASH`                                      | Set when the runner uses a separate payout lock. Payments to either runner lock are excluded to prevent output collisions.                          |
| `CSR_SERVICE_CODE_OUTPOINT`                                        | Code-cell outpoint of the pinned `ckautomata-payment` service, as `0x…:index`.                                                                      |
| `CSR_SERVICE_MANIFEST_OUTPOINT`, `CSR_SERVICE_MANIFEST_DATA_HASH`  | Live service manifest outpoint and the CKB data hash of the reviewed manifest bytes.                                                                |
| `CSR_SPONSOR_START_BLOCK`                                          | Earliest creation block for eligible payments. Choose a fresh cutoff for the pilot.                                                                 |
| `CSR_DAILY_CAPACITY_SHANNONS`, `CSR_OUTSTANDING_CAPACITY_SHANNONS` | Positive integer treasury caps in shannons. Both use the full creation capacity plus fee.                                                           |
| `CSR_PAYMENT_ALLOWLIST`                                            | Comma-separated CKAutomata job IDs for the pilot. Empty means every otherwise eligible payment from the start block.                                |
| `CSR_SPONSOR_ENABLED`                                              | Set to `true` to create and submit new sponsorships. The default leaves provisioning paused and keeps reconciliation and reclaim active.            |

```sh
pnpm database:migrate
pnpm --filter @ckb-automata/api build
pnpm --filter @ckb-automata/api csr:worker --check
pnpm --filter @ckb-automata/api csr:worker
```

Use `--check` to verify deployment and service manifest pins, sponsor separation, SQL schema, and indexer freshness before starting. Verify runner approval, registration, attestation, uptime and balances separately from its dashboard. Preserve the repository’s `deploy/csr` and `deploy/manifests` paths with the compiled worker.

## Payment timing and limits

- The worker polls every 15 seconds and uses the existing indexed wallet flows as its source of eligible payments. It checks the creation transaction, current live cell, payload commitment, and confirmation depth before preparing funding.
- Scheduled payouts use the committed takeover block and one check. Recurring payouts use a period of about one quarter of the schedule interval and begin sponsorship near takeover. The pilot caps a CSR job at 12 checks. Long schedules can become eligible when enough runs have already completed through the primary executors.
- Each settled CSR check can earn the 1 CKB testnet tip. This is separate from the CKAutomata executor reward. The fee cap is 100,000 shannons and the service cycle budget is 60 million. The rare case of more live CSR cells than the bounded scan covers pauses provisioning until an operator reviews load.
- Scheduled refund outcomes, legacy payments without operator takeover, unsupported budgets, and DAO Harvest stay on the primary executors. Mainnet activation requires a separate review and upstream service release.

## Monitor and recover

Use `pnpm --filter @ckb-automata/api csr:worker --status` and the sponsor’s submission logs to track the reserved amount, creation transaction, and status. Use the CSR runner dashboard and CKAutomata activity to distinguish empty checks and runner failures from successful payments. A single database reservation prevents a replacement sponsorship while the worker is resolving an uncertain broadcast. The worker retries the same signed transaction when the node has no transaction record and the sponsor has enabled submissions. If the transaction remains uncertain through expiry, reconcile the stored hash and its funding input before intervening.

Drain and reconcile every pending and funded sponsorship before rolling back migration 23. Preserve a copy of the sponsorship records for unsettled chain transactions.

The worker attempts to reclaim its matching live CSR jobs once they expire, with a refund output paying the committed sponsor lock. Turning provisioning off leaves outstanding jobs eligible to run. Keep the sponsor running to reconcile and reclaim them. Retain the known sponsorship records when restarting or changing the rollout cutoff. Check the original payment and the live successor Job Cell on-chain whenever a race or reorg is suspected.

## Pilot checklist

1. Verify a scheduled payout through CSR on testnet with a fresh allowlisted payment and a controlled preferred-executor pause. Check the takeover, recipient, reward, CSR tip and the dashboard execution record.
2. Verify a recurring payment with at least two runs. Check its non-final successor, the terminal spend, a no-op check, and the sponsor refund. Confirm an already sponsored payment is skipped.
3. Enable sponsorship only after the pilots. Use a finite capacity cap and confirm that the normal payment path works with the sponsor process and CSR runner offline.

[CSR application integration guide](https://github.com/ckb-service-runner/ckb-service-runner/blob/main/docs/integrating-an-app.md) · [CKAutomata service limits](https://github.com/ckb-service-runner/csr-services/tree/main/ckautomata-payment)
