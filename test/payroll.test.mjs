import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/cli.mjs", import.meta.url).pathname;
// Synthetic test-mode key: never a real credential.
const token = `fixture.${Buffer.from(JSON.stringify({ livemode: false })).toString("base64url")}.synthetic`;

// Fictitious worker: SAT generic test RFCs, made-up CURP/NSS.
const receiptInput = {
  employee: {
    regime: "02",
    hire_date: "2024-01-15",
    daily_salary: 600,
    risk_premium_pct: 0.54355,
    risk_class: "1",
    rfc: "XAXX010101000",
    name: "TRABAJADOR FICTICIO DE PRUEBA",
    fiscal_zip: "76000",
    curp: "XEXX010101HNEXXXA4",
    nss: "00000000000",
    employee_number: "E-001",
    state: "QUE",
  },
  employer: { registro_patronal: "A0000000000" },
  period: { periodicity: "quincenal", start: "2026-11-01", end: "2026-11-15", payment_date: "2026-11-15" },
};

const receipt = (over = {}) => ({
  id: "prn_test1",
  object: "payroll_receipt",
  livemode: false,
  status: "stamped",
  cfdi_status: "active",
  uuid: "00000000-0000-4000-8000-000000000101",
  series: "N",
  folio: 1,
  period: { periodicity: "quincenal", start: "2026-11-01", end: "2026-11-15", payment_date: "2026-11-15" },
  employee: { employee_number: "E-001", name: "TRABAJADOR FICTICIO DE PRUEBA", rfc: "XAXX01****000" },
  totals: { perceptions: 7800, deductions: 983.16, net: 6816.84 },
  replaces: null,
  replaced_by: null,
  cancellation: null,
  warnings: [],
  ...over,
});

async function fixture(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({ method: req.method, url: req.url, body: text ? JSON.parse(text) : undefined });
    const [status, response] = reply(requests.at(-1));
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(response));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  const run = (args, input, { json = true } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args, ...(json ? ["--json"] : [])], {
        env: {
          ...process.env,
          GIGSTACK_API_KEY: token,
          GIGSTACK_API_BASE_URL: `http://127.0.0.1:${server.address().port}/v2`,
          GIGSTACK_TEAM: "t",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    });
  return { requests, run };
}

test("payroll calculate posts the body unchanged and returns the engine result", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: { object: "payroll_calculation", livemode: false, calculation: { totals: { net: 6816.84 } }, validation: { valid: true, findings: [] } } }]);
  const result = await f.run(["payroll", "calculate", "--stdin"], receiptInput);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.requests[0].method, "POST");
  assert.ok(f.requests[0].url.startsWith("/v2/payroll/receipts/calculate"));
  assert.deepEqual(f.requests[0].body, receiptInput);
  const out = JSON.parse(result.stdout);
  assert.equal(out.calculation.totals.net, 6816.84);
  assert.equal(out.validation.valid, true);
});

test("payroll calculate reads the body from --file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "payroll-"));
  const path = join(dir, "recibo.json");
  writeFileSync(path, JSON.stringify(receiptInput));
  const f = await fixture(t, () => [200, { success: true, data: { validation: { valid: true, findings: [] } } }]);
  const result = await f.run(["payroll", "calculate", "--file", path]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.requests[0].body, receiptInput);
});

test("payroll stamp requires --yes outside a TTY and sends nothing without it", async (t) => {
  const f = await fixture(t, () => [201, { success: true, data: receipt() }]);
  const result = await f.run(["payroll", "stamp", "--stdin"], receiptInput);
  assert.notEqual(result.code, 0);
  assert.equal(f.requests.length, 0);
  assert.match(JSON.parse(result.stdout).error.message, /--yes/);
});

