import { Command } from "commander";
import { writeFile } from "node:fs/promises";
import pc from "picocolors";
import { api, ApiError } from "../api.js";
import { credentialMode } from "../credential-mode.js";
import { readJsonInput, requireConfirmation, segment, withJsonInput } from "../input.js";
import { error, formatMoney, isJsonMode, printJson, printKeyValue, printListJson, printTable, sanitizeTerminal, spin, success, warn } from "../output.js";
import { printPaginationHint } from "../list-opts.js";
import { applyIncidentOptions, withIncidentOptions } from "../payroll-incidents.js";

/**
 * CFDI de nómina 1.2 over /v2/payroll. The API key's mode (test or live) decides
 * whether stamping and cancelling are real: a live key issues fiscally binding CFDIs.
 */

const FILE_TYPES = ["xml", "pdf", "acuse"] as const;
const CANCEL_MOTIVES = ["01", "02", "03"] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const receiptPath = (id: string) => `/payroll/receipts/${segment(id)}`;

/** "LIVE (real, fiscally binding)" or "test", read from the credential; the API still decides. */
function modeLabel(): string {
  try {
    return credentialMode() ? "LIVE (CFDI real con validez fiscal)" : "test (sin validez fiscal)";
  } catch {
    return "del API key (no declarado; si es live, el CFDI es real)";
  }
}

/** Adds `idempotency_key` to the body; refuses a flag that contradicts the body. */
function withIdempotencyKey(body: Record<string, any>, key: string | undefined): Record<string, any> {
  if (key === undefined) return body;
  if (!key.trim() || key.length > 255) throw new Error("--idempotency-key debe tener entre 1 y 255 caracteres");
  if (body.idempotency_key !== undefined && body.idempotency_key !== null && body.idempotency_key !== key) {
    throw new Error("--idempotency-key no coincide con idempotency_key del JSON");
  }
  return { ...body, idempotency_key: key };
}

type Finding = { severity?: string; rule?: string; path?: string; message?: string };

function findingLine(f: Finding): string {
  return `[${f.severity ?? "error"}] ${f.rule ?? "?"} ${f.path ?? ""}: ${f.message ?? ""}`.replace(/\s+:/, ":");
}

/** One-line hints for the payroll error codes whose next step is not obvious from the message. */
const HINTS: Record<string, string> = {
  payroll_validation_failed: "Corrige los campos indicados; usa `gigstack payroll calculate` hasta que validation.valid sea true. No se timbró nada.",
  payroll_receipt_exists: "Ya hay un recibo timbrado para ese trabajador y periodo. Para corregirlo usa `gigstack payroll replace <id>`.",
  payroll_stamp_outcome_unknown: "Se perdió la respuesta del PAC. Repite exactamente el mismo cuerpo (no lo cambies): reenvía el mismo XML y folio.",
  payroll_receipt_needs_review: "Una respuesta anterior del PAC se perdió. Repite exactamente el cuerpo original.",
  payroll_receipt_in_progress: "Otra solicitud está timbrando este recibo. Repite el mismo cuerpo en unos minutos.",
  payroll_pac_unavailable: "El PAC no respondió y no se timbró nada. Intenta más tarde.",
  payroll_receipt_already_replaced: "Ese recibo ya fue sustituido. Para corregir de nuevo, sustituye el recibo indicado en details.replaced_by.",
  payroll_cancellation_rejected: "El SAT o el PAC rechazó la cancelación (details.sat_code). El recibo sigue vigente.",
  payroll_cancellation_failed: "No se pudo enviar la cancelación. El recibo sigue vigente; repite la misma solicitud.",
  payroll_unsupported: "El motor aún no calcula este caso. No lo timbres por este API.",
  test_stamp_limit: "Se alcanzó el límite diario de timbres de prueba. Intenta mañana.",
};

/**
 * Prints a payroll failure with its API code, details (SAT pre-flight findings, ids)
 * and a next step. In --json mode the details are kept intact for agents.
 */
