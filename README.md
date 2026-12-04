# wxtm-bridge-subgraph

Indexes `TokensUnwrapped` events from the bridge contracts into `TokensUnwrappedRecord` entities (`schema.graphql`).

Two manifests share the schema:

- `subgraph.yaml`: wXTMBridge on Ethereum: `mainnet` (prod) and `sepolia` (dev, with `--network sepolia`). Handler `src/w-xtm-bridge.ts`.
- `subgraph.wtari.yaml`: wTARIBridge, deployed once per EVM registry chain (`base-sepolia`, `base`, ...). Handler `src/w-tari-bridge.ts`.

A subgraph deployment indexes one network. The address and start block per network come from `networks.json`.

Each record carries the indexed network's `chainId` and the event's `from`, `amount` and `targetTariAddressRaw` (the target's exact bytes, read from the log in the transaction receipt: both manifests set `receipt: true`), next to the encoded `transactionData`. An unknown network, or a log missing from the receipt, stops indexing (`src/tokens-unwrapped.ts`).

## Consumer contract

- Read at a finality lag: only records with `blockNumber` at or below a final block. On Ethereum that is a block depth below `_meta { block { number } }`; on Base and Base Sepolia it is the chain's `finalized` block, never a block count (0.2 s blocks). Read `_meta { hasIndexingErrors }` first and read nothing while it is true. That catches non-fatal indexing errors only: a fatal one (such as this mapping's `log.critical`) halts the subgraph, which most likely still reports `false` at the halted head, so also alarm when the head's block time gets old (the backend's lag alarm does).
- Key an event on `transactionHash` + `logIndex`, never on `nonce` or `id` alone, and filter on `contract` (and `chainId`).
- Treat a record as a pointer, not proof: verify the log on-chain before paying.
- `prune: auto` keeps only recent history for block-pinned queries (`block: { number: N }`), so pin only to a recent block. Queries at the current block see every record.

## Setup

Use pnpm (the version is pinned in `package.json` `packageManager`); there is no npm or yarn lockfile.

```sh
pnpm install
pnpm codegen && pnpm build                  # wXTM
pnpm codegen:wtari && pnpm build:wtari --network base-sepolia   # wTARI
pnpm test
```

`graph build` / `graph deploy` with `--network` rewrite the network, address and start block in the manifest file. Do not commit that change (`git checkout subgraph.wtari.yaml`).

## wXTM

Dev (Graph Studio `wxtm-bridge`) indexes the Sepolia bridge, the SEC-65 redeploy `0x54677B9F0EbFFB1531B52D83fE50a1F6Cb50dC83` from block 12269837 (`networks.json`; the retired `0x4F31d7FC63FdBcfC119F9A0C0549150B00C356e8` until 2026-12-04). A deploy is an owner action, and it moves `wxtm-bridge`'s `version/latest` at once, which dev reads until its config pins a version. So deploy the SEC-65 version only as part of the follow-up that bumps the backend to contracts package 0.3.0 (the backend takes the bridge address from it) and sets this version's query URL as `SubgraphUrl`, with `SubgraphHasChainFields` `"true"`, in the infrastructure repo's `template-config.dev.json`: deploy, then merge and deploy that change at once (order: `docs/SUBGRAPH_DEPLOYMENTS.md` there):

```sh
pnpm codegen
pnpm deploy:wxtm:sepolia --version-label v0.0.<n>   # no `--` before the flags: pnpm would pass it on
git checkout subgraph.yaml   # --network rewrote it
```

Before the first prod Goldsky deploy of this schema, confirm on the dev Sepolia deployment that a real unwrap indexes, one that is not the first transaction in its block: the handler finds its receipt log by block-wide `logIndex`, emitter and event signature, which only real chain data proves (tests use mocks). If indexing stops with "No decodable TokensUnwrapped log", do not deploy to prod.

Use the versioned query URL (`.../wxtm-bridge/v0.0.<n>`), not `version/latest`. There is no script that deploys the mainnet build to Studio: the `wxtm-bridge` Studio slot is dev, and mainnet goes to Goldsky (see the runbook).

Prod is moving to a Tari-owned Goldsky account as `wxtm-bridge-mainnet`, pinned to a version (runbook: `docs/SUBGRAPH_DEPLOYMENTS.md` in wxtm-bridge-infrastructure). Until then it reads `wxtm-dev` on an account Tari does not control; do not deploy there.