test("payroll stamp passes idempotency_key in the body and reports a replay", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: receipt({ replayed: true }) }]);
  const result = await f.run(["payroll", "stamp", "--stdin", "--idempotency-key", "nomina-2026-11-q1-E001", "--yes"], receiptInput);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.requests[0].method, "POST");
  assert.equal(new URL(f.requests[0].url, "http://x").pathname, "/v2/payroll/receipts");
  assert.equal(f.requests[0].body.idempotency_key, "nomina-2026-11-q1-E001");
  assert.equal(f.requests[0].body.employee.rfc, "XAXX010101000");
  const out = JSON.parse(result.stdout);
  assert.equal(out.id, "prn_test1");
  assert.equal(out.replayed, true);
});

test("payroll stamp refuses an --idempotency-key that contradicts the body", async (t) => {
  const f = await fixture(t, () => [201, { success: true, data: receipt() }]);
  const result = await f.run(["payroll", "stamp", "--stdin", "--idempotency-key", "key-a-12345", "--yes"], { ...receiptInput, idempotency_key: "key-b-12345" });
  assert.notEqual(result.code, 0);
  assert.equal(f.requests.length, 0);
});

test("payroll stamp surfaces payroll_validation_failed with its findings", async (t) => {
  const findings = [{ severity: "error", rule: "NOM8", path: "payroll.receptor.rfc", message: "the worker RFC must be a 13-character persona física RFC" }];
  const f = await fixture(t, () => [400, { success: false, error: { code: "payroll_validation_failed", message: "SAT pre-flight validation failed", details: { findings } } }]);
  const json = await f.run(["payroll", "stamp", "--stdin", "--yes"], receiptInput);
  assert.equal(json.code, 1);
  const err = JSON.parse(json.stdout).error;
  assert.equal(err.code, "payroll_validation_failed");
  assert.equal(err.status, 400);
  assert.deepEqual(err.details.findings, findings);
  assert.ok(err.hint);

  const human = await f.run(["payroll", "stamp", "--stdin", "--yes"], receiptInput, { json: false });
  assert.equal(human.code, 1);
  assert.match(human.stderr, /payroll_validation_failed/);
  assert.match(human.stderr, /NOM8 payroll\.receptor\.rfc: the worker RFC/);
});

test("payroll stamp surfaces a 409 payroll_receipt_exists with the existing id", async (t) => {
  const f = await fixture(t, () => [409, { success: false, error: { code: "payroll_receipt_exists", message: "A receipt already exists", details: { id: "prn_old" } } }]);
  const human = await f.run(["payroll", "stamp", "--stdin", "--yes"], receiptInput, { json: false });
  assert.equal(human.code, 1);
  assert.match(human.stderr, /409 payroll_receipt_exists/);
  assert.match(human.stderr, /id: prn_old/);
  assert.match(human.stderr, /payroll replace/);
});

test("payroll list sends the period and pagination and returns the envelope", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: [receipt()], has_more: true, next: "tok", total_results: 3 }]);
  const result = await f.run(["payroll", "list", "--period-start", "2026-11-01", "--period-end", "2026-11-15", "--limit", "1"]);
  assert.equal(result.code, 0, result.stderr);
  const url = new URL(f.requests[0].url, "http://x");
  assert.equal(url.pathname, "/v2/payroll/receipts");
  assert.equal(url.searchParams.get("period_start"), "2026-11-01");
  assert.equal(url.searchParams.get("period_end"), "2026-11-15");
  assert.equal(url.searchParams.get("limit"), "1");
  const out = JSON.parse(result.stdout);
  assert.equal(out.data[0].id, "prn_test1");
  assert.equal(out.has_more, true);
  assert.equal(out.next, "tok");
  assert.equal(out.total, 3);
});

test("payroll list refuses half a period without calling the API", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: [] }]);
  const result = await f.run(["payroll", "list", "--period-start", "2026-11-01"]);
  assert.notEqual(result.code, 0);
  assert.equal(f.requests.length, 0);
});

