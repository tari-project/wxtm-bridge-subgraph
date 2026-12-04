import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { NETWORK_NAMES, syncWtariNetworks } from "./sync-wtari-networks.ts";

const VALID_WTARI = "0x1111111111111111111111111111111111111111";
const VALID_BRIDGE_PROXY = "0x222222222222222222222222222222222222222A";
const VALID_BRIDGE_IMPL = "0x3333333333333333333333333333333333333333";

test("the sync CLI publishes a complete registry by replacing the file", () => {
  const cache = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
  mkdirSync(cache, { recursive: true });
  const cwd = mkdtempSync(join(cache, "network-sync-"));
  try {
    const registry = join(cwd, "networks.json");
    const original = "{}\n";
    writeFileSync(registry, original);
    chmodSync(registry, 0o664);
    linkSync(registry, join(cwd, "original.json"));
    writeFileSync(join(cwd, "deployments.json"), JSON.stringify({ "8453": {
      wTARI: VALID_WTARI, wTARIBridge: VALID_BRIDGE_PROXY, wTARIBridgeStartBlock: 123,
    } }));
    const script = fileURLToPath(new URL("./sync-wtari-networks.ts", import.meta.url));
    const result = spawnSync("/bin/sh", ["-c", 'umask 077; exec "$@"', "sh",
      process.execPath, "--experimental-strip-types", script, "deployments.json"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(registry, "utf8")), {
      base: { wTARIBridge: { address: VALID_BRIDGE_PROXY, startBlock: 123 } },
    });
    assert.equal(readFileSync(join(cwd, "original.json"), "utf8"), original);
    assert.equal(statSync(registry).mode & 0o777, 0o664);
    assert.deepEqual(readdirSync(cwd).sort(), ["deployments.json", "networks.json", "original.json"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

describe("syncWtariNetworks", () => {
  test("updates wTARIBridge entries for valid wTARI chain deployments", () => {
    const deployments = {
      "1": {
        wXTM: "0xfD36fA88bb3feA8D1264fc89d70723b6a2B56958",
        wXTMBridge: "0x810be828EFA687667B289C488A57a7B48Fb4523E",
      },
      "84532": {
        wTARI: VALID_WTARI,
        wTARIBridge: VALID_BRIDGE_PROXY,
        wTARIBridge_Proxy: VALID_BRIDGE_PROXY,
        wTARIBridge_Implementation: VALID_BRIDGE_IMPL,
        wTARIBridgeStartBlock: 123456,
      },
    };
    const networks = {
      mainnet: {
        wXTMBridge: {
          address: "0x810be828EFA687667B289C488A57a7B48Fb4523E",
          startBlock: 23332014,
        },
      },
      "base-sepolia": {
        wTARIBridge: {
          address: "0x0000000000000000000000000000000000000000",
          startBlock: 0,
        },
      },
    };

    const logs: string[] = [];
    const updated = syncWtariNetworks(deployments, networks, (msg) => logs.push(msg));
    assert.deepEqual(updated["base-sepolia"], {
      wTARIBridge: {
        address: VALID_BRIDGE_PROXY,
        startBlock: 123456,
      },
    });
    assert.equal(logs.length, 2);
  });

  test("rejects partial wTARI exports where wTARI is missing but wTARIBridge is present", () => {
    const deployments = {
      "84532": {
        wTARIBridge: VALID_BRIDGE_PROXY,
        wTARIBridgeStartBlock: 123456,
      },
    };
    assert.throws(
      () => syncWtariNetworks(deployments, {}),
      /has wTARI keys .* but no valid non-zero wTARI address/
    );
  });

  test("rejects zero-address wTARI or wTARIBridge", () => {
    assert.throws(
      () =>
        syncWtariNetworks(
          {
            "84532": {
              wTARI: "0x0000000000000000000000000000000000000000",
              wTARIBridge: VALID_BRIDGE_PROXY,
              wTARIBridgeStartBlock: 100,
            },
          },
          {}
        ),
      /no valid non-zero wTARI address/
    );
  });

  test("rejects wTARIBridge mismatching wTARIBridge_Proxy or matching wTARIBridge_Implementation", () => {
    assert.throws(
      () =>
        syncWtariNetworks(
          {
            "84532": {
              wTARI: VALID_WTARI,
              wTARIBridge: VALID_BRIDGE_IMPL,
              wTARIBridge_Proxy: VALID_BRIDGE_PROXY,
              wTARIBridgeStartBlock: 100,
            },
          },
          {}
        ),
      /does not match wTARIBridge_Proxy/
    );

    assert.throws(
      () =>
        syncWtariNetworks(
          {
            "84532": {
              wTARI: VALID_WTARI,
              wTARIBridge: VALID_BRIDGE_IMPL,
              wTARIBridge_Implementation: VALID_BRIDGE_IMPL,
              wTARIBridgeStartBlock: 100,
            },
          },
          {}
        ),
      /wTARIBridge_Implementation must be a non-zero address and must not equal wTARIBridge/
    );

    assert.throws(
      () =>
        syncWtariNetworks(
          {
            "84532": {
              wTARI: VALID_WTARI,
              wTARIBridge: VALID_WTARI,
              wTARIBridgeStartBlock: 100,
            },
          },
          {}
        ),
      /must not equal wTARI token address/
    );
  });
});

// The mapping's chainIdOf stops indexing on a network it does not know, so
// every network a deploy can use must be in it, with the same chain id.
describe("chainIdOf in src/tokens-unwrapped.ts", () => {
  const source = readFileSync(new URL("../src/tokens-unwrapped.ts", import.meta.url), "utf8");
  const chainIds = new Map(
    [...source.matchAll(/if \(network == "([^"]+)"\) return (\d+);/g)].map((m) => [m[1], Number(m[2])]),
  );

  test("maps every NETWORK_NAMES entry to its chain id", () => {
    for (const [chainId, network] of Object.entries(NETWORK_NAMES)) {
      assert.equal(chainIds.get(network), Number(chainId), `chainIdOf has no ${network} -> ${chainId}`);
    }
  });

  test("maps every networks.json network", () => {
    const networks = JSON.parse(readFileSync(new URL("../networks.json", import.meta.url), "utf8"));
    for (const network of Object.keys(networks)) {
      assert.ok(chainIds.has(network), `chainIdOf has no ${network}`);
    }
  });
});

test("test_sync_removes_stale_managed_entries_preserves_unrelated_data", () => {
  assert.deepEqual(syncWtariNetworks({}, {
    base: { wTARIBridge: { address: VALID_BRIDGE_PROXY, startBlock: 1 } },
    obsolete: { wTARIBridge: {}, wXTMBridge: {}, Other: { address: "keep" } },
    mainnet: { wXTMBridge: {} },
    unrelated: {},
  }), { obsolete: { wXTMBridge: {}, Other: { address: "keep" } }, unrelated: {} });
});

test("preserves unrelated network entries named __proto__", () => {
  const networks = JSON.parse('{"__proto__":{"Other":{"address":"keep"}}}');
  assert.deepEqual(syncWtariNetworks({}, networks), networks);
});
test("test_sync_mainnet_wxtm_checks_proxy_token_and_block", () => {
  const deployments = { "1": { wXTM: VALID_WTARI, wXTMBridge: VALID_BRIDGE_PROXY, wXTMBridge_Proxy: VALID_BRIDGE_PROXY } };
  const networks = { mainnet: { wXTMBridge: { address: VALID_BRIDGE_PROXY, startBlock: 23332014 } } };
  assert.deepEqual(syncWtariNetworks(deployments, networks, () => {}), networks);
  assert.deepEqual(syncWtariNetworks({ "1": {
    ...deployments["1"], wXTMBridge_Proxy: VALID_BRIDGE_PROXY.toLowerCase(),
  } }, networks, () => {}), networks);
  assert.throws(() => syncWtariNetworks({ "1": { ...deployments["1"], wXTMBridgeStartBlock: null } }, networks), /StartBlock/);
  assert.throws(() => syncWtariNetworks({ "1": {
    ...deployments["1"], wXTMBridgeStartBlock: { toString: null },
  } }, networks), /wXTMBridgeStartBlock must be a positive safe integer/);
  assert.throws(() => syncWtariNetworks({ "1": { ...deployments["1"], wXTMBridge_Proxy: VALID_BRIDGE_IMPL } }, networks), /does not match/);
  assert.throws(() => syncWtariNetworks({ "1": { ...deployments["1"], wXTMBridge: VALID_WTARI } }, networks), /token address/);
  assert.throws(() => syncWtariNetworks(deployments, { mainnet: { wXTMBridge: { address: VALID_BRIDGE_PROXY, startBlock: 0 } } }), /StartBlock/);
});
