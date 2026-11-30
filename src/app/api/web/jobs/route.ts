import { NextResponse, after } from "next/server";
import { siteUrl } from "@/lib/config";
import { getWebUser } from "@/lib/googleAuth";
import { parseForm, FormParseError, FORM_ERROR_MESSAGES } from "@/lib/formParser";
import { aiQuestionCount, maxAiResponses, moderateFormSafe, type QuestionConfigMap } from "@/lib/aiProfiles";
import { healthyKeyCount } from "@/lib/aiPool";
import { claimSlot, getQueuePosition } from "@/lib/queue";
import { db, type WebJob } from "@/lib/db";
import { hasColumn, onlyExisting } from "@/lib/schemaFlags";
import { audit } from "@/lib/audit";
import { recordConsent, TERMS_VERSION } from "@/lib/consent";
import { spendCredits } from "@/lib/credits";
import { rateLimit } from "@/lib/ratelimit";
import {
  SUPPORTED_LANGUAGES,
  MAX_RESPONSES_PER_JOB,
  DEFAULT_BUY_SOFTWARE_URL,
  FREE_ACCOUNTS_PER_FORM,
  SPREAD_OPTIONS,
  maxJobMinutes,
} from "@/lib/webConfig";
import { usageSince, resolveGlobalCap } from "@/lib/capacity";
import { pauseState } from "@/lib/queue";
import { getAppSettings } from "@/lib/appSettings";
import { formIdOf } from "@/lib/formId";
import { freeAccountsOnForm } from "@/lib/formJobs";
import { limitsFor } from "@/lib/limits";


interface CreateJobBody {
  formUrl?: unknown;
  total?: unknown;
  language?: unknown;
  customInstructions?: unknown;
  qConfig?: unknown;
  acceptedTerms?: unknown;
  spreadMinutes?: unknown;
  /** Correo del encuestado con dominios reales (gmail, hotmail…); por defecto, de ejemplo. */
  realEmails?: unknown;
  dataRows?: unknown;
}

/**
 * Filas de "Usar mis datos": nunca se confía en el navegador. Solo entradas
 * del formulario, textos acotados, máximo `max` filas y ~600 KB en total.
 */
function sanitizeRows(raw: unknown, entries: Set<string>, max: number): Record<string, string>[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  let chars = 0;
  const out: Record<string, string>[] = [];
  for (const r of raw.slice(0, max)) {
    const row: Record<string, string> = {};
    if (r && typeof r === "object" && !Array.isArray(r)) {
      for (const [k, v] of Object.entries(r as Record<string, unknown>)) {
        if (!entries.has(k) || typeof v !== "string") continue;
        const val = v.trim().slice(0, 1000);
        if (!val) continue;
        chars += val.length;
        row[k] = val;
      }
    }
    out.push(row);
  }
  return chars <= 600_000 ? out : null;
}


function fail(status: number, payload: Record<string, unknown>) {
  const reason = (payload.reason ?? payload.error) as string | undefined;
  return NextResponse.json({ ok: false, ...payload, reason, error: reason }, { status });
}

/** ¿Alguna vez compró? Créditos comprados en saldo o un pedido pagado. */
async function hasEverPaid(userId: string, credits: number): Promise<boolean> {
  if (credits > 0) return true;
  const { count } = await db()
    .from("web_credit_orders")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("status", "paid");
  return (count ?? 0) > 0;
}