test("payroll get reads one receipt", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: receipt({ lines: { perceptions: [{ type: "001", concept: "Sueldo", taxed: 7800, exempt: 0 }], deductions: [], other_payments: [] } }) }]);
  const result = await f.run(["payroll", "get", "prn_test1"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(new URL(f.requests[0].url, "http://x").pathname, "/v2/payroll/receipts/prn_test1");
  assert.equal(JSON.parse(result.stdout).lines.perceptions[0].type, "001");
  const human = await f.run(["payroll", "get", "prn_test1"], undefined, { json: false });
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Sueldo/);
});

test("payroll get rejects an id that would change the path", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: receipt() }]);
  const result = await f.run(["payroll", "get", "../teams"]);
  assert.notEqual(result.code, 0);
  assert.equal(f.requests.length, 0);
});

test("payroll files writes the decoded file to --output without overwriting", async (t) => {
  const xml = '<?xml version="1.0"?><cfdi:Comprobante TipoDeComprobante="N"/>';
  const f = await fixture(t, () => [200, { success: true, data: { files: [{ content: Buffer.from(xml).toString("base64"), filename: "x.xml", type: "application/xml", encoding: "base64" }] } }]);
  const dir = mkdtempSync(join(tmpdir(), "payroll-"));
  const out = join(dir, "recibo.xml");
  const result = await f.run(["payroll", "files", "prn_test1", "--type", "xml", "--output", out]);
  assert.equal(result.code, 0, result.stderr);
  const url = new URL(f.requests[0].url, "http://x");
  assert.equal(url.pathname, "/v2/payroll/receipts/prn_test1/files");
  assert.equal(url.searchParams.get("type"), "xml");
  assert.equal(readFileSync(out, "utf8"), xml);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(JSON.parse(result.stdout).output, out);

  const again = await f.run(["payroll", "files", "prn_test1", "--type", "xml", "--output", out]);
  assert.notEqual(again.code, 0);
  assert.match(JSON.parse(again.stdout).error.message, /no se sobrescribe/);
});

test("payroll files requests the PDF and refuses an unknown type", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: { files: [{ content: Buffer.from("%PDF-1.4").toString("base64"), filename: "x.pdf", type: "application/pdf", encoding: "base64" }] } }]);
  const dir = mkdtempSync(join(tmpdir(), "payroll-"));
  const out = join(dir, "recibo.pdf");
  const result = await f.run(["payroll", "files", "prn_test1", "--type", "pdf", "-o", out]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(new URL(f.requests[0].url, "http://x").searchParams.get("type"), "pdf");
  assert.equal(readFileSync(out, "utf8"), "%PDF-1.4");
  const bad = await f.run(["payroll", "files", "prn_test1", "--type", "zip"]);
  assert.notEqual(bad.code, 0);
  assert.equal(f.requests.length, 1);
});

test("payroll cancel requires --yes and a valid motive before calling the API", async (t) => {
  const f = await fixture(t, () => [200, { success: true, data: receipt() }]);
  const noYes = await f.run(["payroll", "cancel", "prn_test1", "--motive", "02"]);
  assert.notEqual(noYes.code, 0);
  const badMotive = await f.run(["payroll", "cancel", "prn_test1", "--motive", "04", "--yes"]);
  assert.notEqual(badMotive.code, 0);
  assert.match(JSON.parse(badMotive.stdout).error.message, /01, 02 o 03/);
  const subWith02 = await f.run(["payroll", "cancel", "prn_test1", "--motive", "02", "--substitution-uuid", "00000000-0000-4000-8000-000000000102", "--yes"]);
  assert.notEqual(subWith02.code, 0);
  assert.equal(f.requests.length, 0);
});

