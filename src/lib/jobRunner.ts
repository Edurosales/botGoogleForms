/**
 * Avance de un envío (job), compartido por el navegador (/jobs/[id]/tick) y
 * el worker en la nube (/api/web/worker). Una sola fuente de verdad: el
 * envío sigue aunque el cliente cierre la pestaña.
 *
 * Generar con Groq y enviar a Google nunca van en la misma invocación: la
 * suma se pasaba del tiempo máximo de la función (502 sin rastro).
 */
import { db, type FailureCode, type FailureDetail, type WebJob } from "./db";
import { claimSlot, getQueuePosition, pauseState } from "./queue";
import { AI_MAX_SECONDS, aiChunkSize, generateProfiles, needsAi } from "./aiProfiles";
import { healthyKeyCount } from "./aiPool";
import { failureCode, failureHint, submitOne, type SubmitResult } from "./formSubmitter";
import { addCredits, spendCredits } from "./credits";
import type { ParsedForm, ParsedQuestion } from "./formParser";
import { notifyUser } from "./notify";
import { hasColumn, onlyExisting } from "./schemaFlags";
import { audit } from "./audit";
import { escapeHtml, sendServiceEmail, summaryTable } from "./mailer";
import { siteUrl } from "./config";
import { maxJobMinutes } from "./webConfig";

// Fase de envío (nunca toca la IA): hasta 60 por tick, de a 8 en paralelo,
// para que un envío grande termine dentro de su tope (5 o 10 min).
const SUBMIT_BATCH = 60;
const SUBMIT_CONCURRENCY = 8;
// Margen sobre el tope de duración para lo que ya estaba saliendo.
const DEADLINE_GRACE_MS = 60_000;
// Con IA, en un mismo paso se hacen varias rondas mientras quede tiempo.
const GEN_TICK_BUDGET_MS = 22_000;
// Con IA: hasta 3 llamadas a la vez por paso (una por clave sana); el tamaño
// de cada una depende de cuántas preguntas van a la IA (aiChunkSize).
const MAX_PARALLEL_AI = 3;
const MAX_FAILURE_DETAILS = 20;
// No se empiezan envíos nuevos pasado este tiempo: lo que ya arrancó termina
// dentro de sus timeouts (6 s GET + 0.7 s + 12 s POST).
const SUBMIT_BUDGET_MS = 30_000;
// Un envío que lleva esto SIN AVANZAR quedó trabado: se cierra y reembolsa.
// (Antes se medía desde que empezó: un envío grande y sano se cortaba.)
const STUCK_WITHOUT_PROGRESS_MS = 15 * 60_000;
// Si la columna progress_at aún no existe, se mide desde que empezó con más margen.
const STUCK_FALLBACK_MS = 60 * 60_000;
const LOCK_MS = 55_000;
// Corte rápido: si los primeros intentos fallan TODOS, no tiene sentido seguir
// (el formulario no es público, pide algo que no podemos dar…): se detiene,
// se explica y se reembolsa en vez de hacer esperar al cliente.
const FAIL_FAST_AFTER = 6;

/**
 * Desde cuándo envía a Google (la hora de la primera respuesta). El tope de
 * duración y el ritmo cuentan desde aquí: el tiempo de la IA va aparte. Sin la
 * columna response_times se usa el inicio del envío, como antes.
 */
function sendStart(job: WebJob): string | null {
  if (!("response_times" in job)) return job.started_at ?? null; // columna aún no creada
  return job.response_times?.[0] ?? null;
}

/** Cuántas respuestas deberían haber salido ya según el lapso del envío. */
function spreadDue(job: WebJob): number {
  const spread = job.spread_minutes ?? 0;
  if (spread <= 0) return job.total;
  const base = sendStart(job);
  if (!base) return Math.min(job.total, 1); // la primera sale ya
  const elapsed = Math.max(0, (Date.now() - Date.parse(base)) / 60_000);
  return Math.min(job.total, Math.ceil((job.total * elapsed) / spread) + 1);
}

