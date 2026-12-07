# wxtm-bridge-subgraph

Indexes `TokensUnwrapped` events from the bridge contracts into `TokensUnwrappedRecord` entities (`schema.graphql`).

Two manifests share the schema:

- `subgraph.yaml`: wXTMBridge on Ethereum: `mainnet` (prod) and `sepolia` (dev, with `--network sepolia`). Handler `src/w-xtm-bridge.ts`.
- `subgraph.wtari.yaml`: wTARIBridge, deployed once per EVM registry chain (`base-sepolia`, `base`, ...). Handler `src/w-tari-bridge.ts`.

A subgraph deployment indexes one network. Deploy scripts select the address and start block from `networks.json`. Direct Graph CLI builds and deploys use the manifest values unless you pass `--network`.

Each record carries the indexed network's `chainId` and the event's `from`, `amount` and `targetTariAddressRaw` (the target's exact bytes, read from the log in the transaction receipt: both manifests set `receipt: true`), next to the encoded `transactionData`. An unknown network, or a log missing from the receipt, stops indexing (`src/tokens-unwrapped.ts`).

## Consumer contract

- Read at a finality lag: only records with `blockNumber` at or below a final block. On Ethereum that is a block depth below `_meta { block { number } }`; on Base and Base Sepolia it is the chain's `finalized` block, never a block count (0.2 s blocks). Read `_meta { hasIndexingErrors }` first and read nothing while it is true. That catches non-fatal indexing errors only: a fatal one (such as this mapping's `log.critical`) halts the subgraph, which most likely still reports `false` at the halted head, so also alarm when the head's block time gets old (the backend's lag alarm does).
- Key an event on `transactionHash` + `logIndex`, never on `nonce` or `id` alone, and filter on `contract` (and `chainId`).
- Treat a record as a pointer, not proof: verify the log on-chain before paying.
- `prune: auto` keeps only recent history for block-pinned queries (`block: { number: N }`), so pin only to a recent block. Queries at the current block see every record.

## Setup

Use Node.js 22.13 or later in the 22.x series and the pnpm version pinned in `package.json`. Install dev dependencies for builds and tests. The script tests require `jq`, and the mapping tests require Linux x86_64 with libpq.so.5 and OpenSSL 3 (for example Ubuntu 22.04 or the dispatcher host).

```sh
pnpm install --frozen-lockfile --prod=false
pnpm codegen && pnpm build                  # wXTM
pnpm codegen:wtari && pnpm build:wtari --network base-sepolia   # wTARI
pnpm check:abis
pnpm test:scripts
```