test("payroll cancel posts the motive and substitution uuid", async (t) => {
  const cancelled = receipt({ cfdi_status: "cancelled", cancellation: { status: "accepted", motive: "01", substitution_uuid: "00000000-0000-4000-8000-000000000102", sat_code: "201" }, replayed: false });
  const f = await fixture(t, () => [200, { success: true, data: cancelled }]);
  const result = await f.run(["payroll", "cancel", "prn_test1", "--motive", "01", "--substitution-uuid", "00000000-0000-4000-8000-000000000102", "--yes"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.requests[0].method, "POST");
  assert.equal(new URL(f.requests[0].url, "http://x").pathname, "/v2/payroll/receipts/prn_test1/cancel");
  assert.deepEqual(f.requests[0].body, { motive: "01", substitution_uuid: "00000000-0000-4000-8000-000000000102" });
  assert.equal(JSON.parse(result.stdout).cfdi_status, "cancelled");
});

test("payroll cancel surfaces payroll_cancellation_rejected with the SAT code", async (t) => {
  const f = await fixture(t, () => [422, { success: false, error: { code: "payroll_cancellation_rejected", message: "The SAT refused the cancellation", details: { sat_code: "205" } } }]);
  const result = await f.run(["payroll", "cancel", "prn_test1", "--motive", "02", "--yes"]);
  assert.equal(result.code, 1);
  const err = JSON.parse(result.stdout).error;
  assert.equal(err.code, "payroll_cancellation_rejected");
  assert.equal(err.details.sat_code, "205");
});

test("payroll replace requires --yes and posts the corrected body", async (t) => {
  const replaced = receipt({
    id: "prn_test2",
    uuid: "00000000-0000-4000-8000-000000000102",
    replaces: { id: "prn_test1", uuid: "00000000-0000-4000-8000-000000000101" },
    replayed: false,
    replaced_receipt: { id: "prn_test1", cfdi_status: "cancelled", cancellation: { status: "accepted", motive: "01" }, cancellation_error: null },
  });
  const f = await fixture(t, () => [201, { success: true, data: replaced }]);
  const noYes = await f.run(["payroll", "replace", "prn_test1", "--stdin"], receiptInput);
  assert.notEqual(noYes.code, 0);
  assert.equal(f.requests.length, 0);
  const result = await f.run(["payroll", "replace", "prn_test1", "--stdin", "--idempotency-key", "fix-2026-11-q1-E001", "--yes"], receiptInput);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(new URL(f.requests[0].url, "http://x").pathname, "/v2/payroll/receipts/prn_test1/replace");
  assert.equal(f.requests[0].body.idempotency_key, "fix-2026-11-q1-E001");
  const out = JSON.parse(result.stdout);
  assert.equal(out.id, "prn_test2");
  assert.equal(out.replaced_receipt.cfdi_status, "cancelled");
});

test("payroll replace warns when the original could not be cancelled", async (t) => {
  const partial = receipt({
    id: "prn_test2",
    replaced_receipt: { id: "prn_test1", cfdi_status: "active", cancellation: null, cancellation_error: { code: "payroll_cancellation_failed", message: "Could not send" } },
  });
  const f = await fixture(t, () => [201, { success: true, data: partial }]);
  const result = await f.run(["payroll", "replace", "prn_test1", "--stdin", "--yes"], receiptInput, { json: false });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /sigue vigente/);
  assert.match(result.stderr, /payroll cancel prn_test1 --motive 01/);
});

test("payroll calculate shows failed SAT pre-flight findings in human mode", async (t) => {
  const findings = [{ severity: "error", rule: "NOM8", path: "payroll.receptor.rfc", message: "the worker RFC must be a 13-character persona física RFC" }];
  const f = await fixture(t, () => [200, { success: true, data: { calculation: { totals: { net: 6816.84 }, warnings: [{ code: "isn_rate_options", message: "general rate used" }] }, validation: { valid: false, findings } } }]);
  const result = await f.run(["payroll", "calculate", "--stdin"], receiptInput, { json: false });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /6,816\.84/);
  assert.match(result.stdout, /isn_rate_options/);
  assert.match(result.stdout, /no se puede timbrar/);
  assert.match(result.stderr, /NOM8 payroll\.receptor\.rfc/);
});

