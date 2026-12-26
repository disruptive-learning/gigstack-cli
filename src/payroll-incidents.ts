import { readFileSync } from "node:fs";
import type { Command } from "commander";

/**
 * Incident flags for `payroll calculate`, `stamp` and `replace`. They fill `incidents` in the receipt body
 * (POST /v2/payroll/receipts/calculate, /receipts and /receipts/{id}/replace share one schema). Any field can
 * still come in the JSON body; a flag that contradicts the body is refused rather than silently winning, so
 * the request hash used for idempotency matches what the user wrote.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INCAPACITY_TYPES = ["01", "02", "03", "04"];
const IMSS_FOLIO = /^[A-Za-z0-9-]{1,20}$/;
const MAX_DATES = 31;

export type IncidentOptions = {
  incidents?: string;
  faltas?: string;
  faltasRunBeforePeriod?: string;
  imssAbsencesEarlierInMonth?: string;
  absenceBajaFiled?: boolean;
  absenceBajaEffectiveDate?: string;
  vacationDays?: string;
  vacationPrimaDays?: string;
  vacationLabel?: string;
  primaVacacionalExemptUsedYtd?: string;
  commission?: string[];
  bonus?: string[];
  asimiladoAmount?: string;
  incapacidad?: string[];
  overtime?: string[];
  overtimeHoursPerDay?: string;
  sundaysWorked?: string;
  primaDominicalPct?: string;
  restDaysWorked?: string;
  holidaysWorked?: string;
};

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** Registers the incident flags on a payroll command that takes a receipt body. */
export function withIncidentOptions(command: Command): Command {
  return command
    .option("--incidents <json|@file>", "Objeto incidents en JSON, o @ruta a un archivo (se combina con el del cuerpo)")
    .option("--faltas <n|fechas>", "Faltas: número de días o fechas YYYY-MM-DD separadas por comas")
    .option("--faltas-run-before-period <n>", "Días de faltas consecutivas que terminaron el día antes de period.start (0-366)")
    .option("--imss-absences-earlier-in-month <n>", "Ausencias anteriores del mes que cuentan para el límite IMSS")
    .option("--absence-baja-filed", "Se presentó la baja IMSS por ausencias de 8+ días consecutivos (LSS 31 fr. II)")
    .option("--absence-baja-effective-date <date>", "Día en que surtió efecto una baja tardía (YYYY-MM-DD); requiere --absence-baja-filed")
    .option("--vacation-days <n|fechas>", "Vacaciones: número de días o fechas YYYY-MM-DD separadas por comas")
    .option("--vacation-prima-days <n>", "Días sobre los que se paga la prima vacacional (requiere --vacation-days)")
    .option("--vacation-label <texto>", "Concepto de la línea de vacaciones (requiere --vacation-days)")
    .option("--prima-vacacional-exempt-used-ytd <n>", "Exención de prima vacacional ya usada en el año")
    .option("--commission <importe[:concepto]>", "Comisión (percepción 028, gravada); repetible", collect)
    .option("--bonus <importe[:concepto]>", "Bono (percepción 038, gravado); repetible", collect)
    .option("--asimilado-amount <n>", "Pago de un recibo de asimilados (régimen 06, 08, 09 u 11)")
    .option("--incapacidad <tipo:días|fechas[:folio]>", "Incapacidad IMSS: tipo 01-04, días o fechas separadas por comas, folio opcional; repetible", collect)
    .option("--overtime <fecha:horas>", "Horas extra de un día (percepción 019); repetible", collect)
    .option("--overtime-hours-per-day <n>", "Jornada diaria para el valor de la hora extra (máx. 8)")
    .option("--sundays-worked <fechas>", "Domingos trabajados para prima dominical (020), fechas separadas por comas")
    .option("--prima-dominical-pct <n>", "Porcentaje de prima dominical (25 a 100; requiere --sundays-worked)")
    .option("--rest-days-worked <fechas>", "Días de descanso semanal trabajados (054), fechas separadas por comas")
    .option("--holidays-worked <fechas>", "Días de descanso obligatorio trabajados (055), fechas separadas por comas");
}

/** A real calendar date in YYYY-MM-DD. */
export function isCalendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function number(flag: string, value: string, { min = 0, max, integer = false }: { min?: number; max?: number; integer?: boolean } = {}): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n)) throw new Error(`${flag} debe ser un número`);
  if (integer && !Number.isInteger(n)) throw new Error(`${flag} debe ser un número entero`);
  if (n < min) throw new Error(`${flag} debe ser al menos ${min}`);
  if (max !== undefined && n > max) throw new Error(`${flag} debe ser como máximo ${max}`);
  return n;
}

function dateList(flag: string, value: string): string[] {
  const dates = value.split(",").map((d) => d.trim()).filter(Boolean);
  if (!dates.length) throw new Error(`${flag} necesita al menos una fecha`);
  if (dates.length > MAX_DATES) throw new Error(`${flag} acepta como máximo ${MAX_DATES} fechas`);
  for (const d of dates) if (!isCalendarDate(d)) throw new Error(`${flag}: ${d} no es una fecha YYYY-MM-DD válida`);
  return dates;
}