/**
 * ¿Se canceló mientras este paso trabajaba? Se consulta como mucho cada 3 s
 * (no en cada respuesta): al cancelar, no sale ninguna respuesta nueva.
 */
function cancelWatch(jobId: string): () => Promise<boolean> {
  let at = 0;
  let last: Promise<boolean> = Promise.resolve(false);
  return () => {
    if (Date.now() - at >= 3_000) {
      at = Date.now();
      last = Promise.resolve(
        db()
          .from("web_jobs")
          .select("status")
          .eq("id", jobId)
          .maybeSingle<{ status: string }>()
          .then(({ data }) => !!data && data.status !== "processing")
      ).catch(() => false);
    }
    return last;
  };
}

/**
 * Envío repartido en el tiempo que todavía no tiene nada para mandar: el
 * worker lo salta (no gasta una vuelta ni bloquea a los demás).
 */
export function isSpreadWaiting(job: WebJob): boolean {
  if (job.status !== "processing" || !(job.spread_minutes ?? 0)) return false;
  const generated = (job.profiles ?? []).length;
  if (generated < job.total) return false; // aún generando respuestas
  return spreadDue(job) <= job.sent + job.failed;
}

export type AdvanceResult = { httpStatus: number; body: Record<string, unknown> };

function jobToForm(job: WebJob): ParsedForm {
  return {
    title: job.title,
    description: "",
    questions: job.questions as ParsedQuestion[],
    viewUrl: job.view_url,
    submitUrl: job.submit_url,
    numSections: job.num_sections,
    collectsEmail: job.collects_email ?? false,
  };
}

/**
 * Reembolso al cerrar un job:
 * - Pagado: se devuelven las respuestas no enviadas (rechazadas o sin intentar).
 * - Gratis: la bienvenida es UN solo envío. Si no llegó NINGUNA respuesta
 *   (Google rechazó todo, IA caída, envío trabado) se devuelve completa para
 *   que pueda arreglar su formulario y reintentar: no obtuvo nada. Si llegó
 *   al menos una, la bienvenida se usó y lo demás se pierde.
 */
async function refundOnFinish(job: WebJob, sent: number) {
  try {
    if (job.is_paid) {
      const unsent = job.total - sent;
      if (unsent > 0) await addCredits(job.user_id, unsent);
    } else if (sent === 0 && job.free_credits_spent > 0) {
      await spendCredits(job.user_id, 0, -job.free_credits_spent);
    }
  } catch (e) {
    console.error(`[job] reembolso falló para job ${job.id}:`, e);
  }
}

/** Lo que `refundOnFinish` devolvería (para informarlo en la respuesta). */
function refundAmount(job: WebJob, sent: number): number {
  if (job.is_paid) return Math.max(0, job.total - sent);
  return sent === 0 ? job.free_credits_spent : 0;
}