function payrollError(e: unknown): void {
  if (!(e instanceof ApiError)) return error(e);
  const errObj = e.body?.error ?? {};
  const code = e.code;
  const details = errObj.details;
  const message = typeof errObj.message === "string" ? errObj.message : e.message;
  const findings: Finding[] = Array.isArray(details?.findings) ? details.findings : [];
  const hint = code ? HINTS[code] : undefined;
  if (isJsonMode()) {
    process.exitCode = 1;
    printJson({ error: { message, status: e.status, ...(code ? { code } : {}), ...(details !== undefined ? { details } : {}), ...(hint ? { hint } : {}) } });
    return;
  }
  error(`${message}${code ? ` (${e.status} ${code})` : ""}`);
  for (const f of findings) console.error(pc.dim(`  ${sanitizeTerminal(findingLine(f))}`));
  if (details && typeof details === "object" && !Array.isArray(details)) {
    for (const [k, v] of Object.entries(details)) {
      if (k === "findings") continue;
      console.error(pc.dim(`  ${sanitizeTerminal(k)}: ${sanitizeTerminal(typeof v === "object" ? JSON.stringify(v) : v)}`));
    }
  } else if (Array.isArray(details)) {
    for (const d of details) console.error(pc.dim(`  ${sanitizeTerminal(typeof d === "object" ? JSON.stringify(d) : d)}`));
  }
  if (hint) console.error(pc.yellow(`  ${sanitizeTerminal(hint)}`));
}

function receiptSummary(r: any): Record<string, any> {
  return {
    ID: r?.id ?? "—",
    Status: r?.status ?? "—",
    "CFDI status": r?.cfdi_status ?? "—",
    UUID: r?.uuid ?? "—",
    "Serie/folio": [r?.series, r?.folio].filter(Boolean).join("-") || "—",
    Modo: r?.livemode === true ? "live" : r?.livemode === false ? "test" : "—",
    Trabajador: r?.employee ? `${r.employee.name ?? "—"} (${r.employee.employee_number ?? "—"})` : "—",
    Periodo: r?.period ? `${r.period.start ?? "—"} → ${r.period.end ?? "—"} (pago ${r.period.payment_date ?? "—"})` : "—",
    Percepciones: formatMoney(r?.totals?.perceptions),
    Deducciones: formatMoney(r?.totals?.deductions),
    Neto: formatMoney(r?.totals?.net),
  };
}

function printWarnings(warnings: any) {
  if (!Array.isArray(warnings)) return;
  for (const w of warnings) warn(`${w?.code ?? "warning"}: ${w?.message ?? ""}`);
}