/** A whole number of days, or a comma-separated list of dates. */
function daysOrDates(flag: string, value: string): number | string[] {
  if (/^\d+$/.test(value.trim())) return number(flag, value, { integer: true });
  return dateList(flag, value);
}

/** `importe` or `importe:concepto` (the concept may contain colons). */
function variablePay(flag: string, kind: "commission" | "bonus", value: string): Record<string, unknown> {
  const sep = value.indexOf(":");
  const amount = number(flag, sep === -1 ? value : value.slice(0, sep), { min: 0.01 });
  const concept = sep === -1 ? undefined : value.slice(sep + 1).trim();
  if (concept !== undefined && (!concept || concept.length > 100)) throw new Error(`${flag}: el concepto debe tener entre 1 y 100 caracteres`);
  return { kind, amount, ...(concept ? { concept } : {}) };
}

/** `tipo:días` or `tipo:fecha,fecha[:folio]`. */
function incapacidad(value: string): Record<string, unknown> {
  const [type, days, folio, ...rest] = value.split(":");
  if (rest.length || days === undefined) throw new Error("--incapacidad usa tipo:días o tipo:fechas[:folio], p. ej. 02:3 o 02:2026-11-10,2026-11-11");
  if (!INCAPACITY_TYPES.includes(type)) throw new Error("--incapacidad: el tipo debe ser 01, 02, 03 o 04 (c_TipoIncapacidad)");
  if (folio !== undefined && !IMSS_FOLIO.test(folio)) throw new Error("--incapacidad: el folio IMSS tiene de 1 a 20 letras, dígitos o guiones");
  return { type, days: daysOrDates("--incapacidad", days), ...(folio !== undefined ? { imss_folio: folio } : {}) };
}

/** `fecha:horas`. */
function overtimeDay(value: string): Record<string, unknown> {
  const [date, hours, ...rest] = value.split(":");
  if (rest.length || hours === undefined || !isCalendarDate(date)) throw new Error("--overtime usa fecha:horas, p. ej. 2026-11-02:3");
  return { date, hours: number("--overtime", hours, { min: 1, integer: true }) };
}

