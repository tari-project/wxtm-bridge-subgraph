// The published contracts package embeds the canonical ABIs in TypeChain factories.
import { deepStrictEqual } from "node:assert";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const abis = process.argv[2] ?? "abis";
const contracts = "@tari-project/wxtm-bridge-contracts";
const pinned = require("../package.json").devDependencies[contracts];
const installed = require(`${contracts}/package.json`).version;
deepStrictEqual(installed, pinned, "contracts package must match the exact published pin");
const { WTARIBridge__factory, WXTMBridge__factory } = require(contracts);
const expected = { "wTARIBridge.json": WTARIBridge__factory.abi, "wXTMBridge.json": WXTMBridge__factory.abi };
deepStrictEqual(readdirSync(abis).sort(), Object.keys(expected).sort(), "unexpected or missing ABI files");
for (const [file, abi] of Object.entries(expected)) {
  deepStrictEqual(JSON.parse(readFileSync(join(abis, file), "utf8")), abi, `${file} differs from published contracts ${pinned}`);
}
console.log(`ABIs match published contracts ${pinned}`);
