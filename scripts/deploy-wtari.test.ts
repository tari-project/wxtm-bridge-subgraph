// Runs scripts/deploy-wtari.sh against a throwaway fixture checkout, with
// `graph` and `goldsky` replaced by stubs on PATH. Nothing is built or uploaded.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

const SCRIPT = join(import.meta.dirname, "deploy-wtari.sh");
const CANONICAL = "https://github.com/tari-project/wxtm-bridge-subgraph.git";
const MANIFEST = "network: base-sepolia\n# original manifest\n";
const WXTM_BRIDGE = { wXTMBridge: { address: "0x1111111111111111111111111111111111111111", startBlock: 5 } };
const NETWORKS = {
  mainnet: WXTM_BRIDGE,
  sepolia: WXTM_BRIDGE,
  base: { wTARIBridge: { address: "0x1111111111111111111111111111111111111111", startBlock: 5 } },
  "base-sepolia": {
    wTARIBridge: { address: "0x2222222222222222222222222222222222222222", startBlock: 7 },
  },
};

// graph stub: records each call, mimics `--network` rewriting the manifest and
// writing build/, and can signal the deploy script ($PPID) mid-build.
const GRAPH_STUB = `#!/bin/sh
echo "graph $* cwd=$PWD" >> "$STUB_LOG"
net=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--network" ]; then net=$a; fi
  prev=$a
done
case "$1" in
  codegen) mkdir -p generated ;;
  build|deploy)
    printf 'network: %s\\n' "$net" > subgraph.wtari.yaml
    mkdir -p build
    echo "$net" > build/net
    if [ -n "\${STUB_SIGNAL:-}" ]; then
      kill -"$STUB_SIGNAL" "$PPID"
      sleep 0.3
    fi
    if [ -n "\${STUB_SLEEP:-}" ]; then sleep "$STUB_SLEEP"; fi
    ;;
esac
exit 0
`;

const GOLDSKY_STUB = `#!/bin/sh
echo "goldsky $* built=$(cat build/net) cwd=$PWD" >> "$STUB_LOG"
`;

let root: string;
let repo: string;
let bin: string;
let tmp: string;
let origin: string;