// ---- Incident flags (calculate, stamp, replace) ----

const calc = (f, args, input = receiptInput, opts) => f.run(["payroll", "calculate", "--stdin", ...args], input, opts);
const okCalc = () => [200, { success: true, data: { validation: { valid: true, findings: [] } } }];

test("payroll calculate maps the absence flags to incidents, including absence_baja_effective_date", async (t) => {
  const f = await fixture(t, okCalc);
  const result = await calc(f, [
    "--faltas", "2026-11-03,2026-11-04,2026-11-05,2026-11-06,2026-11-07,2026-11-08,2026-11-09,2026-11-10",
    "--faltas-run-before-period", "2",
    "--imss-absences-earlier-in-month", "1",
    "--absence-baja-filed",
    "--absence-baja-effective-date", "2026-11-08",
  ]);
  assert.equal(result.code, 0, result.stderr);
  const body = f.requests[0].body;
  assert.deepEqual(body.incidents, {
    faltas: ["2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"],
    faltas_run_before_period: 2,
    imss_absences_earlier_in_month: 1,
    absence_baja_filed: true,
    absence_baja_effective_date: "2026-11-08",
  });
  // The rest of the body is untouched.
  assert.deepEqual(body.employee, receiptInput.employee);
  assert.deepEqual(body.period, receiptInput.period);
});

test("payroll calculate maps vacation, variable pay, incapacidades, overtime and worked days", async (t) => {
  const f = await fixture(t, okCalc);
  const result = await calc(f, [
    "--faltas", "2",
    "--vacation-days", "3", "--vacation-prima-days", "3", "--vacation-label", "Vacaciones noviembre",
    "--prima-vacacional-exempt-used-ytd", "100",
    "--commission", "1500.50:Comisión: ventas noviembre",
    "--bonus", "800",
    "--incapacidad", "02:2026-11-10,2026-11-11:ABC-123",
    "--incapacidad", "01:2",
    "--overtime", "2026-11-02:3", "--overtime", "2026-11-03:2", "--overtime-hours-per-day", "8",
    "--sundays-worked", "2026-11-08", "--prima-dominical-pct", "30",
    "--rest-days-worked", "2026-11-15",
    "--holidays-worked", "2026-11-16",
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.requests[0].body.incidents, {
    faltas: 2,
    vacation: { days: 3, prima_days: 3, label: "Vacaciones noviembre" },
    prima_vacacional_exempt_used_ytd: 100,
    variable_pay: [
      { kind: "commission", amount: 1500.5, concept: "Comisión: ventas noviembre" },
      { kind: "bonus", amount: 800 },
    ],
    incapacidades: [
      { type: "02", days: ["2026-11-10", "2026-11-11"], imss_folio: "ABC-123" },
      { type: "01", days: 2 },
    ],
    overtime: { days: [{ date: "2026-11-02", hours: 3 }, { date: "2026-11-03", hours: 2 }], hours_per_day: 8 },
    prima_dominical: { sundays: ["2026-11-08"], pct: 30 },
    rest_days_worked: ["2026-11-15"],
    holidays_worked: ["2026-11-16"],
  });
});

test("payroll calculate maps --asimilado-amount", async (t) => {
  const f = await fixture(t, okCalc);
  const input = { ...receiptInput, employee: { ...receiptInput.employee, regime: "09" } };
  const result = await calc(f, ["--asimilado-amount", "10000"], input);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.requests[0].body.incidents, { asimilado_amount: 10000 });
});