function sanitizeQConfig(raw: unknown): QuestionConfigMap {
  const out: QuestionConfigMap = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [entry, cfg] of Object.entries(raw as Record<string, unknown>).slice(0, 300)) {
    if (!/^entry\.\d{1,20}$/.test(entry) || !cfg || typeof cfg !== "object") continue;
    const c = cfg as Record<string, unknown>;
    const mode =
      c.mode === "ai" || c.mode === "fixed" || c.mode === "weighted" || c.mode === "list" ? c.mode : "random";
    // Una lista pegada puede ser larga (hasta 1000 líneas); el resto de valores, corto.
    const maxValue = mode === "list" ? 20_000 : 300;
    out[entry] = {
      mode,
      value: typeof c.value === "string" ? c.value.slice(0, maxValue) : "",
      prompt: typeof c.prompt === "string" ? c.prompt.slice(0, 300) : "",
      ...(mode === "weighted" && Array.isArray(c.weights)
        ? { weights: c.weights.slice(0, 60).map((w) => Math.min(100, Math.max(0, Math.round(Number(w) || 0)))) }
        : {}),
      ...(mode === "list" ? { order: c.order === "sequential" ? ("sequential" as const) : ("random" as const) } : {}),
      // Condiciones entre preguntas (máx. 10 por pregunta, solo entradas válidas).
      ...(Array.isArray(c.when)
        ? {
            when: c.when
              .slice(0, 10)
              .filter(
                (r): r is { entry: string; equals: string; value: string } =>
                  !!r && typeof r === "object" && /^entry\.\d{1,20}$/.test(String((r as { entry?: unknown }).entry))
              )
              .map((r) => ({ entry: r.entry, equals: String(r.equals ?? "").slice(0, 300), value: String(r.value ?? "").slice(0, 300) })),
          }
        : {}),
      // "Responder solo si la pregunta N es alguna de estas opciones".
      ...(c.onlyIf && typeof c.onlyIf === "object" && /^entry\.\d{1,20}$/.test(String((c.onlyIf as { entry?: unknown }).entry))
        ? (() => {
            const o = c.onlyIf as { entry: string; anyOf?: unknown };
            const anyOf = Array.isArray(o.anyOf) ? o.anyOf.slice(0, 60).map((x) => String(x).slice(0, 300)).filter(Boolean) : [];
            return anyOf.length ? { onlyIf: { entry: o.entry, anyOf } } : {};
          })()
        : {}),
    };
  }
  return out;
}