Run both codegen commands before running the mapping tests with the Matchstick setup under [Tooling and local stack](#tooling-and-local-stack).

When run directly, `graph build` and `graph deploy` with `--network` rewrite the network, address and start block in the selected manifest. Keep that generated diff out of commits.

## Remote deployments

The wTARI and wXTM deploy scripts require `/usr/bin/git`, `/usr/bin/id`, `/usr/bin/find`, `/usr/bin/readlink`, and a clean checkout, including untracked files. After a direct build with `--network`, review and revert any changes it generated in the manifest before deploying. Put Node.js, `pnpm`, `jq`, `awk`, `mktemp`, `tar`, `rm`, and the Goldsky CLI (for Goldsky deploys) on `PATH` using absolute directories outside the checkout.

The scripts report rejected nonempty `PATH` entries to stderr before tool lookup. They resolve tool symlinks and check the resulting executable and directory. Both must be outside the checkout, owned by root or the deploying user, and free of world write permission. Ancestors must also be owned by root or the deploying user, and any world-writable ancestor must have the sticky bit set. Group write permission is treated the same as world write unless the group is the deploying user's private group: their primary group, with no other member in `getent group` and no other account in `getent passwd` using it as primary group. A host without `/usr/bin/getent` (macOS), or whose `getent passwd` does not list the deploying user, has no private group, so group-writable Homebrew directories are rejected. Accounts that `getent passwd` does not enumerate (some directory services) are not seen by this check. Use a tool prefix that meets these requirements.

Deploy from `development` at the development tip on `github.com/tari-project/wxtm-bridge-subgraph`, or from a commit that a tag on that repository points to. The script checks with `git ls-remote` against that pinned URL, so local tags and local `origin/*` refs do not count. It also refuses a checkout with a local Git `info/attributes` file. Each deploy archives the source commit into a fresh temporary directory under `TMPDIR` (defaults to `/tmp`). That directory and its ancestors must be owned by root or the deploying user, with the sticky bit set wherever world write permission, or group write permission for anything but the private group described above, is enabled. The script installs dependencies with `pnpm install --frozen-lockfile --prod=false` and runs codegen in the archive. The Studio command builds and uploads in one step. The Goldsky command uploads the output of a separate build. Each archived build has its own manifests, dependencies and build output, so concurrent deploys can share a checkout.

A label passed with `--version` becomes `<label>-<full-source-commit-sha>`. Studio defaults to the SHA alone. Goldsky requires a version label and the Goldsky CLI authenticated to the Tari-owned account. For Studio, install the dev dependencies as shown in Setup, then run `pnpm graph auth` in the checkout to enter the deploy key before running the deploy script. Pass a label with `--version` using ASCII letters, digits, periods, underscores and hyphens. Start the label with a letter, digit, period or underscore.

Pass `--network <name>` to the wTARI deploy commands. The wXTM command already selects Sepolia. Use lowercase ASCII letters, digits and hyphens in network names. The selected bridge's `networks.json` entry must have exactly two keys, `address` and `startBlock`, with a nonzero 20-byte hex address and a positive safe integer start block. A signal such as `SIGINT`, `SIGTERM` or `SIGHUP` stops further steps with a nonzero exit status. If it arrives during upload, check the remote deployment state before retrying.

Before recording a SHA-suffixed production query URL in `OOTLE_EVM_CHAINS`, verify that the infrastructure version you deploy accepts it. The `checkProdSubgraphUrl` validator in wxtm-bridge-infrastructure (`scripts/check-ootle-chains.ts`) must accept a `-<40 hex>` commit suffix for both Goldsky and Studio URL paths. Deployment owners coordinate any required validator update and provision provider credentials. Once the deployed validator accepts the suffix, record the exact versioned URL, such as `.../wtari-bridge-base/v0.0.1-<commit-sha>/gn`, as the chain's `subgraphUrl`.

## wXTM

Dev (Graph Studio `wxtm-bridge`) indexes the Sepolia bridge, the SEC-65 redeploy `0x54677B9F0EbFFB1531B52D83fE50a1F6Cb50dC83` from block 12269837 (`networks.json`; the retired `0x4F31d7FC63FdBcfC119F9A0C0549150B00C356e8` until 2026-12-04). A deploy is an owner action, and it moves `wxtm-bridge`'s `version/latest` at once, which dev reads until its config pins a version. So deploy the SEC-65 version only as part of the follow-up that bumps the backend to contracts package 0.3.0 (the backend takes the bridge address from it) and sets this version's query URL as `SubgraphUrl`, with `SubgraphHasChainFields` `"true"`, in the infrastructure repo's `template-config.dev.json`: deploy, then merge and deploy that change at once (order: `docs/SUBGRAPH_DEPLOYMENTS.md` there):

```sh
pnpm deploy:wxtm:sepolia --version v0.0.1
```

Before the first prod Goldsky deploy of this schema, confirm on the dev Sepolia deployment that a real unwrap indexes, one that is not the first transaction in its block: the handler finds its receipt log by block-wide `logIndex`, emitter and event signature, which only real chain data proves (tests use mocks). If indexing stops with "No decodable TokensUnwrapped log", do not deploy to prod.

Copy the development query URL for the deployed version from [Subgraph Studio](https://thegraph.com/docs/en/subgraphs/providers/graph-foundation/subgraph-studio/). Choose the URL ending in the exact version, such as `.../wxtm-bridge/v0.0.1-<commit-sha>`. The `wxtm-bridge` Studio slot serves Sepolia.

Prod is moving to a Tari-owned Goldsky account as `wxtm-bridge-mainnet`, pinned to a version (runbook: `docs/SUBGRAPH_DEPLOYMENTS.md` in wxtm-bridge-infrastructure). Until then it reads `wxtm-dev` on an account Tari does not control; do not deploy there. This repository has no wXTM mainnet deploy command: `scripts/deploy-subgraph.sh` refuses every wXTM route except Studio Sepolia.

## wTARI: per-chain deploys

The deployment name is `wtari-bridge-<network>`.

```sh
# The Graph Studio (dev)
pnpm deploy:wtari:studio --network base-sepolia --version v0.0.1

# Goldsky (prod)
pnpm deploy:wtari:goldsky --network base --version v0.0.1
```

Record the versioned query URL as the chain's `subgraphUrl` in `OOTLE_EVM_CHAINS`. For production, follow the shared deployment prerequisite above before changing that pointer.

### Placeholder addresses

The `base-sepolia` wTARIBridge entry is the SEC-66 redeploy `0xc7FfD4109D95f930f2277f3a1814cb65Db3F5FE7` from block `68130631` (contracts package 0.3.0). The Studio deployment `wtari-bridge-base-sepolia` `v0.0.1` indexes the retired `0x8b21F505d9c0CeAb12A3a72Df4f808BaE9ef4F1a` from block `59577684`, so the new bridge needs a new version (`--version v0.0.2`) from a commit with this entry. The `base` entry is the bridge deployed on 2026-12-07, `0x93058fe613854C844147D2b666e18E859f84c19B` from block `67292237`. It was entered by hand from the contracts repo's `deployments/base-mainnet` records, because the contracts package doesn't export Base until wTARI's minter grant exists. Until a package version has the 8453 entry, don't commit a `pnpm sync-wtari-networks` run: it would drop `base`. Once it does, the sync must produce this same entry. The sync rebuilds wTARIBridge entries and the wXTMBridge entries for Mainnet and Sepolia. It removes managed bridge entries absent from the input and preserves unrelated entries. Use a complete deployments file. For each Ethereum wXTM deployment, supply distinct, nonzero 20-byte hex addresses for `wXTM` and `wXTMBridge`. Supply a positive safe integer `wXTMBridgeStartBlock` for a new bridge address. If that field is omitted for an unchanged address, the script keeps the reviewed block already in `networks.json`.

### Adding a chain

1. Deploy wTARI on the chain in `wxtm-bridge-contracts`. Its `deployments.json` must have `wTARI`, `wTARIBridge` and `wTARIBridgeStartBlock` for the chain id. The token and bridge must have distinct, nonzero 20-byte hex addresses, and the start block must be a positive safe integer. For either bridge, any exported `_Proxy` address must match the bridge address, and any exported `_Implementation` address must be nonzero and distinct from it.
2. If the chain id is new, add its graph network name to `NETWORK_NAMES` in `scripts/sync-wtari-networks.ts`, and the same name and chain id to `chainIdOf` in `src/tokens-unwrapped.ts` (without it the subgraph stops at the chain's first burn; `pnpm test:scripts` checks the two agree). Check the name in the supported-network lists of The Graph Studio and Goldsky.
3. Regenerate the wTARIBridge and Ethereum wXTMBridge entries in `networks.json`:
   ```sh
   pnpm sync-wtari-networks [path/to/deployments.json]
   ```
   The default path is `../wxtm-bridge-contracts/wxtm-bridge-contracts-typechain/deployments/deployments.json`.
4. Review the `networks.json` diff (address and start block against the contracts deployment) and commit it.
5. Once the source commit is at the remote development tip or tagged on the canonical repository, deploy with `deploy:wtari:studio` or `deploy:wtari:goldsky` and `--network <name>`. Start the network name with a lowercase ASCII letter or digit and use only lowercase ASCII letters, digits and hyphens so it passes CI.
6. Record the versioned query URL as the chain's `subgraphUrl` in `OOTLE_EVM_CHAINS`. For production, follow the shared deployment prerequisite before changing the pointer.

### Retiring a chain

This deployment is the backend's only source of `TokensUnwrapped` events for its chain. Any holder can burn through the bridge for as long as wTARI exists there. After the deployment is deleted, a later burn destroys the holder's wTARI and no payout is ever created. Retire the deployment only after all of the following hold:

1. **No wTARI can be burned through the bridge.** On that chain, `wTARI.totalSupply()` is `0`, and either no new supply can appear or the burn path is closed:
   - New supply: the chain is `disabled` in the backend registry (no new wraps), and `MINTER_ROLE` on `wTARI` is revoked from every minter (controller/Safe). Do not rely on the registry status alone.
   - Burn path: `bridgeToTari` / `bridgeToTariWithAuthorization` are paused or revert. The current contracts have no pause, so this requires a reviewed proxy upgrade.

   Check `totalSupply()` at or below the chain's `finalized` block, not at `latest`.
2. **The final burn is indexed and final.** The deployment has indexed past the block in step 1, and that block is at or below the chain's `finalized` block (`eth_getBlockByNumber("finalized")`; compare with `_meta { block { number } }`). Its last `TokensUnwrappedRecord` (highest nonce) is the bridge's last `TokensUnwrapped` log, checked independently with `eth_getLogs` against the bridge address from its start block. `nonce` is private in `wTARIBridge`, so there is no getter.
3. **Every resulting payout is terminal.** The backend has ingested that final nonce, and every unwrap row for the chain is in a terminal state (paid, or explicitly resolved by an admin). No row is pending, held or awaiting approval.

Until then, keep the indexer running even if the chain is `unwrap_only` or `disabled`. If a deployment was deleted early, redeploy it from the original start block before any further payouts on that chain.

## Tooling and local stack

`pnpm check:abis` runs `scripts/check-abis.ts` to compare every checked-in ABI against the TypeChain factories in the exact published contracts version pinned in `package.json` (currently 0.3.0). The contracts source checkout can be ahead of that published package; do not copy its newer ABIs until the matching package is published and pinned here. The factories use Ethers v5. To update the ABIs, review and pin the corresponding published contracts package, copy the factory ABI arrays into `abis/`, and run `pnpm check:abis`.

On pull requests, hosted CI checks the ABIs and builds wXTM for Mainnet and Sepolia. It runs `scripts/build-wtari-ci.sh` to build wTARI for every network with a `wTARIBridge` entry in `networks.json`, including placeholders. A placeholder can use the zero address and a start block of zero. Invalid registry entries fail the build step. If the registry has no wTARI entries, CI compiles the default wTARI manifest. The `pnpm test:scripts` suite includes checks of Graph CLI arguments without deploying.

The hosted pull-request job also runs both native Matchstick mapping suites. It fetches the pinned 0.6.0 binary over HTTPS, verifies its SHA-256 before execution, and fails if the download or checksum fails. The test runner verifies the same checksum again. Mapping regressions therefore fail the same required job as the ABI, build, and script checks.

`pnpm test` uses `scripts/test-subgraph.mjs` to verify and run a pre-fetched native Matchstick 0.6.0 binary. It never downloads executable code and refuses missing or incorrect binaries before execution. Prefetch the upstream Linux x86_64 release once:

```sh
mkdir -p node_modules/.cache/matchstick/0.6.0
curl --fail --location https://github.com/LimeChain/matchstick/releases/download/0.6.0/binary-linux-22 -o node_modules/.cache/matchstick/0.6.0/binary-linux-22
printf '%s  %s\n' e11131536716f2a6daaa242beb7c3f89784017ba2a73128fcf80027296e80c85 node_modules/.cache/matchstick/0.6.0/binary-linux-22 | sha256sum --check
pnpm test
```

For an existing pre-fetched copy, set `MATCHSTICK_BINARY` to its path. Every invocation verifies the pinned SHA-256 and runs a copy of the verified bytes. The runner recompiles the tests in a temporary workspace under `node_modules/.cache` and removes that workspace on success or failure. Run tests without deployment credentials.

Export `PG_PW` before running `docker compose up`. If you reuse an initialized `./data/postgres` directory, supply its existing database password or change the database role's password to match. The local stack publishes ports only on `127.0.0.1` and pins images by digest. Make a mainnet Ethereum RPC reachable from the Graph Node container at `http://host.docker.internal:8545`. With the stack running, make sure `subgraph.yaml` targets Mainnet. Run `pnpm codegen`, run `pnpm create-local` for the first deployment, then run `pnpm deploy-local`.