test("payroll calculate merges --incidents (inline and @file) with the body's incidents", async (t) => {
  const f = await fixture(t, okCalc);
  const input = { ...receiptInput, incidents: { faltas: 1 } };
  const inline = await calc(f, ["--incidents", '{"overtime":{"weeks":[{"days":4,"hours":12}]}}', "--absence-baja-filed"], input);
  assert.equal(inline.code, 0, inline.stderr);
  assert.deepEqual(f.requests[0].body.incidents, { faltas: 1, overtime: { weeks: [{ days: 4, hours: 12 }] }, absence_baja_filed: true });

  const dir = mkdtempSync(join(tmpdir(), "payroll-"));
  const path = join(dir, "incidencias.json");
  writeFileSync(path, JSON.stringify({ absence_baja_filed: true, absence_baja_effective_date: "2026-11-08" }));
  const fromFile = await calc(f, ["--incidents", `@${path}`, "--faltas", "1"], input);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.deepEqual(f.requests[1].body.incidents, { faltas: 1, absence_baja_filed: true, absence_baja_effective_date: "2026-11-08" });
});

test("payroll calculate accepts the effective date when the body already files the baja", async (t) => {
  const f = await fixture(t, okCalc);
  const input = { ...receiptInput, incidents: { faltas: 10, absence_baja_filed: true } };
  const result = await calc(f, ["--absence-baja-effective-date", "2026-11-08"], input);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.requests[0].body.incidents, { faltas: 10, absence_baja_filed: true, absence_baja_effective_date: "2026-11-08" });
});

test("payroll calculate without incident flags sends the body exactly as read", async (t) => {
  const f = await fixture(t, okCalc);
  const input = { ...receiptInput, incidents: { absence_baja_filed: true, absence_baja_effective_date: "2026-11-08", faltas: 10 } };
  const result = await calc(f, [], input);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.requests[0].body, input);
});

test("payroll incident flags are validated before calling the API", async (t) => {
  const f = await fixture(t, okCalc);
  const cases = [
    [["--absence-baja-effective-date", "2026-11-08"], /requiere --absence-baja-filed/],
    [["--absence-baja-filed", "--absence-baja-effective-date", "2026-11-31"], /fecha YYYY-MM-DD válida/],
    [["--absence-baja-filed", "--absence-baja-effective-date", "08/11/2026"], /fecha YYYY-MM-DD válida/],
    [["--faltas", "2026-02-30"], /no es una fecha/],
    [["--faltas", "-1"], /no es una fecha/],
    [["--faltas-run-before-period", "1.5"], /entero/],
    [["--faltas-run-before-period", "367"], /máximo 366/],
    [["--vacation-prima-days", "3"], /requieren --vacation-days/],
    [["--commission", "0"], /al menos 0.01/],
    [["--bonus", "abc"], /número/],
    [["--incapacidad", "05:2"], /01, 02, 03 o 04/],
    [["--incapacidad", "02"], /tipo:días/],
    [["--incapacidad", "02:2:folio con espacios"], /folio IMSS/],
    [["--overtime", "2026-11-02"], /fecha:horas/],
    [["--overtime", "2026-11-02:1.5"], /entero/],
    [["--overtime-hours-per-day", "9"], /máximo 8/],
    [["--prima-dominical-pct", "30"], /requiere --sundays-worked/],
    [["--sundays-worked", "2026-11-08", "--prima-dominical-pct", "10"], /al menos 25/],
    [["--incidents", "[1]"], /objeto JSON/],
    [["--incidents", "{nope"], /JSON inválido/],
    [["--incidents", "@/nonexistent/incidencias.json"], /no se pudo leer/],
    [["--incidents", '{"absence_baja_effective_date":"2026-11-08"}'], /requiere --absence-baja-filed/],
  ];
  for (const [args, message] of cases) {
    const result = await calc(f, args);
    assert.notEqual(result.code, 0, `${args.join(" ")} should fail`);
    assert.match(JSON.parse(result.stdout).error.message, message, args.join(" "));
  }
  // A filed:false body with an effective-date flag is refused too.
  const contradicted = await calc(f, ["--absence-baja-effective-date", "2026-11-08"], { ...receiptInput, incidents: { absence_baja_filed: false } });
  assert.notEqual(contradicted.code, 0);
  assert.equal(f.requests.length, 0);
});

