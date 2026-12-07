import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const current = "a".repeat(12);
const target = "b".repeat(12);

test("coordinated deploy drains after building, reopens on success or early abort, and holds on runtime failure", async (t) => {
  for (const [label, failure, expectedState, reopens, supported = true] of [
    ["success", "", "stable", true],
    ["drain timeout", "wait-drained 300", "stable", true],
    ["backup failure", "backup.sh", "stable", true],
    ["runtime failure", "replace", "failed_deploy", false],
    ["route verification failure", "wait-ready", "failed_deploy", false],
    ["admission reopen failure", "open", "stable", true],
    ["legacy coordinated release", "", "stable", false, false]
  ]) {
    await t.test(label, async () => {
      const directory = await mkdtemp(join(tmpdir(), "outbound-dialer-deployment-drain-"));
      try {
        const scripts = join(directory, "scripts");
        const bin = join(directory, "bin");
        const logs = join(directory, "logs");
        const state = join(logs, "deployment-state.env");
        const trace = join(directory, "trace");
        await Promise.all([mkdir(scripts), mkdir(bin), mkdir(logs)]);
        for (const name of [
          "deploy.sh",
          "deployment-state.sh",
          "host-operation-lock.sh",
          "call-coordination-state.sh"
        ]) {
          await copyFile(new URL(`../scripts/${name}`, import.meta.url), join(scripts, name));
        }
        await writeFile(state, `CURRENT_VERSION=${current}\nDEPLOYMENT_STATUS=stable\n`);
        await writeFile(
          join(directory, ".env"),
          "CALL_COORDINATION_ENABLED=true\nPOSTGRES_USER=test\nPOSTGRES_DB=test\nLETSENCRYPT_DOMAIN=test.invalid\n"
        );
        const stub = (path, body) =>
          writeFile(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
        for (const name of [
          "preflight.sh",
          "validate-monitoring-config.sh",
          "backup.sh",
          "notify-deploy-start.sh",
          "configure-monitoring-db-role.sh",
          "ensure-cert.sh",
          "install-cert-renew-cron.sh",
          "install-backup-cron.sh",
          "verify-runtime-services.sh",
          "smoke-web.sh"
        ]) {
          await stub(join(scripts, name), `echo '${name}' >> "$TRACE"; [[ "$FAIL" != '${name}' ]]`);
        }
        await stub(join(bin, "git"), `echo ${target}`);
        await stub(join(bin, "npm"), "true");
        await stub(
          join(bin, "curl"),
          'if [[ "$*" == */metrics* ]]; then echo "outbound_dialer_active_calls 0"; fi'
        );
        await stub(
          join(bin, "docker"),
          `event=""
args="$*"
case "$args" in
  *'psql '*) echo t ;;
  *'node -p '*) echo "$SUPPORTED" ;;
  *' pull --ignore-buildable') event=pull ;;
  *' build api '*) event=build ;;
  *'apps/api/dist/deployment-drain-cli.js '*) event="\${args#*deployment-drain-cli.js }" ;;
  *'coordination-cutover-cli.js check-drained') event=legacy-check ;;
  *' up -d --wait postgres freeswitch') event=replace ;;
esac
if [[ -n "$event" ]]; then
  echo "$event" >> "$TRACE"
  [[ "$FAIL" != "$event" ]]
fi`
        );
        const env = {
          PATH: `${bin}:${process.env.PATH}`,
          TRACE: trace,
          FAIL: failure,
          SUPPORTED: String(supported),
          ENV_FILE: join(directory, ".env")
        };
        const result = spawnSync("bash", [join(scripts, "deploy.sh")], {
          cwd: directory,
          env,
          encoding: "utf8",
          timeout: 5000
        });
        assert.equal(result.status, failure ? 1 : 0, result.stderr || result.stdout);
        const events = (await readFile(trace, "utf8")).trim().split("\n");
        const savedState = await readFile(state, "utf8");
        assert.match(savedState, new RegExp(`DEPLOYMENT_STATUS=${expectedState}`));
        assert.match(
          savedState,
          new RegExp(`CURRENT_VERSION=${!failure || failure === "open" ? target : current}`)
        );
        assert.equal(events.includes("open"), reopens);
        if (supported) {
          assert.ok(events.indexOf("build") < events.indexOf("close"));
          assert.ok(events.indexOf("close") < events.indexOf("wait-drained 300"));
        } else {
          assert.equal(events.filter((event) => event === "legacy-check").length, 2);
          assert.ok(!events.includes("close"));
        }
        if (!failure && supported) {
          assert.ok(events.indexOf("wait-drained 300") < events.indexOf("backup.sh"));
          assert.ok(events.indexOf("backup.sh") < events.indexOf("wait-drained 15"));
          assert.ok(events.indexOf("wait-drained 15") < events.indexOf("replace"));
          assert.ok(events.indexOf("smoke-web.sh") < events.indexOf("wait-ready"));
          assert.ok(events.indexOf("wait-ready") < events.indexOf("open"));
        }
        if (failure === "wait-drained 300" || failure === "backup.sh") {
          assert.ok(!events.includes("replace"));
          assert.equal(events.at(-1), "open");
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});