/** Parses `--incidents`: inline JSON or `@path`. */
function readIncidentsFlag(value: string): Record<string, unknown> {
  let text = value;
  if (value.startsWith("@")) {
    try { text = readFileSync(value.slice(1), "utf8"); } catch { throw new Error(`--incidents: no se pudo leer ${value.slice(1)}`); }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("--incidents: JSON inválido"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--incidents debe ser un objeto JSON");
  return parsed as Record<string, unknown>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Sets `target[key]`, refusing a value that contradicts what is already there. */
function put(target: Record<string, unknown>, key: string, value: unknown, path: string) {
  const current = target[key];
  if (current !== undefined && current !== null && !same(current, value)) {
    throw new Error(`${path} ya viene en el JSON con otro valor; quita el flag o el campo del JSON`);
  }
  target[key] = value;
}

function subObject(incidents: Record<string, unknown>, key: string): Record<string, unknown> {
  const current = incidents[key];
  if (current === undefined || current === null) return {};
  if (typeof current !== "object" || Array.isArray(current)) throw new Error(`incidents.${key} del JSON debe ser un objeto`);
  return { ...(current as Record<string, unknown>) };
}

/**
 * Returns the body with the incident flags folded into `incidents`. The body is not mutated. Without any
 * incident flag it returns the body unchanged (same reference), so a plain `--file` request is sent as is.
 */
export function applyIncidentOptions(body: Record<string, any>, opts: IncidentOptions): Record<string, any> {
  const has = (v: unknown) => v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0);
  const keys: (keyof IncidentOptions)[] = [
    "incidents", "faltas", "faltasRunBeforePeriod", "imssAbsencesEarlierInMonth", "absenceBajaFiled", "absenceBajaEffectiveDate",
    "vacationDays", "vacationPrimaDays", "vacationLabel", "primaVacacionalExemptUsedYtd", "commission", "bonus", "asimiladoAmount",
    "incapacidad", "overtime", "overtimeHoursPerDay", "sundaysWorked", "primaDominicalPct", "restDaysWorked", "holidaysWorked",
  ];
  if (!keys.some((k) => has(opts[k]))) return body;

  if (body.incidents !== undefined && body.incidents !== null && (typeof body.incidents !== "object" || Array.isArray(body.incidents))) {
    throw new Error("incidents del JSON debe ser un objeto");
  }
  const incidents: Record<string, unknown> = { ...(body.incidents ?? {}) };

  if (opts.incidents !== undefined) {
    for (const [k, v] of Object.entries(readIncidentsFlag(opts.incidents))) put(incidents, k, v, `incidents.${k}`);
  }

  if (opts.faltas !== undefined) put(incidents, "faltas", daysOrDates("--faltas", opts.faltas), "incidents.faltas");
  if (opts.faltasRunBeforePeriod !== undefined) {
    put(incidents, "faltas_run_before_period", number("--faltas-run-before-period", opts.faltasRunBeforePeriod, { integer: true, max: 366 }), "incidents.faltas_run_before_period");
  }
  if (opts.imssAbsencesEarlierInMonth !== undefined) {
    put(incidents, "imss_absences_earlier_in_month", number("--imss-absences-earlier-in-month", opts.imssAbsencesEarlierInMonth), "incidents.imss_absences_earlier_in_month");
  }
  if (opts.absenceBajaFiled) put(incidents, "absence_baja_filed", true, "incidents.absence_baja_filed");
  if (opts.absenceBajaEffectiveDate !== undefined) {
    if (!isCalendarDate(opts.absenceBajaEffectiveDate)) throw new Error("--absence-baja-effective-date debe ser una fecha YYYY-MM-DD válida");
    put(incidents, "absence_baja_effective_date", opts.absenceBajaEffectiveDate, "incidents.absence_baja_effective_date");
  }

  if (opts.vacationDays !== undefined || opts.vacationPrimaDays !== undefined || opts.vacationLabel !== undefined) {
    const vacation = subObject(incidents, "vacation");
    if (opts.vacationDays !== undefined) put(vacation, "days", daysOrDates("--vacation-days", opts.vacationDays), "incidents.vacation.days");
    if (opts.vacationPrimaDays !== undefined) put(vacation, "prima_days", number("--vacation-prima-days", opts.vacationPrimaDays), "incidents.vacation.prima_days");
    if (opts.vacationLabel !== undefined) {
      if (!opts.vacationLabel.trim() || opts.vacationLabel.length > 100) throw new Error("--vacation-label debe tener entre 1 y 100 caracteres");
      put(vacation, "label", opts.vacationLabel, "incidents.vacation.label");
    }
    if (vacation.days === undefined || vacation.days === null) throw new Error("--vacation-prima-days y --vacation-label requieren --vacation-days");
    incidents.vacation = vacation;
  }
  if (opts.primaVacacionalExemptUsedYtd !== undefined) {
    put(incidents, "prima_vacacional_exempt_used_ytd", number("--prima-vacacional-exempt-used-ytd", opts.primaVacacionalExemptUsedYtd), "incidents.prima_vacacional_exempt_used_ytd");
  }

  const pay = [
    ...(opts.commission ?? []).map((v) => variablePay("--commission", "commission", v)),
    ...(opts.bonus ?? []).map((v) => variablePay("--bonus", "bonus", v)),
  ];
  if (pay.length) {
    if (pay.length > 20) throw new Error("--commission y --bonus suman como máximo 20 conceptos");
    put(incidents, "variable_pay", pay, "incidents.variable_pay");
  }
  if (opts.asimiladoAmount !== undefined) put(incidents, "asimilado_amount", number("--asimilado-amount", opts.asimiladoAmount), "incidents.asimilado_amount");

  if (opts.incapacidad?.length) {
    if (opts.incapacidad.length > 10) throw new Error("--incapacidad acepta como máximo 10 incapacidades");
    put(incidents, "incapacidades", opts.incapacidad.map(incapacidad), "incidents.incapacidades");
  }

  if (opts.overtime?.length || opts.overtimeHoursPerDay !== undefined) {
    const overtime = subObject(incidents, "overtime");
    if (opts.overtime?.length) {
      if (opts.overtime.length > MAX_DATES) throw new Error(`--overtime acepta como máximo ${MAX_DATES} días`);
      put(overtime, "days", opts.overtime.map(overtimeDay), "incidents.overtime.days");
    }
    if (opts.overtimeHoursPerDay !== undefined) {
      put(overtime, "hours_per_day", number("--overtime-hours-per-day", opts.overtimeHoursPerDay, { max: 8 }), "incidents.overtime.hours_per_day");
    }
    incidents.overtime = overtime;
  }

  if (opts.sundaysWorked !== undefined || opts.primaDominicalPct !== undefined) {
    const prima = subObject(incidents, "prima_dominical");
    if (opts.sundaysWorked !== undefined) put(prima, "sundays", dateList("--sundays-worked", opts.sundaysWorked), "incidents.prima_dominical.sundays");
    if (opts.primaDominicalPct !== undefined) put(prima, "pct", number("--prima-dominical-pct", opts.primaDominicalPct, { min: 25, max: 100 }), "incidents.prima_dominical.pct");
    if (!Array.isArray(prima.sundays)) throw new Error("--prima-dominical-pct requiere --sundays-worked");
    incidents.prima_dominical = prima;
  }
  if (opts.restDaysWorked !== undefined) put(incidents, "rest_days_worked", dateList("--rest-days-worked", opts.restDaysWorked), "incidents.rest_days_worked");
  if (opts.holidaysWorked !== undefined) put(incidents, "holidays_worked", dateList("--holidays-worked", opts.holidaysWorked), "incidents.holidays_worked");

  // The API refuses an effective date without a filed baja (engine: absenceBajaEffectiveDate needs absenceBajaFiled).
  if (incidents.absence_baja_effective_date != null && incidents.absence_baja_filed !== true) {
    throw new Error("--absence-baja-effective-date requiere --absence-baja-filed (o incidents.absence_baja_filed: true)");
  }

  return { ...body, incidents };
}