test("payroll incident flags refuse to contradict the JSON body", async (t) => {
  const f = await fixture(t, okCalc);
  const input = { ...receiptInput, incidents: { faltas: 1, vacation: { days: 2 } } };
  const faltas = await calc(f, ["--faltas", "2"], input);
  assert.notEqual(faltas.code, 0);
  assert.match(JSON.parse(faltas.stdout).error.message, /incidents\.faltas ya viene en el JSON/);
  const vacation = await calc(f, ["--vacation-days", "3"], input);
  assert.notEqual(vacation.code, 0);
  assert.match(JSON.parse(vacation.stdout).error.message, /incidents\.vacation\.days/);
  const viaIncidents = await calc(f, ["--incidents", '{"faltas":5}'], input);
  assert.notEqual(viaIncidents.code, 0);
  assert.equal(f.requests.length, 0);
  // The same value is not a contradiction.
  const same = await calc(f, ["--faltas", "1", "--vacation-prima-days", "2"], input);
  assert.equal(same.code, 0, same.stderr);
  assert.deepEqual(f.requests[0].body.incidents, { faltas: 1, vacation: { days: 2, prima_days: 2 } });
});

test("payroll stamp and replace send the incident flags with the idempotency key", async (t) => {
  const f = await fixture(t, () => [201, { success: true, data: receipt() }]);
  const stamp = await f.run(["payroll", "stamp", "--stdin", "--faltas", "1", "--commission", "500", "--idempotency-key", "nomina-2026-11-q1-E001", "--yes"], receiptInput);
  assert.equal(stamp.code, 0, stamp.stderr);
  assert.equal(new URL(f.requests[0].url, "http://x").pathname, "/v2/payroll/receipts");
  assert.deepEqual(f.requests[0].body.incidents, { faltas: 1, variable_pay: [{ kind: "commission", amount: 500 }] });
  assert.equal(f.requests[0].body.idempotency_key, "nomina-2026-11-q1-E001");

  const replace = await f.run(["payroll", "replace", "prn_test1", "--stdin", "--absence-baja-filed", "--absence-baja-effective-date", "2026-11-08", "--yes"], receiptInput);
  assert.equal(replace.code, 0, replace.stderr);
  assert.equal(new URL(f.requests[1].url, "http://x").pathname, "/v2/payroll/receipts/prn_test1/replace");
  assert.deepEqual(f.requests[1].body.incidents, { absence_baja_filed: true, absence_baja_effective_date: "2026-11-08" });

  // An invalid flag on stamp is refused before the confirmation and the API call.
  const bad = await f.run(["payroll", "stamp", "--stdin", "--absence-baja-effective-date", "2026-11-08", "--yes"], receiptInput);
  assert.notEqual(bad.code, 0);
  assert.equal(f.requests.length, 2);
});

test("completions offer the payroll incident flags and match the command's options", async (t) => {
  const f = await fixture(t, okCalc);
  const help = await f.run(["payroll", "stamp", "--help"], undefined, { json: false });
  const helpFlags = new Set([...help.stdout.matchAll(/(--[a-z][a-z-]+)/g)].map((m) => m[1]).filter((fl) => fl !== "--help"));
  for (const shell of ["bash", "zsh", "fish"]) {
    const out = await f.run(["completions", shell], undefined, { json: false });
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /absence-baja-effective-date/, shell);
  }
  const bash = (await f.run(["completions", "bash"], undefined, { json: false })).stdout;
  const line = bash.split("\n").find((l) => l.includes('"payroll stamp")'));
  const completed = new Set(line.match(/--[a-z][a-z-]+/g));
  for (const flag of helpFlags) assert.ok(completed.has(flag), `completion is missing ${flag}`);
  for (const flag of completed) assert.ok(helpFlags.has(flag), `completion offers unknown ${flag}`);
});
