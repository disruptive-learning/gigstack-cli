import { randomBytes, createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Command } from "commander";
import { assertSafeProfileName, parseJwtPayload, listProfiles, saveProfile } from "../config.js";
import { apiBaseUrl } from "../runtime.js";
import { isJsonMode, printJson, success } from "../output.js";

function browserOrigin(api: string): string {
  if (api === "https://api.gigstack.io/v2") return "https://mcp.gigstack.io";
  const value = process.env.GIGSTACK_SANDBOX_ORIGIN;
  if (
    !value ||
    new URL(value).origin !== value ||
    !value.startsWith("https://") ||
    value === "https://mcp.gigstack.io"
  )
    throw new Error(
      "Para otro entorno configura GIGSTACK_SANDBOX_ORIGIN con su origen HTTPS de verificación.",
    );
  return value;
}

function requireNewProfile(profile: string) {
  assertSafeProfileName(profile);
  if (listProfiles().some((p) => p.name === profile))
    throw new Error("Este perfil ya existe. Elige otro con --profile.");
}

// Extra shape check on the server response. Signature verification remains server-side.
function matchesTestTeam(key: string, team: string) {
  if (/^sk_test_[A-Za-z0-9_-]+$/.test(key)) return true;
  const payload = parseJwtPayload(key);
  return payload?.livemode === false && payload.team === team && /^sk_test_/.test(payload.key_id);
}

interface SignupResponse {
  success?: boolean;
  error?: { code?: string };
  data?: {
    claim?: { verified?: boolean };
    livemode?: boolean;
    team_id?: string;
    api_key?: { test?: string };
  };
}

export function registerSignup(program: Command) {
  program
    .command("signup")
    .description("Crear una cuenta de prueba después de verificar tu correo en el navegador")
    .option("-p, --profile <name>", "Nuevo perfil de prueba", "sandbox")
    .action(async ({ profile }: { profile: string }) => {
      requireNewProfile(profile);
      const api = apiBaseUrl();
      const verifier = randomBytes(32).toString("hex");
      const challenge = createHash("sha256").update(verifier).digest("hex");
      const url = browserOrigin(api) + "/oauth/sandbox#" + challenge;
      // Keep stdout available for the final machine-readable result. Never put the
      // verifier in the browser, the shell history, a profile, or a diagnostic.
      console.error("Autoriza la cuenta de prueba en tu navegador y vuelve aquí:\n" + url);
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        const response = await fetch(api + "/auth/sandbox", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(90_000),
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": challenge,
            "X-Gigstack-Client": "cli",
          },
          body: JSON.stringify({ verifier, agent: { client: "gigstack-cli" } }),
        }).catch(() => {
          throw new Error("Se perdió la conexión. Revisa tu correo antes de iniciar otro registro.");
        });
        const body = (await response.json().catch(() => null)) as SignupResponse | null;
        if (response.status === 428 && body?.error?.code === "verification_required") {
          await wait(5000);
          continue;
        }
        if (response.status === 409 && body?.error?.code === "email_already_exists")
          throw new Error("Ya tienes una cuenta. Usa gigstack login con tu llave actual.");
        if (response.status === 409 && body?.error?.code === "sandbox_pending_claim")
          throw new Error("Ya tienes una cuenta de prueba pendiente. Revisa el correo para reclamarla.");
        if (response.status === 429) throw new Error("Demasiados intentos. Intenta más tarde.");
        const data = body?.data;
        const key = data?.api_key?.test;
        if (
          response.status !== 201 ||
          body?.success !== true ||
          data?.claim?.verified !== true ||
          data?.livemode !== false ||
          typeof data.team_id !== "string" ||
          !/^team_[a-zA-Z0-9_-]+$/.test(data.team_id) ||
          typeof key !== "string" ||
          !matchesTestTeam(key, data.team_id)
        )
          throw new Error(
            "No recibimos una llave de prueba válida. Revisa tu correo antes de iniciar otro registro.",
          );
        requireNewProfile(profile);
        saveProfile(profile, key, "test", api);
        if (process.env.GIGSTACK_API_KEY)
          console.error(
            "GIGSTACK_API_KEY tiene prioridad sobre el perfil guardado. Desactívala para usar la cuenta de prueba.",
          );
        if (isJsonMode()) return printJson({ profile, team_id: data.team_id, mode: "test" });
        success("Cuenta de prueba creada. Perfil activo: " + profile);
        return;
      }
      throw new Error("Se agotó el tiempo de verificación. Vuelve a ejecutar gigstack signup.");
    });
}
