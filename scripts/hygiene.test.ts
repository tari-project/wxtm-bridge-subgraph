import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync, symlinkSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
const root = new URL("../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
test("wXTM commands use an explicit manifest with inherited stdin", () => {
  const scripts = JSON.parse(read("package.json")).scripts;
  for (const script of ["codegen", "build", "deploy-local"]) {
    const [, command, ...args] = scripts[script].split(" ");
    const result = spawnSync(process.execPath, [new URL("scripts/fixtures/parse-graph-command.mjs", root).pathname, command, ...args], {
      cwd: root, encoding: "utf8", input: '{"name":"next-runner-job","command":"' + "x".repeat(500) + '"}\n',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "subgraph.yaml", script);
  }
});
test("test_tooling_current_stable_cli_dev_dependency_and_no_stale_overrides", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.dependencies["@graphprotocol/graph-cli"], undefined);
  assert.equal(pkg.devDependencies["@graphprotocol/graph-cli"], "0.98.1");
  assert.equal(pkg.devDependencies["@tari-project/wxtm-bridge-contracts"], "0.3.0");
  assert.match(read("pnpm-workspace.yaml"), /axios: "\^1\.22\.0"/);
  assert.match(read("pnpm-workspace.yaml"), /semver: "\^7\.8\.6"/);
  assert.doesNotMatch(read("pnpm-workspace.yaml"), /brace-expansion:/);
});
test("test_matchstick_native_runner_rejects_missing_and_unverified_binary", () => {
  const cache = new URL("node_modules/.cache/", root);
  mkdirSync(cache, { recursive: true });
  const fixture = mkdtempSync(new URL("matchstick-test-", cache));
  try {
    const binary = join(fixture, "matchstick");
    const run = () => spawnSync(process.execPath, [new URL("scripts/test-subgraph.mjs", root).pathname], {
      cwd: root, encoding: "utf8", env: { ...process.env, MATCHSTICK_BINARY: binary },
    });
    const missing = run();
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Matchstick binary unavailable/);
    writeFileSync(binary, '#!/bin/sh\necho UNVERIFIED_EXECUTED\n', { mode: 0o755 });
    const unverified = run();
    assert.notEqual(unverified.status, 0);
    assert.match(unverified.stderr, /Matchstick SHA-256 mismatch/);
    assert.doesNotMatch(unverified.stdout, /UNVERIFIED_EXECUTED/);
    assert.equal(JSON.parse(read("package.json")).scripts.test, "node scripts/test-subgraph.mjs");
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
test("test_matchstick_preserves_existing_outputs_on_success_and_failure", { skip: !existsSync(new URL("node_modules/.cache/matchstick/0.6.0/binary-linux-22", root)) }, () => {
  const fixture = mkdtempSync(new URL("native-isolation-", new URL("node_modules/.cache/", root)));
  try {
    mkdirSync(join(fixture, "scripts"));
    cpSync(new URL("scripts/test-subgraph.mjs", root), join(fixture, "scripts/test-subgraph.mjs"));
    for (const name of ["tests", "src", "generated", "abis", "subgraph.yaml", "schema.graphql", "tsconfig.json", "package.json"]) {
      cpSync(new URL(name, root), join(fixture, name), { recursive: true });
    }
    symlinkSync(new URL("node_modules", root).pathname, join(fixture, "node_modules"), "dir");
    mkdirSync(join(fixture, "tests/.bin"), { recursive: true });
    const outputs = ["w-xtm-bridge.wasm", "w-tari-bridge.wasm"];
    for (const output of outputs) writeFileSync(join(fixture, "tests/.bin", output), `preexisting ${output}`);
    for (const succeeds of [true, false]) {
      if (!succeeds) writeFileSync(join(fixture, "tests/broken.test.ts"), "not valid AssemblyScript !!!");
      const result = spawnSync(process.execPath, [join(fixture, "scripts/test-subgraph.mjs")], { cwd: fixture, encoding: "utf8", env: { ...process.env, MATCHSTICK_BINARY: new URL("node_modules/.cache/matchstick/0.6.0/binary-linux-22", root).pathname } });
      if (succeeds) assert.equal(result.status, 0, result.stdout + result.stderr);
      else assert.notEqual(result.status, 0);
      for (const output of outputs) assert.equal(readFileSync(join(fixture, "tests/.bin", output), "utf8"), `preexisting ${output}`);
    }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
test("test_stack_loopback_digest_password_required", () => {
  const compose = read("docker-compose.yml");
  const images = [...compose.matchAll(/image: (.+)/g)].map(m => m[1]);
  assert.equal(images.length, 3);
  for (const image of images) assert.match(image, /@sha256:[a-f0-9]{64}$/);
  assert.match(compose, /ipfs\/kubo:v0\.43\.2@/);
  for (const m of compose.matchAll(/- "([^"]*:\d+)"/g)) assert.match(m[1], /^127\.0\.0\.1:/);
  assert.equal((compose.match(/\$\{PG_PW:\?[^}]+\}/g) ?? []).length, 1);
  assert.match(compose, /x-pg: &pg_pw \$\{PG_PW:\?[^}]+\}/);
  assert.match(compose, /postgres_pass: \*pg_pw/);
  assert.match(compose, /POSTGRES_PASSWORD: \*pg_pw/);
  assert.doesNotMatch(compose, /let-me-in/);
});
test("Graph Node statically encodes every Postgres password byte", () => {
  const command = read("docker-compose.yml").match(/- \|\n((?: {8}[^\n]*\n)+)/)?.[1];
  assert.ok(command);
  // Configuration is inspected as data, never decoded into executable shell text.
  assert.equal(command, [
    "        # Graph Node's start script inserts postgres_pass into a connection URI.",
    "        export LC_ALL=C",
    "        encoded=",
    "        for ((i=0; i<$${#postgres_pass}; i++)); do",
    `          printf -v byte '%%%02X' "'$\${postgres_pass:i:1}"`,
    "          encoded+=$$byte",
    "        done",
    '        export postgres_pass="$$encoded"',
    "        exec start",
    "",
  ].join("\n"));
});
test("the wTARI build step compiles with an empty registry and fails on unreadable JSON", () => {
  const cache = new URL("node_modules/.cache/", root);
  mkdirSync(cache, { recursive: true });
  const fixture = mkdtempSync(new URL("ci-build-test-", cache));
  try {
    const bin = join(fixture, "bin");
    mkdirSync(bin);
    const manifest = join(fixture, "subgraph.wtari.yaml");
    const original = "# local manifest edits\n";
    writeFileSync(manifest, original);
    writeFileSync(join(bin, "pnpm"), `#!/bin/sh
printf '%s\\n' "$*"
if [ "$1" = exec ]; then
  printf 'network: %s\\n' "$6" > "$4"
  [ "$6" != "$FAIL_NETWORK" ]
fi
`, { mode: 0o755 });
    const run = (registry: string, failNetwork = "") => {
      writeFileSync(join(fixture, "networks.json"), registry);
      return spawnSync("bash", [new URL("scripts/build-wtari-ci.sh", root).pathname], {
        cwd: fixture, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAIL_NETWORK: failNetwork },
      });
    };
    const empty = run("{}");
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.stdout, /^build:wtari$/m);
    const placeholder = { address: `0x${"0".repeat(40)}`, startBlock: 0 };
    const live = { address: `0x${"1".repeat(40)}`, startBlock: 5 };
    const registry = JSON.stringify({ base: { wTARIBridge: placeholder }, "base-sepolia": { wTARIBridge: live } });
    const configured = run(registry);
    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /^exec graph build \S+ --network base$/m);
    assert.match(configured.stdout, /^exec graph build \S+ --network base-sepolia$/m);
    assert.equal(readFileSync(manifest, "utf8"), original);
    assert.notEqual(run(registry, "base").status, 0);
    assert.equal(readFileSync(manifest, "utf8"), original);
    for (const registry of ["", "{", "{} {}", "[]", '{"base":null}', '{"base":{"wTARIBridge":null}}', '{"base":{"wTARIBridge":{}}}',
      JSON.stringify({ "-base": { wTARIBridge: live } }),
      JSON.stringify({ base: { wTARIBridge: { ...live, startBlock: -1 } } }),
    ]) {
      const invalid = run(registry);
      assert.notEqual(invalid.status, 0, registry);
      assert.equal(invalid.stdout, "", "invalid registries must fail before invoking pnpm");
    }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
test("test_hosted_ci_retains_build_script_and_mapping_checks", () => {
  const ci = read(".github/workflows/ci.yml");
  const build = ci.split("\n  build-and-test:\n")[1]?.split(/^  \S+:\s*$/m)[0];
  assert.ok(build, "build and script checks CI job exists");
  const install = build.indexOf("pnpm install --frozen-lockfile");
  assert.ok(install >= 0 && build.indexOf("pnpm check:abis") > install);
  for (const command of ["pnpm codegen", "bash scripts/build-wtari-ci.sh", "pnpm build --network mainnet", "pnpm build --network sepolia", "pnpm test:scripts", "pnpm test"]) {
    assert.ok(build.includes(command), command);
  }
});
test("test_mapping_ci_verifies_pinned_binary_before_running", () => {
  const ci = read(".github/workflows/ci.yml");
  const fetch = ci.indexOf("Fetch and verify Matchstick");
  const download = ci.indexOf("https://github.com/LimeChain/matchstick/releases/download/0.6.0/binary-linux-22", fetch);
  const checksum = ci.indexOf("sha256sum --check", download);
  const scripts = ci.indexOf("Test scripts", checksum);
  const mapping = ci.indexOf("Test native mappings", scripts);
  assert.ok(fetch >= 0 && download > fetch && checksum > download && scripts > checksum && mapping > scripts);
  assert.match(ci.slice(fetch, scripts), /e11131536716f2a6daaa242beb7c3f89784017ba2a73128fcf80027296e80c85/);
  assert.match(ci.slice(scripts, mapping), /run: pnpm test:scripts/);
  assert.match(ci.slice(mapping), /run: pnpm test\s*$/m);
  assert.doesNotMatch(ci, /MATCHSTICK_HOSTED_RUNNER|self-hosted/);
});
test("test_abi_check_accepts_published_and_rejects_modified_missing_extra_abis", () => {
  const cache = new URL("node_modules/.cache/", root);
  mkdirSync(cache, { recursive: true });
  const fixture = mkdtempSync(new URL("abi-test-", cache));
  try {
    const abis = join(fixture, "abis");
    cpSync(new URL("abis", root), abis, { recursive: true });
    const run = () => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", new URL("scripts/check-abis.ts", root).pathname, abis], { encoding: "utf8" });
    const valid = run();
    assert.equal(valid.status, 0, valid.stderr);
    writeFileSync(join(abis, "wTARIBridge.json"), '[{"type":"event","name":"Changed"}]');
    assert.notEqual(run().status, 0);
    writeFileSync(join(abis, "wTARIBridge.json"), read("abis/wTARIBridge.json"));
    writeFileSync(join(abis, "extra.json"), '[]');
    assert.notEqual(run().status, 0);
    rmSync(join(abis, "extra.json"));
    rmSync(join(abis, "wXTMBridge.json"));
    assert.notEqual(run().status, 0);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
test("test_readme_base_sepolia_matches_real_network_address", () => {
  const networks = JSON.parse(read("networks.json"));
  assert.ok(read("README.md").includes(networks["base-sepolia"].wTARIBridge.address));
  assert.doesNotMatch(read("README.md"), /`base-sepolia` and `base`.*placeholders/);
});
test("test_deploy_git_boundary_uses_one_fixed_system_executable", () => {
  const deploy = read("scripts/deploy-subgraph.sh");
  assert.match(deploy, /readonly trusted_git=\/usr\/bin\/git/);
  assert.doesNotMatch(deploy, /\$\(git |\ngit |PATH="\$PATH"/);
  for (const operation of ["-c core.attributesFile=/dev/null -c core.fsmonitor=false status", "rev-parse", "symbolic-ref", "ls-remote", "-c core.attributesFile=/dev/null --no-replace-objects archive"]) {
    assert.ok(deploy.includes(`"$trusted_git" ${operation}`), operation);
  }
  assert.match(deploy, /\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin/);
});
test("test_deploy_scripts_never_resolve_sh_from_path", () => {
  assert.match(read("pnpm-workspace.yaml"), /^scriptShell: \/bin\/sh$/m);
  const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
  for (const [name, cmd] of Object.entries(scripts).filter(([n]) => n.startsWith("deploy:"))) {
    assert.match(cmd, /^\/bin\/sh scripts\//, name);
  }
  assert.match(read("scripts/deploy-wtari.sh"), /exec \/bin\/sh /);
});
test("deploy rejects PATH directories when ownership checks fail", () => {
  const deploy = read("scripts/deploy-subgraph.sh");
  assert.match(deploy, /if ! rejected=\$\(untrusted "\$1" "\$\{3:-self\}"\) \|\| \[ -n "\$rejected" \]; then\n[^\n]*\n    return 1/);
  assert.match(deploy, /if ! rejected=\$\(untrusted "\$ancestor" ancestor\) \|\| \[ -n "\$rejected" \]; then\n[^\n]*\n      return 1/);
});
test("test_readme_requires_infrastructure_update_before_sha_url_promotion", () => {
  const readme = read("README.md");
  assert.match(readme, /Before recording a SHA-suffixed production query URL/);
  assert.match(readme, /checkProdSubgraphUrl.*check-ootle-chains\.ts/);
  assert.match(readme, /owner.*credentials/);
  assert.doesNotMatch(readme, /infrastructure check rejects a prod URL without a version/);
});
