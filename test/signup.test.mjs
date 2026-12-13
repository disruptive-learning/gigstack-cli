import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

async function run(t, replies, args = []) {
  const dir = mkdtempSync(join(tmpdir(), "signup-test-"));
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push({ path: req.url, headers: req.headers, body: JSON.parse(text) });
    const [status, body] = replies.shift() ?? [500, {}];
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = "http://127.0.0.1:" + server.address().port + "/v2";
  const child = spawn(process.execPath, ["dist/cli.mjs", "signup", "--json", "--base-url", api, ...args], {
    env: {
      ...process.env,
      GIGSTACK_CONFIG_DIR: dir,
      GIGSTACK_API_KEY: "existing-secret",
      GIGSTACK_SANDBOX_ORIGIN: "https://verify.example.test",
    },
  });
  let out = "",
    err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const status = await new Promise((resolve) => child.on("close", resolve));
  return { out, err, calls, status, file: join(dir, "credentials.json"), api };
}
const data = {
  team_id: "team_test",
  livemode: false,
  claim: { verified: true },
  api_key: { test: "sk_test_newsecret" },
};
test("signup waits for verification, exchanges the same proof and saves only a test profile", async (t) => {
  const { calls, out, err, file, status, api } = await run(t, [
    [428, { error: { code: "verification_required" } }],
    [201, { success: true, data }],
  ]);
  assert.equal(status, 0, err + out);
  assert.equal(calls.length, 2);
  const challenge = createHash("sha256").update(calls[0].body.verifier).digest("hex");
  for (const c of calls) {
    assert.equal(c.path, "/v2/auth/sandbox");
    assert.equal(c.headers["idempotency-key"], challenge);
    assert.equal(c.headers.authorization, undefined);
    assert.equal(c.body.verifier, calls[0].body.verifier);
  }
  assert.ok(err.includes("https://verify.example.test/oauth/sandbox#" + challenge));
  for (const s of [calls[0].body.verifier, "existing-secret", data.api_key.test])
    assert.ok(!(err + out).includes(s));
  assert.deepEqual(JSON.parse(out), { profile: "sandbox", team_id: "team_test", mode: "test" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file)).profiles.sandbox, {
    apiKey: data.api_key.test,
    environment: "test",
    baseUrl: api,
  });
});
for (const [name, reply] of Object.entries({
  wrongTeam: [
    201,
    {
      success: true,
      data: {
        ...data,
        api_key: {
          test:
            "test." +
            Buffer.from(
              JSON.stringify({ key_id: "sk_test_x", team: "team_other", livemode: false }),
            ).toString("base64url") +
            ".signature",
        },
      },
    },
  ],
  live: [201, { success: true, data: { ...data, livemode: true } }],
  unverified: [201, { success: true, data: { ...data, claim: {} } }],
  existing: [409, { error: { code: "email_already_exists" } }],
  redirect: [302, {}],
  replay: [200, { success: true, data }],
}))
  test("signup rejects " + name, async (t) => {
    const { status, file, err, out } = await run(t, [reply]);
    assert.equal(status, 1);
    assert.ok(!existsSync(file));
    assert.ok(!(err + out).includes(data.api_key.test));
  });
