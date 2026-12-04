// Regenerates bridge entries in networks.json from the contracts repo's deployments.json.
// Usage: pnpm sync-wtari-networks [path/to/deployments.json]
import { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_DEPLOYMENTS =
  "../wxtm-bridge-contracts/wxtm-bridge-contracts-typechain/deployments/deployments.json";
const NETWORKS_FILE = "networks.json";

// Chain id -> graph network name (as used by `graph deploy --network`).
export const NETWORK_NAMES: { [chainId: string]: string } = {
  "1": "mainnet",
  "11155111": "sepolia",
  "8453": "base",
  "84532": "base-sepolia",
};

function isPlainObject(value: unknown): value is { [key: string]: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isNonZeroAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(value) &&
    !/^0x0{40}$/.test(value)
  );
}

export function syncWtariNetworks(
  deployments: unknown,
  networks: unknown,
  log: (msg: string) => void = console.log
): { [network: string]: unknown } {
  if (!isPlainObject(deployments)) {
    throw new Error("deployments.json must be a JSON object");
  }
  if (!isPlainObject(networks)) {
    throw new Error("networks.json must be a JSON object");
  }

  // Rebuild managed entries so removed deployments cannot linger in the output.
  const updated = { ...networks };
  for (const [network, value] of Object.entries(networks)) {
    if (!isPlainObject(value)) throw new Error(`networks.json entry for ${network} must be a JSON object`);
    const managesWxtm = network === "mainnet" || network === "sepolia";
    if (Object.hasOwn(value, "wTARIBridge") || (managesWxtm && Object.hasOwn(value, "wXTMBridge"))) {
      const unmanaged = { ...value };
      delete unmanaged.wTARIBridge;
      if (managesWxtm) delete unmanaged.wXTMBridge;
      if (Object.keys(unmanaged).length) updated[network] = unmanaged;
      else delete updated[network];
    }
  }

  // wTARI chains are exported dynamically; wXTM indexes Ethereum mainnet and Sepolia.
  for (const [chainId, dep] of Object.entries(deployments)) {
    if (!isPlainObject(dep)) {
      throw new Error(`Chain ${chainId} entry in deployments.json must be a JSON object`);
    }
    const tokens = chainId === "1" || chainId === "11155111" ? ["wTARI", "wXTM"] : ["wTARI"];
    for (const token of tokens) {
      const bridge = `${token}Bridge`;
      const tokenKeys = Object.keys(dep).filter((key) => key.startsWith(token));
      if (tokenKeys.length === 0) continue;

      if (!Object.hasOwn(NETWORK_NAMES, chainId)) {
        throw new Error(`No graph network name for chain ${chainId}; add it to NETWORK_NAMES`);
      }
      const network = NETWORK_NAMES[chainId];
      const tokenAddress = dep[token];
      if (!isNonZeroAddress(tokenAddress)) {
        throw new Error(
          `Chain ${chainId} has ${token} keys (${tokenKeys.join(", ")}) but no valid non-zero ${token} address`
        );
      }
      const address = dep[bridge];
      if (!isNonZeroAddress(address)) {
        throw new Error(`Chain ${chainId} has ${token} but no valid non-zero ${bridge} address`);
      }
      const normalizedAddress = address.toLowerCase();
      if (normalizedAddress === tokenAddress.toLowerCase()) {
        throw new Error(`Chain ${chainId} ${bridge} address ${address} must not equal ${token} token address`);
      }
      const proxy = dep[`${bridge}_Proxy`];
      if (Object.hasOwn(dep, `${bridge}_Proxy`) &&
          (!isNonZeroAddress(proxy) || proxy.toLowerCase() !== normalizedAddress)) {
        throw new Error(`Chain ${chainId} ${bridge} (${address}) does not match ${bridge}_Proxy`);
      }
      const implementation = dep[`${bridge}_Implementation`];
      if (
        Object.hasOwn(dep, `${bridge}_Implementation`) &&
        (!isNonZeroAddress(implementation) ||
          normalizedAddress === implementation.toLowerCase())
      ) {
        throw new Error(
          `Chain ${chainId} ${bridge}_Implementation must be a non-zero address and must not equal ${bridge}`
        );
      }
      // Published wXTM deployments do not export start blocks. Keep the reviewed
      // block only while the bridge address still matches; replacements need one.
      const previousNetwork = networks[network];
      const previous = isPlainObject(previousNetwork) ? previousNetwork[bridge] : undefined;
      const startBlockKey = `${bridge}StartBlock`;
      const startBlock = Object.hasOwn(dep, startBlockKey) ? dep[startBlockKey] :
        (token === "wXTM" && isPlainObject(previous) &&
         typeof previous.address === "string" && previous.address.toLowerCase() === normalizedAddress
          ? previous.startBlock : undefined);
      if (!Number.isSafeInteger(startBlock) || (startBlock as number) <= 0) {
        throw new Error(`Chain ${chainId} ${bridge}StartBlock must be a positive safe integer`);
      }

      updated[network] = {
        ...(Object.hasOwn(updated, network) ? updated[network] : {}),
        [bridge]: { address, startBlock },
      };
      log(`${network}: ${bridge} ${address} from block ${startBlock}`);
    }
  }

  return updated;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deploymentsPath = process.argv[2] ?? DEFAULT_DEPLOYMENTS;
  const deployments = JSON.parse(readFileSync(deploymentsPath, "utf8"));
  const registry = realpathSync(NETWORKS_FILE);
  const networks = JSON.parse(readFileSync(registry, "utf8"));
  const messages: string[] = [];
  const updated = syncWtariNetworks(deployments, networks, (message) => messages.push(message));
  // Keep the existing registry intact if writing the replacement fails.
  const workspace = mkdtempSync(join(dirname(registry), ".networks-"));
  try {
    const replacement = join(workspace, NETWORKS_FILE);
    writeFileSync(replacement, JSON.stringify(updated, null, 2) + "\n");
    chmodSync(replacement, statSync(registry).mode & 0o777);
    renameSync(replacement, registry);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  for (const message of messages) console.log(message);
}