export async function POST(request: Request) {
  const user = await getWebUser();
  if (!user) return fail(401, { code: "LOGIN_REQUIRED", reason: "Debes iniciar sesión con Google." });

  if (user.bannedReason) {
    return fail(403, { code: "ACCOUNT_BANNED", reason: `Tu cuenta está bloqueada: ${user.bannedReason}` });
  }
  if (!rateLimit(`web-jobs:${user.id}`, 6, 10 * 60_000)) {
    return fail(429, { code: "RATE_LIMITED", reason: "Creaste varios envíos seguidos. Espera unos minutos." });
  }

  let body: CreateJobBody;
  try {
    body = await request.json();
  } catch {
    return fail(400, { code: "BAD_REQUEST", reason: "Solicitud inválida." });
  }

  if (body.acceptedTerms !== true) {
    return fail(400, { code: "TERMS_REQUIRED", reason: "Debes aceptar los términos del servicio." });
  }
  if (!user.termsOk) {
    return fail(403, {
      code: "CONSENT_REQUIRED",
      reason: "Actualizamos los Términos y la Privacidad: acéptalos para seguir usando la herramienta.",
    });
  }

  const pause = await pauseState();
  if (pause.all) {
    return fail(503, {
      code: "SERVICE_PAUSED",
      reason: pause.message || "El servicio está en pausa por mantenimiento. Vuelve en un rato; tu saldo no se tocó.",
    });
  }

  const formUrl = typeof body.formUrl === "string" ? body.formUrl.trim().slice(0, 500) : "";
  if (!formUrl) return fail(400, { code: "INVALID_URL", reason: "Falta el link del formulario." });

  // Regla: un envío a la vez por cuenta. El siguiente formulario entra cuando
  // termina el actual (así nadie acapara la cola con varios a la vez).
  const { data: active } = await db()
    .from("web_jobs")
    .select("id,title,status")
    .eq("user_id", user.id)
    .in("status", ["queued", "processing"])
    .limit(1);
  if (active?.length) {
    return fail(409, {
      code: "ACTIVE_JOB",
      activeJobId: active[0].id,
      reason: `Ya tienes un envío en curso${active[0].title ? ` ("${active[0].title}")` : ""}. Cuando termine podrás enviar otro formulario.`,
    });
  }

  // El "perfil de quien responde" se quitó: cada pregunta con IA lleva su propia
  // indicación (q_config.prompt). Se ignora aunque lo mande un cliente viejo.
  const customInstructions = "";
  const language = SUPPORTED_LANGUAGES.some((l) => l.code === body.language)
    ? (body.language as string)
    : SUPPORTED_LANGUAGES[0].code;
  const qConfig = sanitizeQConfig(body.qConfig);
  const total = Math.min(MAX_RESPONSES_PER_JOB, Math.max(1, Math.floor(Number(body.total) || 1)));

  // Re-validar todo en el servidor: nunca confiar en lo que manda el cliente.
  let form;
  try {
    form = await parseForm(formUrl);
  } catch (e) {
    if (e instanceof FormParseError) return fail(400, { code: e.code, reason: e.message });
    return fail(502, { code: "FETCH_FAILED", reason: FORM_ERROR_MESSAGES.FETCH_FAILED });
  }

  // Formularios que piden correo ("Respuesta del usuario"): se envía un
  // correo generado en cada respuesta (ver formSubmitter). Los de correo
  // verificado exigen iniciar sesión y parseForm ya los rechaza (NOT_PUBLIC).

  // Revisión local instantánea (sin IA).
  const moderation = moderateFormSafe(form);
  if (!moderation.allowed) {
    return fail(400, {
      code: "BLOCKED_CONTENT",
      blocked: true,
      reason: moderation.reason || "Este formulario no puede ser procesado por nuestras políticas de uso.",
    });
  }

  // "Usar mis datos": cada fila es una respuesta; el envío es de tantas
  // respuestas como filas (máx. 500). Lo que viene en TODAS las filas de una
  // pregunta no necesita IA.
  const dataRows = sanitizeRows(body.dataRows, new Set(form.questions.map((q) => q.entry)), MAX_RESPONSES_PER_JOB);
  if (body.dataRows !== undefined && body.dataRows !== null && !dataRows) {
    return fail(400, { code: "BAD_DATA", reason: "No pudimos usar tus datos: revisa que el archivo tenga como máximo 500 filas y no sea demasiado grande." });
  }
  if (dataRows) {
    // Sin la columna (ronda_33.sql) los datos se perderían en silencio: mejor avisar.
    if (!(await hasColumn("web_jobs", "data_rows"))) {
      return fail(503, { code: "DATA_UNAVAILABLE", reason: "Usar tus datos estará disponible en unos minutos. Por ahora quita los datos o intenta más tarde; no se te cobró nada." });
    }
    if (total > dataRows.length) return fail(400, { code: "BAD_DATA", reason: `Tus datos tienen ${dataRows.length} filas: el envío puede ser de hasta ${dataRows.length} respuestas.` });
    for (const q of form.questions) {
      const full = dataRows.slice(0, total).every((r) => r[q.entry]);
      if (full && qConfig[q.entry]?.mode === "ai") qConfig[q.entry] = { ...qConfig[q.entry], mode: "random" };
    }
  }

  // Toda pregunta sin configurar queda en "random": el generador trata la
  // ausencia de modo como "ai", y así un envío gratis nunca gasta Groq.
  for (const q of form.questions) {
    if (!qConfig[q.entry]) qConfig[q.entry] = { mode: "random", value: "", prompt: "" };
  }

  const balances = { credits: user.credits, freeCredits: user.freeCredits };

  // Límites de esta cuenta (generales del panel o su privilegio por correo).
  const lim = await limitsFor(user.email);
  if (form.questions.length > lim.maxPaidQuestions) {
    return fail(400, {
      code: "TOO_MANY_QUESTIONS_WEB",
      ...balances,
      buySoftwareUrl: DEFAULT_BUY_SOFTWARE_URL,
      reason: `Tu formulario tiene ${form.questions.length} preguntas y el servicio web llena hasta ${lim.maxPaidQuestions}. Para formularios más grandes usa FormsBot para Windows, sin límite de preguntas.`,
    });
  }

  // ── Límites de volumen (antes de cobrar nada) ─────────────────────
  // Por cuenta y global en 24 h: nadie puede reintentar sin fin ni
  // saturar Google/Vercel, ni siquiera con créditos.
  const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const [usedToday, usedAll, globalCap] = await Promise.all([usageSince(since, user.id), usageSince(since), resolveGlobalCap()]);
  if (usedToday + total > lim.maxDailyResponses) {
    const left = Math.max(0, lim.maxDailyResponses - usedToday);
    return fail(429, {
      code: "DAILY_LIMIT",
      ...balances,
      reason:
        left > 0
          ? `El límite es de ${lim.maxDailyResponses} respuestas cada 24 horas por cuenta. Hoy te quedan ${left}: baja la cantidad o vuelve mañana.`
          : `Llegaste al límite de ${lim.maxDailyResponses} respuestas en 24 horas. Vuelve mañana, o usa FormsBot para Windows si necesitas más volumen.`,
    });
  }
  if (usedAll + total > globalCap) {
    return fail(503, {
      code: "SERVICE_BUSY",
      ...balances,
      reason: "El servicio llegó a su capacidad de hoy. Intenta de nuevo en unas horas; tu saldo no se tocó.",
    });
  }

  // ── Cobro ─────────────────────────────────────────────────────────
  // Gratis (bienvenida): UN solo envío por cuenta, solo aleatorio/fijo y
  // hasta 30 preguntas. Lo que no se use en ese envío se pierde. Cualquier
  // otra cosa se paga completa con créditos comprados (cola prioritaria).
  const usesAi = form.questions.some((q) => (qConfig[q.entry]?.mode ?? "random") === "ai");
  const tooManyQuestions = form.questions.length > lim.maxFreeQuestions;
  // "Usar mis datos" es solo para quien tiene créditos (comprados o regalados):
  // ese envío siempre se cobra de créditos, nunca de las respuestas gratis.
  let isPaid = usesAi || tooManyQuestions || total > user.freeCredits || !!dataRows;

  // Un mismo formulario solo se llena gratis UNA vez. Si ya lo llenó gratis
  // otra cuenta, este envío se cobra con créditos (también a quien ya compró
  // antes); si no le alcanzan, debe comprar más.
  if (!isPaid) {
    // Editable en Admin → Configuración (0 = sin límite); si la columna aún
    // no existe se usa el valor por defecto del código.
    const limit = (await getAppSettings()).free_accounts_per_form ?? FREE_ACCOUNTS_PER_FORM;
    const formId = limit > 0 ? formIdOf(form.viewUrl) : null;
    const others = formId ? await freeAccountsOnForm(formId, user.id) : 0;
    if (formId && others >= limit) {
      if (user.credits >= total) {
        isPaid = true; // se cobra de sus créditos comprados
      } else {
        await audit({
          action: "job.free_form_reused",
          level: "security",
          userId: user.id,
          email: user.email,
          target: formId,
          details: { form_url: formUrl, other_free_accounts: others, credits: user.credits, total },
        });
        const everPaid = await hasEverPaid(user.id, user.credits);
        return fail(402, {
          code: "FORM_FREE_USED",
          ...balances,
          reason:
            user.credits > 0
              ? `Este formulario ya se llenó gratis antes, así que este envío se paga con créditos: necesitas ${total} y te quedan ${user.credits}. Compra más créditos o baja la cantidad a ${user.credits}.`
              : everPaid
                ? `Este formulario ya se llenó gratis antes, así que este envío se paga con créditos y se te acabaron. Compra más créditos para llenarlo.`
                : "Este formulario ya fue llenado gratis desde otra cuenta. El envío gratis es una vez por formulario: compra créditos para seguir llenándolo (además vas en la fila prioritaria y puedes usar IA).",
        });
      }
    }
  }

  // Con IA: el envío debe poder prepararse en unos minutos (aparte del tope de
  // envío). Si no cabe con las claves que hay, se rechaza ANTES de cobrar.
  if (usesAi) {
    const maxAi = maxAiResponses(form.questions, qConfig, await healthyKeyCount());
    if (total > maxAi) {
      return fail(400, {
        code: "AI_TOO_MANY",
        ...balances,
        maxAi,
        reason: `Con ${aiQuestionCount(form.questions, qConfig)} preguntas con IA podemos preparar hasta ${maxAi} respuestas por envío. Baja la cantidad a ${maxAi} o pasa algunas preguntas a Aleatorio, Fijo o Lista.`,
      });
    }
  }

  // Gratis apagado (solo pago) o fila gratis en pausa: no se encola nada ni se
  // hace esperar. Con créditos suficientes sale como pagado; si no, aviso claro.
  if (!isPaid) {
    const settingsNow = await getAppSettings();
    const pauseNow = await pauseState(settingsNow);
    if (settingsNow.paid_only || pauseNow.free) {
      if (user.credits >= total) isPaid = true;
      else
        return fail(402, {
          code: "FREE_UNAVAILABLE",
          ...balances,
          reason: "Las respuestas gratis no están disponibles en este momento. Con créditos tu envío sale al instante, sin fila.",
        });
    }
  }

  if (isPaid && user.credits < total) {
    if (dataRows) {
      return fail(402, {
        code: "DATA_REQUIRES_PAID",
        ...balances,
        reason: `Usar tus datos es para clientes con créditos comprados o regalados: este envío necesita ${total} y tienes ${user.credits}. Compra créditos o baja la cantidad.`,
      });
    }
    if (usesAi) {
      return fail(402, {
        code: "AI_REQUIRES_PAID",
        ...balances,
        reason: `Las respuestas con IA usan créditos comprados: este envío necesita ${total} y tienes ${user.credits}. Compra créditos o cambia esas preguntas a Aleatorio o Fijo.`,
      });
    }
    if (tooManyQuestions) {
      return fail(402, {
        code: "TOO_MANY_QUESTIONS",
        ...balances,
        reason: `Tu formulario tiene ${form.questions.length} preguntas y el máximo con respuestas gratis es ${lim.maxFreeQuestions}. Necesitas ${total} créditos comprados (tienes ${user.credits}).`,
      });
    }
    return fail(402, {
      code: "NO_CREDITS",
      ...balances,
      reason:
        user.freeCredits > 0
          ? `Te quedan ${user.freeCredits} respuestas gratis y pediste ${total}. Baja la cantidad a ${user.freeCredits} o compra créditos.`
          : `Necesitas ${total} créditos y tienes ${user.credits}. Compra créditos para continuar.`,
    });
  }

  const paidSpend = isPaid ? total : 0;
  // El envío gratis consume TODA la bienvenida (no solo `total`): lo que no
  // se use se pierde, así no se puede repartir en muchos envíos pequeños.
  const freeSpend = isPaid ? 0 : user.freeCredits;
  const spent = await spendCredits(user.id, paidSpend, freeSpend).catch((e) => {
    console.error("[jobs] no se pudo descontar saldo:", e);
    return null;
  });
  if (!spent) {
    return fail(409, { code: "BALANCE_CHANGED", ...balances, reason: "Tu saldo cambió mientras enviabas. Recarga la página e intenta de nuevo." });
  }

  const supa = db();
  const row = await onlyExisting(
    "web_jobs",
    {
      user_id: user.id,
      form_url: formUrl,
      view_url: form.viewUrl,
      form_id: formIdOf(form.viewUrl),
      ...(dataRows ? { data_rows: dataRows.slice(0, total) } : {}),
      submit_url: form.submitUrl,
      title: form.title.slice(0, 300),
      num_sections: form.numSections,
      questions: form.questions,
      total,
      language,
      custom_instructions: customInstructions,
      q_config: qConfig,
      is_paid: isPaid,
      credits_spent: paidSpend,
      free_credits_spent: freeSpend,
      terms_version: TERMS_VERSION,
      terms_accepted_at: new Date().toISOString(),
      collects_email: form.collectsEmail,
      // Solo vale si el cliente marcó la casilla; si falta la columna (ronda_51), queda seguro.
      real_emails: body.realEmails === true,
      last_seen_at: new Date().toISOString(),
      // Lapso de envío solo para envíos pagados (los gratis ocuparían la fila horas).
      // Nunca más largo que el tope de duración del envío.
      spread_minutes:
        isPaid &&
        (SPREAD_OPTIONS as readonly number[]).includes(Number(body.spreadMinutes)) &&
        Number(body.spreadMinutes) <= maxJobMinutes(form.questions.length)
          ? Number(body.spreadMinutes)
          : 0,
    },
    ["collects_email", "last_seen_at", "spread_minutes", "form_id", "data_rows", "real_emails"]
  );
  const { data: job, error } = await supa.from("web_jobs").insert(row).select().single<WebJob>();

  if (error || !job) {
    // Devolver lo cobrado: el envío nunca se creó.
    await spendCredits(user.id, -paidSpend, -freeSpend).catch((e) => console.error("[jobs] reembolso fallido:", e));
    console.error("[jobs] no se pudo crear el trabajo:", error?.message);
    return fail(500, { code: "CREATE_FAILED", reason: "No se pudo crear el envío. No se te cobró nada; intenta de nuevo." });
  }

  // Re-chequeo DESPUÉS de insertar: la revisión de arriba no es atómica y
  // varias peticiones simultáneas veían todas "te quedan 500". Ahora cada una
  // ve también a las demás ya insertadas; si entre todas se pasan, esta se
  // anula y se reembolsa (puede rechazar de más, nunca permitir de más).
  if ((await usageSince(since, user.id)) > lim.maxDailyResponses) {
    const { data: removed } = await supa.from("web_jobs").delete().eq("id", job.id).eq("status", "queued").select("id");
    if (removed?.length) {
      await spendCredits(user.id, -paidSpend, -freeSpend).catch((e) => console.error("[jobs] reembolso fallido:", e));
      return fail(429, {
        code: "DAILY_LIMIT",
        ...balances,
        reason: `El límite es de ${lim.maxDailyResponses} respuestas cada 24 horas por cuenta. No se te cobró este envío.`,
      });
    }
  }

  // Prueba de lo que aceptó para ESTE formulario (link, fecha, IP, navegador).
  await recordConsent(user, "job_use", true, { job_id: job.id, form_url: formUrl, title: job.title, total, is_paid: isPaid });
  await audit({
    action: "job.create",
    userId: user.id,
    email: user.email,
    target: job.id,
    details: { form_url: formUrl, title: job.title, total, is_paid: isPaid, questions: form.questions.length, collects_email: form.collectsEmail, data_rows: dataRows ? Math.min(total, dataRows.length) : 0 },
  });

  const claimedJob = await claimSlot(job);

  // Despertar al worker en la nube: el envío avanza aunque el cliente cierre
  // la pestaña justo después de presionar "Enviar".
  if (process.env.WORKER_SECRET) {
    after(async () => {
      await fetch(`${siteUrl()}/api/web/worker`, {
        method: "POST",
        headers: { Authorization: `Bearer ${(process.env.WORKER_SECRET || "").trim()}` },
        signal: AbortSignal.timeout(3_000),
        cache: "no-store",
      }).catch(() => {});
    });
  }
  const queuePosition = await getQueuePosition(claimedJob);

  return NextResponse.json({
    ok: true,
    jobId: claimedJob.id,
    status: claimedJob.status,
    queuePosition,
    isPaid,
    credits: spent.credits,
    freeCredits: spent.free_credits,
  });
}

/** Últimos 20 envíos del usuario (para "Mi cuenta"). */
export async function GET() {
  const user = await getWebUser();
  if (!user) return fail(401, { code: "LOGIN_REQUIRED", reason: "Debes iniciar sesión con Google." });
  const { data } = await db()
    .from("web_jobs")
    .select("id,title,total,sent,failed,status,is_paid,created_at")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(20);
  return NextResponse.json({ ok: true, jobs: data ?? [] });
}