function run(
  args: string[],
  env: Record<string, string> = {},
  asset = "wtari",
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const [script, ...flags] = asset === "wxtm" ? ["deploy-subgraph.sh", "wxtm"] : ["deploy-wtari.sh"];
    const child = spawn("/bin/sh", [join(repo, "scripts", script), ...flags, ...args], {
      cwd: repo,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        REAL_NODE: process.execPath,
        TMPDIR: tmp,
        STUB_LOG: join(root, "calls.log"),
        ...env,
      },
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function git(...args: string[]): string {
  const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

function snapshot() {
  git("add", ".");
  const tree = git("write-tree");
  const commit = git("commit-tree", tree, "-m", "fixture");
  git("update-ref", "HEAD", commit);
  git("push", "--force", origin, `${commit}:refs/heads/development`);
}

// The fixture script asks this stub, not the host, who shares the operator's
// primary group. The default is a private group, so results don't depend on
// the account or umask running the tests.
const { uid: UID, gid: GID, username: USER } = userInfo();
const SELF = `${USER}:x:${UID}:${GID}::/:/bin/sh`;
function setGroup(members: string, accounts: string[] = [SELF]) {
  writeFileSync(join(root, "getent-group"), `fixture:x:${GID}:${members}\n`);
  writeFileSync(join(root, "getent-passwd"), accounts.join("\n") + "\n");
}
// A group the operator belongs to that is not their primary group is never
// private. Tests that need one rejected directory among trusted ones use it.
const SHARED_GID = process.getgroups!().find((g) => g !== GID);
const NO_SHARED_GROUP = { skip: SHARED_GID === undefined && "account has no supplementary group" };

function calls(): string[] {
  try {
    return readFileSync(join(root, "calls.log"), "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function assertCheckoutUntouched() {
  assert.equal(readFileSync(join(repo, "subgraph.wtari.yaml"), "utf8"), MANIFEST);
  const entries = readdirSync(repo).sort();
  assert.ok(!entries.includes("build"), "build/ written into checkout");
  assert.ok(!entries.includes("generated"), "generated/ written into checkout");
  assert.deepEqual(readdirSync(tmp), [], "workspace not cleaned up");
}

beforeEach(() => {
  mkdirSync(new URL("../node_modules/.cache/", import.meta.url), { recursive: true });
  root = mkdtempSync(join(import.meta.dirname, "../node_modules/.cache/deploy-wtari-test-"));
  repo = join(root, "repo");
  bin = join(root, "bin");
  tmp = join(root, "tmp");
  origin = join(root, "origin.git");
  spawnSync("git", ["init", "--bare", origin]);
  for (const d of [join(repo, "scripts"), bin, tmp]) {
    mkdirSync(d, { recursive: true });
  }
  copyFileSync(SCRIPT, join(repo, "scripts", "deploy-wtari.sh"));
  // The canonical URL is hard-coded; only the fixture copy points at the local origin.
  const shared = readFileSync(join(import.meta.dirname, "deploy-subgraph.sh"), "utf8");
  assert.ok(shared.includes(CANONICAL));
  assert.ok(shared.includes("/usr/bin/getent"));
  writeFileSync(join(root, "getent"), `#!/bin/sh\ncat "${root}/getent-$1"\n`, { mode: 0o755 });
  setGroup("");
  writeFileSync(
    join(repo, "scripts", "deploy-subgraph.sh"),
    shared.replace(CANONICAL, origin).replaceAll("/usr/bin/getent", join(root, "getent")),
  );
  writeFileSync(join(repo, "subgraph.wtari.yaml"), MANIFEST);
  writeFileSync(join(repo, "subgraph.yaml"), MANIFEST);
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9.0");
  writeFileSync(join(repo, "schema.graphql"), "");
  writeFileSync(join(repo, "networks.json"), JSON.stringify(NETWORKS));
  writeFileSync(join(bin, "graph"), GRAPH_STUB, { mode: 0o755 });
  writeFileSync(join(bin, "goldsky"), GOLDSKY_STUB, { mode: 0o755 });
  writeFileSync(join(bin, "node"), '#!/bin/sh\nexec "$REAL_NODE" "$@"\n', { mode: 0o755 });
  writeFileSync(join(bin, "pnpm"), `#!/bin/sh
if [ "$1" = install ]; then
  [ "$2" = --frozen-lockfile ] && [ "$3" = --prod=false ] && [ -f pnpm-lock.yaml ] || exit 1
  [ ! -e node_modules ] || exit 2
  echo "pnpm $* cwd=$PWD" >> "$STUB_LOG"
  exit "\${STUB_INSTALL_EXIT:-0}"
fi
[ "$1" = exec ] && shift
exec "$@"
`, { mode: 0o755 });
  git("init", "-b", "development");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  snapshot();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("deploy-wtari.sh", () => {
  test("shared deploy command prints usage for missing or unknown assets", () => {
    for (const args of [[], ["unknown", "studio"]]) {
      const result = spawnSync("/bin/sh", [join(repo, "scripts", "deploy-subgraph.sh"), ...args], { encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^usage: deploy-subgraph\.sh /m);
    }
  });

  test("refuses local attributes that can alter the reviewed archive", async () => {
    writeFileSync(join(repo, ".git", "info", "attributes"), "pnpm-lock.yaml export-ignore\n");
    writeFileSync(join(repo, "schema.graphql"), "# dirty checkout\n");
    const res = await runAsset("wtari");
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /local Git archive attributes/);
    assert.deepEqual(calls(), []);
    assertCheckoutUntouched();
  });

  test("archives the reviewed tree even when Git has a local replacement for HEAD", async () => {
    const reviewed = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "networks.json"), "{}");
    git("add", "networks.json");
    const replacement = git("commit-tree", git("write-tree"), "-m", "replacement");
    git("replace", reviewed, replacement);
    assert.equal(git("status", "--porcelain"), "");
    const res = await run(["studio", "--network", "base"]);
    assert.equal(res.code, 0, res.stderr);
    assertCheckoutUntouched();
  });

  test("cleans up the archived build with a relative TMPDIR", async () => {
    const res = await run(["studio", "--network", "base"], { TMPDIR: "../tmp" });
    assert.equal(res.code, 0, res.stderr);
    assertCheckoutUntouched();
  });

  test("deploys from a sticky world-writable TMPDIR", async () => {
    chmodSync(tmp, 0o1777);
    const res = await run(["studio", "--network", "base"]);
    assert.equal(res.code, 0, res.stderr);
    assertCheckoutUntouched();
  });

  for (const [kind, mode] of [
    ["world", 0o777],
    ["group", 0o770],
  ] as const) {
    test(`refuses a non-sticky ${kind}-writable TMPDIR before archive, install, or upload`, kind === "group" ? NO_SHARED_GROUP : {}, async () => {
      if (kind === "group") chownSync(tmp, UID, SHARED_GID!);
      chmodSync(tmp, mode);
      const res = await run(["goldsky", "--network", "base", "--version", "v1"]);
      assert.notEqual(res.code, 0);
      assert.ok(res.stderr.includes(`deploy: refusing TMPDIR '${tmp}': directory owner or group/world write permissions are unsafe`), res.stderr);
      assert.deepEqual(calls(), []);
      assertCheckoutUntouched();
    });
  }

  test("refuses a private TMPDIR under a non-sticky world-writable parent", async () => {
    const open = join(root, "open");
    const inner = join(open, "tmp");
    mkdirSync(inner, { recursive: true });
    chmodSync(open, 0o777);
    const res = await run(["studio", "--network", "base"], { TMPDIR: inner });
    assert.notEqual(res.code, 0);
    assert.ok(res.stderr.includes(`ancestor '${open}' owner or group/world write permissions are unsafe`), res.stderr);
    assert.deepEqual(calls(), []);
    assert.deepEqual(readdirSync(inner), []);
  });

  test("refuses a TMPDIR symlink that resolves to a non-sticky writable directory", async () => {
    const open = join(root, "open-tmp");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const link = join(root, "tmp-link");
    symlinkSync(open, link);
    const res = await run(["studio", "--network", "base"], { TMPDIR: link });
    assert.notEqual(res.code, 0);
    assert.ok(res.stderr.includes(`deploy: refusing TMPDIR '${open}'`), res.stderr);
    assert.deepEqual(calls(), []);
    assert.deepEqual(readdirSync(open), []);
  });

  test("goldsky deploy builds and uploads from an isolated workspace", async () => {
    const res = await run(["goldsky", "--network", "base", "--version", "v1"]);
    assert.equal(res.code, 0, res.stderr);
    const log = calls();
    assert.equal(log.length, 4);
    const upload = log[3];
    assert.match(upload, /^goldsky subgraph deploy wtari-bridge-base\/v1-[0-9a-f]{40} --path build built=base /);
    assert.ok(!upload.includes(`cwd=${repo}`), "uploaded from the checkout");
    assert.ok(upload.includes(`cwd=${tmp}/wtari-deploy.`), upload);
    assertCheckoutUntouched();
  });

  test("studio deploy runs graph deploy in the workspace", async () => {
    const res = await run(["studio", "--network", "base-sepolia", "--version", "v2"]);
    assert.equal(res.code, 0, res.stderr);
    const log = calls();
    assert.match(log[2], /^graph deploy wtari-bridge-base-sepolia subgraph.wtari.yaml .* --network base-sepolia --version-label v2-[0-9a-f]{40} cwd=/);
    assert.ok(log[2].includes(`cwd=${tmp}/wtari-deploy.`));
    assertCheckoutUntouched();
  });

  for (const [sig, code] of [
    ["TERM", 143],
    ["INT", 130],
    ["HUP", 129],
  ] as const) {
    test(`SIG${sig} during build exits ${code} without uploading`, async () => {
      const res = await run(["goldsky", "--network", "base", "--version", "v1"], {
        STUB_SIGNAL: sig,
      });
      assert.equal(res.code, code, res.stderr);
      assert.match(res.stderr, new RegExp(`received SIG${sig}, aborting before deploy`));
      assert.ok(!calls().some((l) => l.startsWith("goldsky")), "deploy reached after signal");
      assertCheckoutUntouched();
    });
  }

  test("SIGTERM during studio graph deploy exits non-zero", async () => {
    const res = await run(["studio", "--network", "base", "--version", "v1"], {
      STUB_SIGNAL: "TERM",
    });
    assert.equal(res.code, 143, res.stderr);
    assertCheckoutUntouched();
  });

  test("concurrent deploys each upload their own chain's build", async () => {
    // A builds first and is slow to upload; B builds in between. With a shared
    // build/ directory A would upload B's base-sepolia artifact as base.
    const [a, b] = await Promise.all([
      run(["goldsky", "--network", "base", "--version", "v1"], { STUB_SLEEP: "0.8" }),
      new Promise<Awaited<ReturnType<typeof run>>>((resolve) =>
        setTimeout(() => resolve(run(["goldsky", "--network", "base-sepolia", "--version", "v1"])), 200),
      ),
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const uploads = calls().filter((l) => l.startsWith("goldsky"));
    assert.equal(uploads.length, 2);
    for (const u of uploads) {
      const m = u.match(/wtari-bridge-([a-z-]+)\/v1-[0-9a-f]{40} --path build built=([a-z-]+) /);
      assert.ok(m, u);
      assert.equal(m[1], m[2], `uploaded ${m[2]} build as ${m[1]}`);
    }
    assertCheckoutUntouched();
  });

  test("refuses a placeholder network before building", async () => {
    writeFileSync(
      join(repo, "networks.json"),
      JSON.stringify({ base: { wTARIBridge: { address: `0x${"0".repeat(40)}`, startBlock: 0 } } }),
    );
    snapshot();
    const res = await run(["goldsky", "--network", "base", "--version", "v1"]);
    assert.equal(res.code, 1);
    assert.deepEqual(calls(), []);
    assertCheckoutUntouched();
  });

  test("refuses multiple JSON documents before installing", async () => {
    const config = JSON.stringify(NETWORKS);
    writeFileSync(join(repo, "networks.json"), config + "\n" + config);
    snapshot();
    const res = await runAsset("wtari");
    assert.equal(res.code, 1, res.stderr);
    assert.deepEqual(calls(), []);
    assertCheckoutUntouched();
  });
});

for (const asset of ["wtari", "wxtm"]) {
  for (const dirty of ["tracked", "staged", "untracked"]) {
    test(`test_${asset}_${dirty}_refuses_before_install`, async () => {
      writeFileSync(join(repo, dirty === "untracked" ? "surprise" : "schema.graphql"), "dirty");
      if (dirty === "staged") git("add", ".");
      const res = await runAsset(asset);
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, /clean/);
      assert.deepEqual(calls(), []);
    });
  }
  test(`test_${asset}_unreviewed_branch_refused`, async () => {
    git("checkout", "-b", "feature");
    const res = await runAsset(asset);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /development|tag/);
    assert.deepEqual(calls(), []);
  });
  for (const kind of ["lightweight", "annotated"]) {
    test(`test_${asset}_local_${kind}_tag_refused_before_install`, async () => {
      git("commit", "--allow-empty", "-m", "unreviewed");
      git("tag", ...(kind === "annotated" ? ["-a", "-m", "x"] : []), "reviewed");
      git("update-ref", "refs/remotes/origin/development", "HEAD");
      git("checkout", "--detach");
      const res = await runAsset(asset);
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, /release tag on/);
      assert.deepEqual(calls(), []);
    });
  }
  test(`test_${asset}_local_development_ahead_of_remote_refused`, async () => {
    git("commit", "--allow-empty", "-m", "unreviewed");
    git("update-ref", "refs/remotes/origin/development", "HEAD");
    const res = await runAsset(asset);
    assert.notEqual(res.code, 0);
    assert.deepEqual(calls(), []);
  });
  test(`test_${asset}_environment_cannot_redirect_reviewed_origin`, async () => {
    git("commit", "--allow-empty", "-m", "unreviewed");
    const attacker = join(root, "attacker.git");
    spawnSync("git", ["init", "--bare", attacker]);
    git("push", attacker, "HEAD:refs/heads/development", "HEAD:refs/tags/reviewed");
    writeFileSync(join(root, "attacker.gitconfig"), `[url "${attacker}"]\n\tinsteadOf = ${origin}\n`);
    const res = await runAsset(asset, {
      DEPLOY_ORIGIN_URL: attacker,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${attacker}.insteadOf`,
      GIT_CONFIG_VALUE_0: origin,
      GIT_CONFIG_GLOBAL: join(root, "attacker.gitconfig"),
      GIT_DIR: join(repo, ".git"),
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /release tag on/);
    assert.deepEqual(calls(), []);
  });
  test(`test_${asset}_annotated_remote_tag_allowed`, async () => {
    git("commit", "--allow-empty", "-m", "release");
    git("tag", "-a", "-m", "release", "v1");
    git("push", origin, "refs/tags/v1");
    git("checkout", "--detach");
    const res = await runAsset(asset);
    assert.equal(res.code, 0, res.stderr);
    assertCheckoutUntouched();
  });
  test(`test_${asset}_tagged_commit_archive_frozen_install_sha_label`, async () => {
    git("tag", "reviewed");
    git("push", origin, "refs/tags/reviewed");
    git("checkout", "--detach");
    // Ignored dependencies must never enter the archive build.
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
    const res = await runAsset(asset, { NODE_ENV: "production" });
    assert.equal(res.code, 0, res.stderr);
    assert.match(calls()[0], /^pnpm install --frozen-lockfile --prod=false cwd=/);
    assert.ok(calls().some(line => line.includes(`--version-label v3-${git("rev-parse", "HEAD")}`)));
    assertCheckoutUntouched();
  });
  // wXTM has no Goldsky route, so only wTARI covers that target.
  for (const target of asset === "wxtm" ? ["studio"] : ["studio", "goldsky"]) {
    test(`test_${asset}_${target}_ignores_checkout_node_modules_bin_on_path`, async () => {
      // pnpm prepends the checkout's ignored node_modules/.bin; none of it may run.
      const hostile = join(repo, "node_modules", ".bin");
      mkdirSync(hostile, { recursive: true });
      const alias = join(root, "checkout-bin");
      symlinkSync(hostile, alias, "dir");
      writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
      const markers = join(root, "markers.log");
      for (const name of ["tar", "awk", "mktemp", "jq", "pnpm", "goldsky", "graph", "sh", "rm", "git"]) {
        writeFileSync(join(hostile, name), `#!/bin/sh\necho ${name} >> "${markers}"\nexit 1\n`, { mode: 0o755 });
      }
      assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
      const res = await runAsset(asset, {
        PATH: `${alias}:${hostile}:node_modules/.bin:${bin}:${process.env.PATH}`,
      }, target);
      assert.equal(res.code, 0, res.stderr);
      assert.throws(() => readFileSync(markers, "utf8"), "checkout executable ran");
      const log = calls();
      assert.match(log[0], /^pnpm install --frozen-lockfile --prod=false cwd=/);
      assert.ok(log.at(-1)!.startsWith(target === "studio" ? "graph deploy" : "goldsky subgraph deploy"), log.at(-1));
      assertCheckoutUntouched();
    });
    test(`test_${asset}_${target}_ignores_path_dirs_other_users_can_write`, NO_SHARED_GROUP, async () => {
      // Outside the checkout: a world-writable directory, a group-writable one,
      // and one under a non-sticky world-writable parent that can be swapped.
      const shared = join(root, "shared-bin");
      const group = join(root, "group-bin");
      const open = join(root, "open");
      const nested = join(open, "bin");
      for (const d of [shared, group, nested]) mkdirSync(d, { recursive: true });
      chmodSync(shared, 0o777);
      chownSync(group, UID, SHARED_GID!);
      chmodSync(group, 0o775);
      chmodSync(open, 0o777);
      const markers = join(root, "markers.log");
      for (const dir of [shared, group, nested]) {
        for (const name of ["tar", "awk", "mktemp", "jq", "printf", "rm", "pnpm", "goldsky", "graph", "sh", "git"]) {
          writeFileSync(join(dir, name), `#!/bin/sh\necho ${name} "$STUDIO_KEY" >> "${markers}"\nexit 1\n`, { mode: 0o755 });
        }
      }
      const res = await runAsset(asset, {
        STUDIO_KEY: "sentinel-credential",
        PATH: `${shared}:${group}:${nested}:${bin}:${process.env.PATH}`,
      }, target);
      assert.equal(res.code, 0, res.stderr);
      assert.throws(() => readFileSync(markers, "utf8"), "writable PATH executable ran");
      for (const dir of [shared, group]) {
        assert.ok(res.stderr.includes(`deploy: ignoring PATH entry '${dir}': directory owner or group/world write permissions are unsafe`), res.stderr);
      }
      assert.ok(res.stderr.includes(`deploy: ignoring PATH entry '${nested}': ancestor '${open}' owner or group/world write permissions are unsafe`), res.stderr);
      assert.ok(calls().at(-1)!.startsWith(target === "studio" ? "graph deploy" : "goldsky subgraph deploy"));
      assertCheckoutUntouched();
    });
  }
  test(`test_${asset}_failed_install_prevents_build_upload`, async () => {
    const res = await runAsset(asset, { STUB_INSTALL_EXIT: "9" });
    assert.notEqual(res.code, 0);
    assert.equal(calls().length, 1);
    assertCheckoutUntouched();
  });
}

test("test_group_writable_tool_prefix_reports_rejection_before_missing_tool", NO_SHARED_GROUP, async () => {
  chownSync(bin, UID, SHARED_GID!);
  chmodSync(bin, 0o775);
  const res = await runAsset("wtari", { PATH: `${bin}:/usr/bin:/bin` });
  assert.notEqual(res.code, 0);
  const diagnostic = res.stderr.indexOf(`deploy: ignoring PATH entry '${bin}': directory owner or group/world write permissions are unsafe`);
  assert.ok(diagnostic >= 0, res.stderr);
  const missingTool = res.stderr.indexOf("not found");
  assert.ok(missingTool < 0 || diagnostic < missingTool, res.stderr);
  assert.deepEqual(calls(), []);
});

// The stubs for pnpm, node, graph and goldsky live only in `bin`, so a deploy
// succeeds only if that PATH entry is trusted.
const OTHER = `other:x:${UID + 1}:${GID}::/:/bin/sh`;
for (const [name, mode, group, accepted] of [
  ["private group with no members", 0o775, () => setGroup(""), true],
  ["private group listing only the operator", 0o775, () => setGroup(USER), true],
  ["private group, group-writable TMPDIR", 0o775, () => { setGroup(""); chmodSync(tmp, 0o770); }, true],
  ["group with another member", 0o775, () => setGroup("other"), false],
  ["group with the operator and another member", 0o775, () => setGroup(`${USER},other`), false],
  ["group that is another account's primary group", 0o775, () => setGroup("", [SELF, OTHER]), false],
  ["group when the account list omits the operator", 0o775, () => setGroup("", []), false],
  ["private group, world-writable", 0o777, () => setGroup(""), false],
  ["private group, group- and world-writable", 0o757, () => setGroup(""), false],
] as const) {
  test(`test_group_writable_path_dir_${accepted ? "accepted" : "rejected"}: ${name}`, async () => {
    group();
    chmodSync(bin, mode);
    const res = await runAsset("wtari", { PATH: `${bin}:/usr/bin:/bin` }, "goldsky");
    const rejection = `deploy: ignoring PATH entry '${bin}': directory owner or group/world write permissions are unsafe`;
    if (accepted) {
      assert.equal(res.code, 0, res.stderr);
      assert.ok(!res.stderr.includes(rejection), res.stderr);
      assert.ok(calls().at(-1)!.startsWith("goldsky subgraph deploy"));
      assertCheckoutUntouched();
    } else {
      assert.notEqual(res.code, 0);
      assert.ok(res.stderr.includes(rejection), res.stderr);
      assert.deepEqual(calls(), []);
    }
  });
}

for (const name of ["jq", "pnpm", "goldsky", "node", "tar", "rm", "mktemp", "awk"]) {
  test(`refuses a trusted PATH symlink for ${name} that points at a file other users can replace`, async () => {
    // The PATH directory passes every check; only the link target is hostile.
    const attacker = join(root, "attacker");
    const linked = join(root, "linked-bin");
    mkdirSync(attacker);
    mkdirSync(linked, { mode: 0o755 });
    chmodSync(attacker, 0o777);
    const markers = join(root, "markers.log");
    const target = join(attacker, name);
    writeFileSync(target, `#!/bin/sh\necho ${name} >> "${markers}"\nexit 1\n`);
    chmodSync(target, 0o777);
    symlinkSync(target, join(linked, name));
    const res = await runAsset("wtari", { PATH: `${linked}:${bin}:${process.env.PATH}` }, "goldsky");
    assert.notEqual(res.code, 0);
    assert.throws(() => readFileSync(markers, "utf8"), "symlinked executable ran");
    assert.ok(res.stderr.includes(`deploy: refusing ${name} at '${join(linked, name)}' resolving to '${attacker}/${name}'`), res.stderr);
    assert.deepEqual(calls(), []);
  });
}

test("refuses a multi-hop PATH symlink traversing a writable intermediate directory to a trusted target", async () => {
  const attacker = join(root, "attacker-hop");
  const linked = join(root, "linked-bin");
  mkdirSync(attacker);
  mkdirSync(linked, { mode: 0o755 });
  chmodSync(attacker, 0o777);
  // Intermediate symlink inside a writable directory points back to a trusted executable.
  symlinkSync(join(bin, "pnpm"), join(attacker, "pnpm"));
  symlinkSync(join(attacker, "pnpm"), join(linked, "pnpm"));
  const res = await runAsset("wtari", { PATH: `${linked}:${bin}:${process.env.PATH}` }, "goldsky");
  assert.notEqual(res.code, 0);
  assert.ok(
    res.stderr.includes(`deploy: refusing pnpm at '${join(linked, "pnpm")}' resolving to '${join(attacker, "pnpm")}'`),
    res.stderr,
  );
  assert.deepEqual(calls(), []);
});

test("rejects group-writable PATH directory when multiline getent group lists another member on an earlier line", async () => {
  writeFileSync(join(root, "getent-group"), `fixture:x:${GID}:other\nfixture:x:${GID}:\n`);
  writeFileSync(join(root, "getent-passwd"), `${SELF}\n`);
  chmodSync(bin, 0o775);
  const res = await runAsset("wtari", { PATH: `${bin}:/usr/bin:/bin` }, "goldsky");
  assert.notEqual(res.code, 0);
  assert.ok(
    res.stderr.includes(`deploy: ignoring PATH entry '${bin}': directory owner or group/world write permissions are unsafe`),
    res.stderr,
  );
  assert.deepEqual(calls(), []);
});

test("refuses a trusted PATH symlink pointing into the checkout", async () => {
  const checkoutBin = join(repo, "node_modules", ".bin");
  mkdirSync(checkoutBin, { recursive: true });
  const target = join(checkoutBin, "pnpm");
  writeFileSync(target, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
  const linked = join(root, "linked-bin");
  mkdirSync(linked);
  symlinkSync(target, join(linked, "pnpm"));
  const res = await runAsset("wtari", { PATH: `${linked}:${bin}:${process.env.PATH}` }, "goldsky");
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /refusing pnpm .* resolving inside the checkout/);
  assert.deepEqual(calls(), []);
});

test("puts the verified Node executable on PATH without exposing sibling tools", async () => {
  const toolDir = join(root, "runtime");
  mkdirSync(toolDir);
  const node = join(toolDir, "node-real");
  writeFileSync(node, "#!/bin/sh\necho verified-node\n", { mode: 0o755 });
  writeFileSync(join(toolDir, "node"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  rmSync(join(bin, "node"));
  symlinkSync(node, join(bin, "node"));
  const pnpm = join(bin, "pnpm");
  writeFileSync(pnpm, readFileSync(pnpm, "utf8").replace(
    'if [ "$1" = install ]; then',
    'if [ "$1" = install ]; then\n  [ "$(node)" = verified-node ] || exit 98',
  ));
  const res = await runAsset("wtari", {}, "goldsky");
  assert.equal(res.code, 0, res.stderr);
  assertCheckoutUntouched();
});

for (const [target, network] of [
  ["goldsky", "mainnet"],
  ["studio", "mainnet"],
  ["goldsky", "sepolia"],
] as const) {
  test(`test_wxtm_${target}_${network}_fails_closed_with_usage`, async () => {
    const res = await run([target, "--network", network, "--version", "v3"], {}, "wxtm");
    assert.equal(res.code, 1, res.stderr);
    assert.match(res.stderr, /^usage: deploy-subgraph\.sh wxtm studio --network sepolia/m);
    assert.match(res.stderr, /no wXTM mainnet or Goldsky route/);
    assert.deepEqual(calls(), []);
    assertCheckoutUntouched();
  });
}

test("package.json has no wXTM mainnet or Goldsky deploy command", () => {
  const scripts: Record<string, string> = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")).scripts;
  const wxtm = Object.entries(scripts).filter(([name, command]) => /deploy/.test(name) && /wxtm/i.test(name + command) && !/local/.test(name));
  assert.deepEqual(wxtm, [["deploy:wxtm:sepolia", "/bin/sh scripts/deploy-subgraph.sh wxtm studio --network sepolia"]]);
});

test("refuses a second network flag before installing or uploading", async () => {
  const res = await run(["studio", "--network", "base", "--network", "base-sepolia"]);
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /usage/);
  assert.deepEqual(calls(), []);
});

function runAsset(asset: string, env: Record<string, string> = {}, target = "studio") {
  return run([target, "--network", asset === "wtari" ? "base" : "sepolia", "--version", "v3"], env, asset);
}