## wTARI: per-chain deploys

The deployment name is `wtari-bridge-<network>`. The deploy scripts need `jq` and refuse a network whose `networks.json` entry is missing, has the zero address, or has start block 0.

Each deploy copies the manifest, schema, ABIs, mappings and `networks.json` into a fresh temporary directory and runs codegen, build and upload there. The checkout's `subgraph.wtari.yaml` and `build/` are never touched, so concurrent deploys from one checkout cannot publish each other's build. `SIGINT`, `SIGTERM` or `SIGHUP` aborts the script with a non-zero status before the upload step. If the signal arrives while the upload command itself is running, check the remote deployment state before retrying.

```sh
# The Graph Studio (dev). Authenticate first with `pnpm graph auth` (it prompts for the deploy key).
pnpm deploy:wtari:studio -- --network base-sepolia [--version v0.0.1]

# Goldsky (prod). Needs the goldsky CLI, logged in to the Tari-owned account only.
pnpm deploy:wtari:goldsky -- --network base --version v0.0.1
```

Record each deployment's query URL as that chain's `subgraphUrl` in `OOTLE_EVM_CHAINS`. For prod use the versioned URL (`.../wtari-bridge-base/v0.0.1/gn`), never a tag such as `latest`: the infrastructure check rejects a prod URL without a version or with `dev` / `sepolia` in it.

### Placeholder addresses

The `base-sepolia` and `base` wTARIBridge entries in `networks.json` are placeholders (zero address, start block 0) so they build in CI. Run `sync-wtari-networks` before deploying.

### Adding a chain

1. Deploy wTARI on the chain in `wxtm-bridge-contracts`. Its `deployments.json` must have `wTARI`, `wTARIBridge` and `wTARIBridgeStartBlock` for the chain id.
2. If the chain id is new, add its graph network name to `NETWORK_NAMES` in `scripts/sync-wtari-networks.ts`, and the same name and chain id to `chainIdOf` in `src/tokens-unwrapped.ts` (without it the subgraph stops at the chain's first burn; `pnpm test:scripts` checks the two agree). Check the name in the supported-network lists of The Graph Studio and Goldsky.
3. Regenerate the wTARIBridge entries in `networks.json`:
   ```sh
   pnpm sync-wtari-networks [path/to/deployments.json]
   ```
   The default path is `../wxtm-bridge-contracts/wxtm-bridge-contracts-typechain/deployments/deployments.json`.
4. Review the `networks.json` diff (address and start block against the contracts deployment) and commit it.
5. Deploy with `deploy:wtari:studio` / `deploy:wtari:goldsky` and `--network <name>`.
6. Record the URL as the chain's `subgraphUrl` in `OOTLE_EVM_CHAINS`.

### Retiring a chain

This deployment is the backend's only source of `TokensUnwrapped` events for its chain. Any holder can burn through the bridge for as long as wTARI exists there. After the deployment is deleted, a later burn destroys the holder's wTARI and no payout is ever created. Retire the deployment only after all of the following hold:

1. **No wTARI can be burned through the bridge.** On that chain, `wTARI.totalSupply()` is `0`, and either no new supply can appear or the burn path is closed:
   - New supply: the chain is `disabled` in the backend registry (no new wraps), and `MINTER_ROLE` on `wTARI` is revoked from every minter (controller/Safe). Do not rely on the registry status alone.
   - Burn path: `bridgeToTari` / `bridgeToTariWithAuthorization` are paused or revert. The current contracts have no pause, so this requires a reviewed proxy upgrade.

   Check `totalSupply()` at or below the chain's `finalized` block, not at `latest`.
2. **The final burn is indexed and final.** The deployment has indexed past the block in step 1, and that block is at or below the chain's `finalized` block (`eth_getBlockByNumber("finalized")`; compare with `_meta { block { number } }`). Its last `TokensUnwrappedRecord` (highest nonce) is the bridge's last `TokensUnwrapped` log, checked independently with `eth_getLogs` against the bridge address from its start block. `nonce` is private in `wTARIBridge`, so there is no getter.
3. **Every resulting payout is terminal.** The backend has ingested that final nonce, and every unwrap row for the chain is in a terminal state (paid, or explicitly resolved by an admin). No row is pending, held or awaiting approval.

Until then, keep the indexer running even if the chain is `unwrap_only` or `disabled`. If a deployment was deleted early, redeploy it from the original start block before any further payouts on that chain.