export function registerPayrollCommands(program: Command) {
  const payroll = program
    .command("payroll")
    .description("Recibos de nómina (CFDI de nómina 1.2). El modo del API key (test/live) decide si el timbre es real");

  withIncidentOptions(withJsonInput(
    payroll
      .command("calculate")
      .description("Calcular un recibo (percepciones, deducciones, ISR, IMSS) y la pre-validación SAT; no guarda ni timbra"),
  ))
    .option("--team <id>", "Team ID")
    .action(async (opts) => {
      try {
        const body = applyIncidentOptions(await readJsonInput(opts), opts);
        const res = await spin("Calculando nómina…", () => api("POST", "/payroll/receipts/calculate", { body, team: opts.team }));
        const data = res.data ?? {};
        if (isJsonMode()) return printJson(data);
        const t = data.calculation?.totals ?? {};
        printKeyValue({
          Percepciones: formatMoney(t.totalPerceptions),
          Gravado: formatMoney(t.totalTaxed),
          Exento: formatMoney(t.totalExempt),
          "Impuestos retenidos": formatMoney(t.totalTaxesWithheld),
          "Otras deducciones": formatMoney(t.totalOtherDeductions),
          "Otros pagos": formatMoney(t.totalOtherPayments),
          Neto: formatMoney(t.net),
          "Costo patronal": formatMoney(data.calculation?.employerCosts?.total),
        });
        printWarnings(data.calculation?.warnings);
        const v = data.validation ?? {};
        if (v.valid === true) success("Pre-validación SAT: válido");
        else {
          warn("Pre-validación SAT: con errores; así no se puede timbrar");
          for (const f of Array.isArray(v.findings) ? v.findings : []) console.error(pc.dim(`  ${sanitizeTerminal(findingLine(f))}`));
        }
        console.log(pc.dim("  Detalle completo (líneas y trazas): agrega --json"));
      } catch (e) { payrollError(e); }
    });

  withIncidentOptions(withJsonInput(
    payroll
      .command("stamp")
      .description("Calcular, validar y timbrar un recibo de nómina (irreversible con un API key live)"),
  ))
    .option("--idempotency-key <key>", "Clave de idempotencia (se envía como idempotency_key)")
    .option("-y, --yes", "Confirmar el timbrado (requerido en modo no interactivo)")
    .option("--team <id>", "Team ID")
    .action(async (opts) => {
      try {
        const body = withIdempotencyKey(applyIncidentOptions(await readJsonInput(opts), opts), opts.idempotencyKey);
        await requireConfirmation(opts.yes, `¿Timbrar este recibo de nómina en modo ${modeLabel()}? Un CFDI live es irreversible y se cobra como documento.`);
        const res = await spin("Timbrando recibo de nómina…", () => api("POST", "/payroll/receipts", { body, team: opts.team, sideEffect: true }));
        const r = res.data ?? {};
        if (isJsonMode()) return printJson(r);
        success(r.replayed ? `Recibo ya timbrado (reenvío idéntico, sin segundo timbre): ${r.id}` : `Recibo de nómina timbrado: ${r.id}`);
        printKeyValue(receiptSummary(r));
        printWarnings(r.warnings);
      } catch (e) { payrollError(e); }
    });

  payroll
    .command("list")
    .description("Listar recibos de nómina del modo del API key (RFC enmascarado, sin líneas)")
    .option("--period-start <date>", "Inicio del periodo (YYYY-MM-DD); requiere --period-end")
    .option("--period-end <date>", "Fin del periodo (YYYY-MM-DD); requiere --period-start")
    .option("-l, --limit <n>", "Límite de resultados (1-100)")
    .option("--next <token>", "Token de paginación (de respuesta anterior)")
    .option("--team <id>", "Team ID")
    .action(async (opts) => {
      try {
        if ((opts.periodStart === undefined) !== (opts.periodEnd === undefined)) throw new Error("Usa --period-start y --period-end juntos");
        if (opts.periodStart !== undefined && (!DATE.test(opts.periodStart) || !DATE.test(opts.periodEnd))) throw new Error("--period-start y --period-end deben ser YYYY-MM-DD");
        const query: Record<string, string> = {};
        if (opts.periodStart) { query.period_start = opts.periodStart; query.period_end = opts.periodEnd; }
        if (opts.limit !== undefined) query.limit = opts.limit;
        if (opts.next !== undefined) query.next = opts.next;
        const res = await spin("Cargando recibos de nómina…", () => api("GET", "/payroll/receipts", { query, team: opts.team }));
        const items = (res.data || []).filter((r: any) => r != null);
        if (isJsonMode()) return printListJson(res, items);
        printTable(
          items.map((r: any) => ({
            id: r.id ?? "—",
            trabajador: String(r.employee?.name ?? "—").slice(0, 25),
            rfc: r.employee?.rfc ?? "—",
            periodo: r.period ? `${r.period.start ?? "—"}→${r.period.end ?? "—"}` : "—",
            neto: formatMoney(r.totals?.net),
            status: r.status ?? "—",
            cfdi: r.cfdi_status ?? "—",
          })),
        );
        printPaginationHint(res);
      } catch (e) { payrollError(e); }
    });

  payroll
    .command("get <id>")
    .description("Ver un recibo de nómina con sus líneas (con --json, el recibo completo)")
    .option("--team <id>", "Team ID")
    .action(async (id, opts) => {
      try {
        const res = await spin("Cargando recibo…", () => api("GET", receiptPath(id), { team: opts.team }));
        const r = res.data ?? {};
        if (isJsonMode()) return printJson(r);
        printKeyValue(receiptSummary(r));
        const lines = r.lines ?? {};
        const rows = [
          ...(lines.perceptions ?? []).map((l: any) => ({ tipo: "percepción", clave: l.type ?? "—", concepto: l.concept ?? "—", importe: formatMoney((l.taxed ?? 0) + (l.exempt ?? 0)) })),
          ...(lines.deductions ?? []).map((l: any) => ({ tipo: "deducción", clave: l.type ?? "—", concepto: l.concept ?? "—", importe: formatMoney(l.amount) })),
          ...(lines.other_payments ?? []).map((l: any) => ({ tipo: "otro pago", clave: l.type ?? "—", concepto: l.concept ?? "—", importe: formatMoney(l.amount) })),
        ];
        if (rows.length) { console.log(""); printTable(rows); }
        if (r.replaces) console.log(pc.dim(`  Sustituye a: ${sanitizeTerminal(r.replaces.id)} (${sanitizeTerminal(r.replaces.uuid)})`));
        if (r.replaced_by) console.log(pc.dim(`  Sustituido por: ${sanitizeTerminal(r.replaced_by.id)} (${sanitizeTerminal(r.replaced_by.uuid)})`));
      } catch (e) { payrollError(e); }
    });

  payroll
    .command("files <id>")
    .description("Obtener el XML timbrado, el PDF o el acuse de cancelación de un recibo")
    .option("--type <type>", "xml, pdf o acuse", "xml")
    .option("-o, --output <path>", "Guardar el archivo en esta ruta (no sobrescribe; permisos 600)")
    .option("--team <id>", "Team ID")
    .action(async (id, opts) => {
      try {
        if (!(FILE_TYPES as readonly string[]).includes(opts.type)) throw new Error("--type debe ser xml, pdf o acuse");
        if (opts.type === "pdf" && !opts.output && !isJsonMode()) throw new Error("Usa --output <ruta> para guardar el PDF (o --json para el base64)");
        const res = await spin("Obteniendo archivo…", () => api("GET", `${receiptPath(id)}/files`, { query: { type: opts.type }, team: opts.team }));
        const file = (res.data?.files ?? [])[0];
        if (!file || typeof file.content !== "string") throw new Error("El API no devolvió el archivo");
        const buf = Buffer.from(file.content, "base64");
        if (opts.output) {
          try {
            await writeFile(opts.output, buf, { flag: "wx", mode: 0o600 });
          } catch (e: any) {
            if (e?.code === "EEXIST") throw new Error(`El archivo ya existe y no se sobrescribe: ${opts.output}`);
            throw e;
          }
          if (isJsonMode()) return printJson({ success: true, output: opts.output, bytes: buf.length, filename: file.filename ?? null, type: file.type ?? null });
          success(`Guardado: ${opts.output} (${buf.length} bytes)`);
          if (opts.type === "pdf") console.log(pc.dim("  El PDF muestra CURP y NSS: compártelo solo con el trabajador."));
          return;
        }
        if (isJsonMode()) return printJson(res.data);
        // XML to stdout, without control characters other than tab/newline.
        // eslint-disable-next-line no-control-regex
        process.stdout.write(buf.toString("utf8").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "") + "\n");
      } catch (e) { payrollError(e); }
    });

  payroll
    .command("cancel <id>")
    .description("Cancelar un recibo de nómina ante el SAT (irreversible con un API key live)")
    .requiredOption("--motive <code>", "Motivo SAT: 01 (con sustitución), 02 (errores sin sustitución), 03 (no se realizó el pago)")
    .option("--substitution-uuid <uuid>", "UUID del CFDI que sustituye (solo motivo 01; se omite si se sustituyó con `payroll replace`)")
    .option("-y, --yes", "Confirmar la cancelación (requerido en modo no interactivo)")
    .option("--team <id>", "Team ID")
    .action(async (id, opts) => {
      try {
        if (!(CANCEL_MOTIVES as readonly string[]).includes(opts.motive)) throw new Error("--motive debe ser 01, 02 o 03 (04 es solo para facturas globales)");
        if (opts.substitutionUuid !== undefined && opts.motive !== "01") throw new Error("--substitution-uuid solo aplica con motivo 01");
        const body: Record<string, string> = { motive: opts.motive };
        if (opts.substitutionUuid !== undefined) body.substitution_uuid = opts.substitutionUuid;
        await requireConfirmation(opts.yes, `¿Cancelar el recibo de nómina ${id} (motivo ${opts.motive}) en modo ${modeLabel()}? Esta acción es irreversible.`);
        const res = await spin("Cancelando recibo de nómina…", () => api("POST", `${receiptPath(id)}/cancel`, { body, team: opts.team, sideEffect: true }));
        const r = res.data ?? {};
        if (isJsonMode()) return printJson(r);
        if (r.cfdi_status === "cancelled") success(r.replayed ? `Recibo ${r.id} ya estaba cancelado (motivo ${opts.motive})` : `Recibo ${r.id} cancelado`);
        else if (r.cfdi_status === "cancellation_pending") warn(`Cancelación pendiente en el SAT para ${r.id}. Repite el mismo comando para consultar el estado.`);
        else warn(`Estado del CFDI: ${r.cfdi_status ?? "—"}`);
        const c = r.cancellation ?? {};
        printKeyValue({ Motivo: c.motive ?? "—", Estado: c.status ?? "—", "Código SAT": c.sat_code ?? "—", "UUID sustitución": c.substitution_uuid ?? "—" });
      } catch (e) { payrollError(e); }
    });

  withIncidentOptions(withJsonInput(
    payroll
      .command("replace <id>")
      .description("Corregir un recibo: timbra el recibo corregido (TipoRelacion 04) y cancela el original con motivo 01"),
  ))
    .option("--idempotency-key <key>", "Clave de idempotencia (se envía como idempotency_key)")
    .option("-y, --yes", "Confirmar la sustitución (requerido en modo no interactivo)")
    .option("--team <id>", "Team ID")
    .action(async (id, opts) => {
      try {
        const body = withIdempotencyKey(applyIncidentOptions(await readJsonInput(opts), opts), opts.idempotencyKey);
        await requireConfirmation(opts.yes, `¿Timbrar el recibo corregido y cancelar ${id} con motivo 01 en modo ${modeLabel()}? Ambas acciones son irreversibles.`);
        const res = await spin("Sustituyendo recibo de nómina…", () => api("POST", `${receiptPath(id)}/replace`, { body, team: opts.team, sideEffect: true }));
        const r = res.data ?? {};
        if (isJsonMode()) return printJson(r);
        success(r.replayed ? `Sustitución ya realizada (reenvío idéntico): ${r.id}` : `Recibo corregido timbrado: ${r.id}`);
        printKeyValue(receiptSummary(r));
        const orig = r.replaced_receipt ?? {};
        if (orig.cancellation_error) {
          warn(`El original ${orig.id ?? id} sigue vigente: ${orig.cancellation_error.code ?? ""} ${orig.cancellation_error.message ?? ""}`.trim());
          console.error(pc.yellow(`  Repite el mismo comando, o: gigstack payroll cancel ${sanitizeTerminal(orig.id ?? id)} --motive 01 --yes`));
        } else {
          console.log(pc.dim(`  Original ${sanitizeTerminal(orig.id ?? id)}: ${sanitizeTerminal(orig.cfdi_status ?? "—")}`));
        }
        printWarnings(r.warnings);
      } catch (e) { payrollError(e); }
    });

  payroll.addHelpText(
    "after",
    `
${pc.bold("Ejemplos:")}
  ${pc.dim("$")} gigstack payroll calculate --file recibo.json
  ${pc.dim("$")} gigstack payroll calculate --file recibo.json --faltas 2026-11-03,2026-11-04 --commission "1500:Comisión noviembre"
  ${pc.dim("$")} gigstack payroll calculate --file recibo.json --faltas 10 --absence-baja-filed --absence-baja-effective-date 2026-11-08
  ${pc.dim("$")} gigstack payroll calculate --file recibo.json --incapacidad 02:2026-11-10,2026-11-11 --incidents @incidencias.json
  ${pc.dim("$")} gigstack payroll stamp --file recibo.json --idempotency-key nomina-2026-11-q1-E001 --yes
  ${pc.dim("$")} gigstack payroll list --period-start 2026-11-01 --period-end 2026-11-15
  ${pc.dim("$")} gigstack payroll get prn_123
  ${pc.dim("$")} gigstack payroll files prn_123 --type pdf --output recibo.pdf
  ${pc.dim("$")} gigstack payroll cancel prn_123 --motive 02 --yes
  ${pc.dim("$")} gigstack payroll replace prn_123 --file recibo-corregido.json --yes

${pc.bold("Incidencias:")} calculate, stamp y replace aceptan flags que llenan incidents en el cuerpo
  (--faltas, --vacation-days, --incapacidad, --commission, --bonus, --overtime, --absence-baja-*, …) y
  --incidents <json|@archivo> para el resto (p. ej. overtime.weeks). Un flag que contradice el JSON se rechaza.
${pc.bold("Modo:")} un API key de test timbra en el ambiente de pruebas del PAC; uno live emite CFDI reales.
${pc.bold("Docs:")} https://docs.gigstack.io
`,
  );
}