/** La causa más repetida entre los rechazos (para la ventana de ayuda). */
function mainFailCode(failures: FailureDetail[]): FailureCode | null {
  const counts = new Map<FailureCode, number>();
  for (const f of failures) if (f.code) counts.set(f.code, (counts.get(f.code) ?? 0) + 1);
  let best: FailureCode | null = null;
  for (const [code, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = code;
  return best;
}

/**
 * El envío se canceló (cliente o admin) MIENTRAS este paso mandaba un lote.
 * La cancelación ya devolvió el saldo contando solo `job.sent`, pero las
 * respuestas de este lote que llegaron a Google también se usaron: se anotan
 * en el envío y se cobran de vuelta. Sin esto, cancelar a mitad de lote daba
 * hasta 60 respuestas gratis por vez (y con la bienvenida, envíos gratis
 * infinitos: con 0 enviadas se devolvía todo).
 * Este paso tiene el candado del envío, así que nadie más tocó `sent`.
 */
async function settleCancelledBatch(job: WebJob, okInBatch: number, failedInBatch: number): Promise<void> {
  if (okInBatch <= 0) return;
  const supa = db();
  try {
    await supa
      .from("web_jobs")
      .update({ sent: job.sent + okInBatch, failed: job.failed + failedInBatch })
      .eq("id", job.id)
      .neq("status", "processing");
    let charged = 0;
    if (job.is_paid) {
      // Puede dejar el saldo en negativo si ya lo gastó: es lo que realmente usó.
      await addCredits(job.user_id, -okInBatch);
      charged = okInBatch;
    } else if (job.sent === 0 && job.free_credits_spent > 0) {
      // La cancelación devolvió toda la bienvenida (creía que no llegó nada).
      // Puede que esa devolución aún no se haya escrito: se reintenta una vez.
      for (let i = 0; i < 2 && !charged; i++) {
        if (i) await new Promise((r) => setTimeout(r, 2_000));
        const r = await spendCredits(job.user_id, 0, job.free_credits_spent);
        if (r) charged = job.free_credits_spent;
      }
    }
    await audit({
      action: "job.cancel_mid_batch",
      level: "security",
      userId: job.user_id,
      target: job.id,
      details: { title: job.title, is_paid: job.is_paid, delivered_in_batch: okInBatch, charged_back: charged, sent_before: job.sent },
      meta: { ip: "", country: "", userAgent: "", path: "" },
    });
  } catch (e) {
    console.error(`[job] no se pudo cobrar el lote cancelado del job ${job.id}:`, e);
  }
}

/**
 * Pasa el job a un estado final una sola vez (aunque haya dos ticks a la vez) y reembolsa.
 * Devuelve false si otro (una cancelación) lo cerró antes.
 */
async function finishJob(job: WebJob, patch: Partial<WebJob> & { status: WebJob["status"] }): Promise<boolean> {
  const safePatch = await onlyExisting("web_jobs", { ...patch, finished_at: new Date().toISOString() }, ["fail_code"]);
  const { data: won } = await db()
    .from("web_jobs")
    .update(safePatch)
    .eq("id", job.id)
    .eq("status", "processing")
    .select("id")
    .maybeSingle();
  if (!won) return false;
  const sent = patch.sent ?? job.sent;
  const failed = patch.failed ?? job.failed;
  await refundOnFinish(job, sent);
  const back = refundAmount(job, sent);
  await audit({
    action: patch.status === "done" ? "job.done" : "job.failed",
    level: patch.status === "done" ? "info" : "warn",
    userId: job.user_id,
    target: job.id,
    details: {
      title: job.title,
      total: job.total,
      sent,
      failed,
      refunded: back,
      is_paid: job.is_paid,
      fail_code: patch.fail_code ?? null,
      reason: patch.moderation_reason ?? "",
    },
    meta: { ip: "", country: "", userAgent: "", path: "" },
  });
  const failures = (patch.failure_details ?? job.failure_details ?? []) as FailureDetail[];
  const lastHint = failures.length ? failures[failures.length - 1].hint : "";
  const done = patch.status === "done";
  await sendServiceEmail(job.user_id, done ? "job_done" : "job_failed", (tr, date) => {
    const title = job.title || tr("tu formulario");
    const name = escapeHtml(title);
    return {
      subject: done ? tr("Listo: {n} respuestas llegaron a {title}", { n: sent, title }) : tr("Tu envío no se completó: {title}", { title }),
      title: done ? tr("Llegaron {n} de {t} respuestas", { n: sent, t: job.total }) : tr("Tu envío no se completó"),
      bodyHtml:
        (done
          ? tr("<p>Terminamos el envío de prueba a <strong>{name}</strong>. Ya puedes revisar el resumen de respuestas en tu Google Form.</p>", { name })
          : tr("<p>No pudimos completar el envío a <strong>{name}</strong>.</p>", { name })) +
        summaryTable([
          [tr("Formulario"), name],
          [tr("Inicio"), escapeHtml(date(job.started_at || job.created_at))],
          [tr("Fin"), escapeHtml(date())],
          [tr("Enviadas"), `<span style="color:#0B8A5F">${tr("{s} de {t}", { s: sent, t: job.total })}</span>`],
          ...(failed > 0 ? ([[tr("Rechazadas por Google"), `<span style="color:#9A2A20">${failed}</span>`]] as [string, string][]) : []),
          [tr("Tipo"), job.is_paid ? tr("Pagado ({n} créditos)", { n: job.credits_spent }) : tr("Gratis (bienvenida)")],
          ...(back > 0
            ? ([[tr("Te devolvimos"), job.is_paid ? tr("{n} créditos", { n: back }) : tr("{n} respuestas gratis", { n: back })]] as [string, string][])
            : []),
        ]) +
        (!done || failed > 0
          ? (patch.moderation_reason ? tr("<p><strong>Qué pasó:</strong> {why}</p>", { why: escapeHtml(String(patch.moderation_reason)) }) : "") +
            (lastHint ? tr("<p><strong>Cómo arreglarlo:</strong> {hint}</p>", { hint: escapeHtml(lastHint) }) : "")
          : "") +
        (job.is_paid && sent > 0 ? tr("<p>Como cliente premium puedes descargar todas las respuestas en Excel desde Mi cuenta.</p>") : ""),
      cta: { label: done ? tr("Probar otro formulario") : tr("Ver qué falló y reintentar"), url: `${siteUrl()}/` },
    };
  });
  await notifyUser(job.user_id, (tr) => ({
    kind: done ? "job_done" : "job_failed",
    title: done
      ? tr("Envío terminado: {s} de {t} respuestas", { s: sent, t: job.total })
      : tr("Tu envío no se completó ({s} de {t})", { s: sent, t: job.total }),
    body:
      `${job.title || tr("Tu formulario")}.` +
      (failed > 0 ? tr(" {n} rechazadas por Google.", { n: failed }) : "") +
      (back > 0 ? (job.is_paid ? tr(" Te devolvimos {n} créditos.", { n: back }) : tr(" Te devolvimos {n} respuestas gratis.", { n: back })) : ""),
    link: "/",
  }));
  return true;
}

/**
 * Corre `fn` con concurrencia limitada y deja de EMPEZAR ítems nuevos al
 * pasar `deadline`. Lo devuelto es siempre un prefijo contiguo del lote.
 */
async function runPool<T, R>(
  items: T[],
  limit: number,
  deadline: number,
  fn: (item: T, i: number) => Promise<R>,
  stop: () => Promise<boolean> = async () => false
): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && Date.now() < deadline) {
        // Antes de cada respuesta: si el envío se canceló, no sale ninguna más.
        if (await stop()) return;
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out.slice(0, next);
}

/**
 * El cliente cancela su envío (en fila o enviando). Atómico: solo si sigue
 * activo. Desde ese momento ningún paso (navegador o worker) envía nada más:
 * el worker solo toma envíos activos y un paso en curso lo detecta en ≤3 s.
 * Se devuelve lo no enviado con las mismas reglas que al terminar.
 */
export async function cancelJob(job: WebJob, reason = "Cancelaste el envío."): Promise<{ ok: boolean; refunded: number; sent: number }> {
  const patch = await onlyExisting(
    "web_jobs",
    { status: "failed", moderation_reason: reason, finished_at: new Date().toISOString(), tick_lock_until: null },
    ["tick_lock_until"]
  );
  const { data: won } = await db()
    .from("web_jobs")
    .update(patch)
    .eq("id", job.id)
    .eq("user_id", job.user_id)
    .in("status", ["queued", "processing"])
    .select("sent")
    .maybeSingle<{ sent: number }>();
  if (!won) return { ok: false, refunded: 0, sent: job.sent };
  const sent = won.sent ?? job.sent;
  await refundOnFinish(job, sent);
  const refunded = refundAmount(job, sent);
  await audit({
    action: "job.cancel_user",
    level: "info",
    userId: job.user_id,
    target: job.id,
    details: { title: job.title, total: job.total, sent, refunded, is_paid: job.is_paid, was: job.status },
  });
  return { ok: true, refunded, sent };
}

export function statusPayload(job: WebJob, extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: job.status,
    sent: job.sent,
    failed: job.failed,
    total: job.total,
    generated: (job.profiles ?? []).length,
    queuePosition: 0,
    failures: (job.failure_details ?? []).slice(-5),
    failCode: job.fail_code ?? null,
    isPaid: job.is_paid,
    ...extra,
  };
}

/** Avanza un paso el envío. Seguro de llamar desde varios lugares a la vez. */
export async function advanceJob(job: WebJob): Promise<AdvanceResult> {
  const supa = db();
  const ok = (body: Record<string, unknown>): AdvanceResult => ({ httpStatus: 200, body });

  // Un solo tick a la vez por job: con dos pestañas, dos máquinas o el
  // worker a la vez, dos ticks tomaban el mismo lote y mandaban respuestas
  // DUPLICADAS a Google.
  let lockRelease: { tick_lock_until?: null; progress_at?: string } = {};
  let progressSupported = false;
  if (job.status === "processing") {
    const now = new Date();
    const { data: locked, error: lockErr } = await supa
      .from("web_jobs")
      .update({ tick_lock_until: new Date(now.getTime() + LOCK_MS).toISOString() })
      .eq("id", job.id)
      .or(`tick_lock_until.is.null,tick_lock_until.lt.${now.toISOString()}`)
      .select("id");
    // Si la columna aún no existe (schema sin re-ejecutar), se sigue sin lock.
    if (!lockErr && !locked?.length) return ok(statusPayload(job, { phase: "busy" }));
    if (!lockErr) {
      lockRelease = { tick_lock_until: null };
      progressSupported = "progress_at" in job;
    }
  }

  if (job.status === "queued") {
    // Fila gratis en pausa: el envío gratis que esperaba se cierra y se le
    // devuelven sus respuestas al instante (sin seguir esperando ni consultando).
    if (!job.is_paid) {
      const pauseQ = await pauseState();
      if (pauseQ.free && !pauseQ.all) {
        const r = await cancelJob(job, "Las respuestas gratis no están disponibles en este momento. Con créditos tu envío sale al instante, sin fila.");
        return ok(statusPayload({ ...job, status: "failed" }, { reason: "Las respuestas gratis no están disponibles en este momento. Con créditos tu envío sale al instante, sin fila.", refunded: r.refunded, freeUnavailable: true }));
      }
    }
    const claimed = await claimSlot(job);
    const queuePosition = await getQueuePosition(claimed);
    const pause = await pauseState();
    return ok(
      statusPayload(claimed, {
        queuePosition,
        paused: pause.all || (!job.is_paid && pause.free),
        pauseMessage: pause.message || undefined,
        lostTurns: claimed.lost_turns ?? 0,
        promoted: (claimed.priority ?? 0) > 0,
      })
    );
  }

  if (job.status !== "processing") {
    return ok(statusPayload(job, { reason: job.moderation_reason || undefined }));
  }

  // Sistema en pausa: el envío en curso espera sin perder nada. Se marca
  // como "con avance" para que la espera no cuente como envío trabado.
  const pause = await pauseState();
  if (pause.all) {
    await supa
      .from("web_jobs")
      .update({ ...lockRelease, ...(progressSupported ? { progress_at: new Date().toISOString() } : {}) })
      .eq("id", job.id);
    return ok(statusPayload(job, { phase: "paused", paused: true, pauseMessage: pause.message || undefined }));
  }

  const lastProgress = Date.parse(job.progress_at || job.started_at || job.created_at);
  // Envío repartido en el tiempo: entre respuesta y respuesta hay espera
  // normal; solo está trabado si pasa mucho más que ese intervalo.
  const spreadGapMs = (job.spread_minutes ?? 0) > 0 ? ((job.spread_minutes ?? 0) * 60_000) / Math.max(1, job.total) : 0;
  const stuckAfter = (job.progress_at ? STUCK_WITHOUT_PROGRESS_MS : STUCK_FALLBACK_MS) + spreadGapMs * 2;
  if (Date.now() - lastProgress > stuckAfter) {
    const back = refundAmount(job, job.sent);
    const reason =
      back > 0
        ? `El envío se detuvo después de ${job.sent} respuesta(s). Te devolvimos ${back} ${job.is_paid ? "créditos" : "respuestas gratis"}.`
        : `El envío se detuvo después de ${job.sent} respuesta(s).`;
    await finishJob(job, { status: job.sent > 0 ? "done" : "failed", moderation_reason: reason });
    return ok(statusPayload({ ...job, status: job.sent > 0 ? "done" : "failed" }, { reason, refunded: back }));
  }

  // Preparar con IA tiene su propio límite (AI_MAX_SECONDS + margen); al crear
  // el envío ya se rechazan los que no caben. Si igual se pasa, se devuelve todo
  // lo no enviado.
  if ((job.profiles ?? []).length < job.total && job.started_at && Date.now() - Date.parse(job.started_at) > (AI_MAX_SECONDS + 120) * 1000) {
    const back = refundAmount(job, job.sent);
    const reason = "La IA tardó demasiado en preparar las respuestas. Te devolvimos lo que no se envió.";
    await finishJob(job, { status: job.sent > 0 ? "done" : "failed", moderation_reason: reason });
    return ok(statusPayload({ ...job, status: job.sent > 0 ? "done" : "failed" }, { reason, refunded: back }));
  }

  // Tope de duración del ENVÍO a Google (5 min hasta 25 preguntas, 10 min el
  // resto), contado desde la primera respuesta: lo que no salió a tiempo se
  // corta y se devuelve. Así ningún envío ocupa el servidor.
  const capMin = maxJobMinutes((job.questions ?? []).length);
  const sentFrom = sendStart(job);
  if (sentFrom && Date.now() - Date.parse(sentFrom) > capMin * 60_000 + DEADLINE_GRACE_MS) {
    const back = refundAmount(job, job.sent);
    const unit = job.is_paid ? "créditos" : "respuestas gratis";
    const reason =
      back > 0
        ? `El envío llegó a su tiempo máximo (${capMin} min) después de ${job.sent} respuesta(s). Te devolvimos ${back} ${unit}.`
        : `El envío llegó a su tiempo máximo (${capMin} min) después de ${job.sent} respuesta(s).`;
    await finishJob(job, { status: job.sent > 0 ? "done" : "failed", moderation_reason: reason });
    return ok(statusPayload({ ...job, status: job.sent > 0 ? "done" : "failed" }, { reason, refunded: back }));
  }

  if (progressSupported) lockRelease.progress_at = new Date().toISOString();

  const tickStart = Date.now();
  const form = jobToForm(job);
  const aiInvolved = job.is_paid && needsAi(form.questions, job.q_config);

  // ── Fase 1: generar perfiles ───────────────────────────────────────
  const generatedSoFar = job.profiles ?? [];
  if (generatedSoFar.length < job.total) {
    const remaining = job.total - generatedSoFar.length;
    // Defensa en profundidad: un envío gratis nunca usa la IA.
    const qConfig = job.is_paid
      ? job.q_config
      : Object.fromEntries(
          Object.entries(job.q_config ?? {}).map(([k, v]) => [k, v?.mode === "ai" ? { ...v, mode: "random" as const } : v])
        );
    // Para que el banco de IA no repita respuestas dentro de este envío.
    const usedAnswers = Object.fromEntries(
      (form.questions as ParsedQuestion[]).map((q) => [q.entry, generatedSoFar.map((p) => p[q.entry]).filter(Boolean)])
    );
    // Sin IA se genera todo de una vez. Con IA, varios lotes en paralelo.
    const size = aiInvolved ? aiChunkSize(form.questions, qConfig ?? {}) : remaining;
    const parallel = aiInvolved ? Math.max(1, Math.min(MAX_PARALLEL_AI, await healthyKeyCount())) : 1;
    const cancelled = cancelWatch(job.id);
    const chunk: Record<string, string>[] = [];
    try {
      // Rondas de `parallel` llamadas a la vez mientras quede tiempo en este
      // paso; lo de cada ronda se guarda enseguida (si el paso se corta, no se pierde).
      do {
        const have = generatedSoFar.length + chunk.length;
        const left = job.total - have;
        const lots: { start: number; n: number }[] = [];
        for (let s = 0; s < left && lots.length < parallel; s += size) lots.push({ start: have + s, n: Math.min(size, left - s) });
        const settled = await Promise.allSettled(
          lots.map((l) =>
            generateProfiles(form, {
              nProfiles: l.n,
              qConfig,
              language: job.language,
              customInstructions: job.custom_instructions,
              startIndex: l.start,
              usedAnswers,
              fixedRows: Array.isArray(job.data_rows) ? job.data_rows.slice(l.start, l.start + l.n) : undefined,
              ownerId: job.user_id,
            })
          )
        );
        // Lo que salió se guarda aunque otro lote falle; solo si fallan todos es error.
        const got = settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
        if (!got.length) {
          if (chunk.length) break; // ya hay algo de rondas anteriores: se reintenta en el próximo paso
          throw (settled.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
        }
        chunk.push(...got);
        if (await cancelled()) return ok(statusPayload({ ...job, status: "failed" }, { phase: "cancelled" }));
        if (aiInvolved && generatedSoFar.length + chunk.length < job.total) {
          await supa
            .from("web_jobs")
            .update({ profiles: [...generatedSoFar, ...chunk].slice(0, job.total), ...(progressSupported ? { progress_at: new Date().toISOString() } : {}) })
            .eq("id", job.id)
            .eq("status", "processing");
        }
      } while (aiInvolved && generatedSoFar.length + chunk.length < job.total && Date.now() - tickStart < GEN_TICK_BUDGET_MS);
    } catch (e) {
      const reason = e instanceof Error ? e.message : "Fallo generando respuestas";
      console.error(`[job] generateProfiles falló para job ${job.id}:`, reason);
      const friendly = /429|rate limit|tokens per/i.test(reason)
        ? "La IA está saturada en este momento. Se te devolvieron los créditos: intenta de nuevo en unos minutos o usa Aleatorio/Fijo."
        : "No se pudieron generar las respuestas con IA. Se te devolvieron los créditos; intenta de nuevo.";
      await finishJob(job, { status: "failed", moderation_reason: friendly });
      return { httpStatus: 502, body: { ok: false, status: "failed", error: friendly, reason: friendly } };
    }
    const profiles = [...generatedSoFar, ...chunk].slice(0, job.total);
    await supa.from("web_jobs").update({ profiles, ...lockRelease }).eq("id", job.id).eq("status", "processing");
    return ok(statusPayload({ ...job, profiles }, { phase: "generating", generated: profiles.length }));
  }

  // ── Fase 2: enviar a Google ────────────────────────────────────────
  const alreadyDone = job.sent + job.failed;
  // Lapso de envío: las respuestas se reparten parejo en `spread_minutes`
  // (contando desde que empezó a enviar). Si ya va al día, espera sin gastar.
  let room = SUBMIT_BATCH;
  const spread = job.spread_minutes ?? 0;
  if (spread > 0 && sentFrom) {
    const elapsed = (Date.now() - Date.parse(sentFrom)) / 60_000;
    room = Math.min(SUBMIT_BATCH, spreadDue(job) - alreadyDone);
    if (room <= 0) {
      // La siguiente respuesta toca cuando elapsed ≥ alreadyDone × spread / total.
      const nextInMin = Math.max(1, Math.ceil((alreadyDone * spread) / job.total - elapsed));
      await supa
        .from("web_jobs")
        .update({ ...lockRelease, ...(progressSupported ? { progress_at: new Date().toISOString() } : {}) })
        .eq("id", job.id);
      return ok(statusPayload(job, { phase: "spreading", nextInMin, spreadMinutes: spread }));
    }
  }
  const batch = generatedSoFar.slice(alreadyDone, alreadyDone + room);

  const cancelled = cancelWatch(job.id);
  const results: SubmitResult[] = await runPool(batch, SUBMIT_CONCURRENCY, tickStart + SUBMIT_BUDGET_MS, (profile) => submitOne(form, profile, { realEmails: job.real_emails === true }), cancelled);
  const okInBatch = results.filter((r) => r.ok).length;
  const failedInBatch = results.length - okInBatch;
  // Cancelado durante el paso: la cancelación ya devolvió el saldo sin contar
  // este lote; lo que sí llegó a Google se anota y se cobra.
  if (await cancelled()) {
    await settleCancelledBatch(job, okInBatch, failedInBatch);
    return ok(statusPayload({ ...job, status: "failed" }, { phase: "cancelled" }));
  }

  // Google pidió el correo del encuestado y el formulario no lo mostraba al
  // leerlo: se marca y el mismo lote se reintenta con correo en el próximo
  // tick (no cuenta como rechazo).
  if (!job.collects_email && results.some((r) => r.needsEmail) && (await hasColumn("web_jobs", "collects_email"))) {
    await supa
      .from("web_jobs")
      .update({ collects_email: true, ...lockRelease })
      .eq("id", job.id)
      .eq("status", "processing");
    return ok(statusPayload(job, { phase: "sending" }));
  }

  let sent = job.sent;
  let failed = job.failed;
  const failures: FailureDetail[] = [...(job.failure_details ?? [])];
  results.forEach((r, i) => {
    if (r.ok) {
      sent++;
      return;
    }
    failed++;
    failures.push({
      index: alreadyDone + i + 1,
      status: r.status,
      question: r.detail?.question ?? "",
      message: r.detail?.message ?? `Google respondió ${r.status || "sin conexión"}`,
      hint: failureHint(form, r),
      code: failureCode(form, r),
    });
  });
  const failureDetails = failures.slice(-MAX_FAILURE_DETAILS);
  const failFast = sent === 0 && failed >= FAIL_FAST_AFTER;
  // Hora de cada respuesta de este lote (va al Excel). Solo si existe la columna.
  const nowIso = new Date().toISOString();
  const times = (await hasColumn("web_jobs", "response_times"))
    ? { response_times: [...(job.response_times ?? []).slice(0, alreadyDone), ...results.map(() => nowIso)] }
    : {};

  if (sent + failed >= job.total || failFast) {
    const status = sent === 0 ? "failed" : "done";
    const code = mainFailCode(failureDetails);
    const lastHint = failureDetails.length ? failureDetails[failureDetails.length - 1].hint : "";
    const reason =
      sent === 0 && failureDetails.length
        ? `${failFast && failed < job.total ? `Detuvimos el envío: las primeras ${failed} respuestas fueron rechazadas por Google. ` : "Google rechazó todas las respuestas. "}${lastHint}`
        : undefined;
    const won = await finishJob(job, {
      status,
      sent,
      failed,
      failure_details: failureDetails,
      ...times,
      ...(status === "failed" && code ? { fail_code: code } : {}),
      ...(reason ? { moderation_reason: reason } : {}),
    });
    // Se canceló justo después de revisar (el aviso de cancelación se mira cada 3 s).
    if (!won) {
      await settleCancelledBatch(job, okInBatch, failedInBatch);
      return ok(statusPayload({ ...job, status: "failed" }, { phase: "cancelled" }));
    }
    return ok(
      statusPayload(
        { ...job, status, sent, failed, failure_details: failureDetails, fail_code: status === "failed" ? code : null },
        { reason, refunded: refundAmount(job, sent) }
      )
    );
  }

  const { data: saved, error: saveErr } = await supa
    .from("web_jobs")
    .update({ sent, failed, failure_details: failureDetails, ...times, ...lockRelease })
    .eq("id", job.id)
    .eq("status", "processing")
    .select("id");
  // Sin error y sin fila: se canceló entre la última revisión y este guardado.
  if (!saveErr && !saved?.length) {
    await settleCancelledBatch(job, okInBatch, failedInBatch);
    return ok(statusPayload({ ...job, status: "failed" }, { phase: "cancelled" }));
  }
  return ok(statusPayload({ ...job, sent, failed, failure_details: failureDetails }, { phase: "sending" }));
}
