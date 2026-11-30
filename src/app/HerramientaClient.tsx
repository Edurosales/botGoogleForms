"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { maxJobMinutes, SPREAD_OPTIONS, SUPPORTED_LANGUAGES } from "@/lib/webConfig";
import DataImport, { type DataSet } from "./DataImport";
import { detectLanguage } from "@/lib/langDetect";
import { AI_LANGUAGE, legalHref } from "@/lib/i18n";
import { Rich, useLang } from "./LangProvider";
import { SignInCard } from "./SignIn";
import FailHelp, { isFailCode, type FailCode } from "./FailHelp";
import { announceBalanceChange, formatPhone, useDailyLimits, useMe, usePublicSettings, whatsappLink, SoftwareButton } from "./clientData";
import ExportButton from "./ExportButton";
import LiveQueue from "./LiveQueue";
import { type Mode, type QConf, type QConfMap } from "./QuestionEditors";
import { QuestionControls } from "./QuestionControls";
import PresetsBar from "./PresetsBar";
import { QuestionRules } from "./QuestionRules";
import FlowSummary, { sectionGates } from "./FlowSummary";
import { ageKind, detectFollowUps } from "@/lib/coherence";

type Validation = {
  kind?: string;
  type?: string;
  min?: number | string;
  max?: number | string;
  pattern?: string;
  message?: string;
  description?: string;
  text?: string;
};

interface QuestionView {
  entry: string;
  title: string;
  type: number;
  typeName: string;
  options: string[];
  required: boolean;
  validation?: Validation | null;
  /** Sección del formulario (1 = la primera) y a qué sección lleva cada opción. */
  section?: number;
  jumps?: Record<string, number> | null;
}

interface FormView {
  /** ID estable del formulario (para configuraciones guardadas). */
  formId?: string | null;
  title: string;
  description: string;
  numSections: number;
  /** Google pide el correo del encuestado ("Recopilar correos"). */
  collectsEmail?: boolean;
  questions: QuestionView[];
}

type Rec = { mode?: Mode; value?: string; reason?: string; prompt?: string };
type Warning = { code: string; message: string };
type Failure = { index?: number; status?: number; question?: string; message?: string; hint?: string; code?: string };

type Step = "input" | "parseError" | "preview" | "queued" | "processing" | "done" | "failed";

type JobState = {
  jobId: string;
  sent: number;
  failed: number;
  total: number;
  queuePosition: number;
  isPaid: boolean;
  failures: Failure[];
  reason: string;
  /** Respuestas ya preparadas (antes de enviarlas a Google). */
  generated?: number;
  /** Envío repartido en el tiempo: minutos hasta la próxima respuesta. */
  spreadNextMin?: number;
  spreadMinutes?: number;
  /** Causa principal si falló (ventana de ayuda). */
  failCode?: string | null;
};

type SavedDraft = {
  url: string;
  total: number;
  language: string;
  customInstructions: string;
  qConfig: QConfMap;
  /** Correo de quien lo guardó (null = sin sesión, para el login que viene). */
  owner?: string | null;
  savedAt?: number;
};

export const DRAFT_KEY = "formsbot_tool_draft";
// Un borrador sirve para volver de iniciar sesión o de pagar; en una
// computadora compartida no debe aparecerle a otra persona más tarde.
const DRAFT_TTL_MS = 30 * 60_000;
// El worker en la nube avanza el envío; el navegador solo consulta el estado.
const POLL_MS = 4000;

/** Explicación y arreglo por cada motivo por el que un formulario no se puede leer. */
const PARSE_HELP: Record<string, { title: string; fix: string }> = {
  INVALID_URL: {
    title: "Eso no parece un link de formulario",
    fix: "En Google Forms pulsa Enviar, elige el ícono de enlace y copia el link completo.",
  },
  NOT_GOOGLE_FORM: {
    title: "Solo aceptamos formularios de Google",
    fix: "El link debe empezar con docs.google.com/forms o forms.gle.",
  },
  NOT_PUBLIC: {
    title: "El formulario pide iniciar sesión",
    fix: "En Google Forms ve a Configuración, Respuestas, y desactiva la opción que restringe a usuarios de tu organización o que obliga a iniciar sesión.",
  },
  CLOSED: {
    title: "El formulario no está aceptando respuestas",
    fix: "En la pestaña Respuestas de tu formulario activa Aceptar respuestas y vuelve a intentarlo.",
  },
  NOT_FOUND: {
    title: "No encontramos ese formulario",
    fix: "Puede que se haya borrado o que el link esté incompleto. Cópialo de nuevo desde Google Forms.",
  },
  COLLECTS_EMAIL: {
    title: "El formulario recolecta correos verificados",
    fix: "Ese dato exige una cuenta de Google real por respuesta. En Configuración, Respuestas, cambia Recopilar correos a No recopilar o a Respuesta del usuario.",
  },
  FILE_UPLOAD: {
    title: "El formulario tiene una pregunta para subir archivos",
    fix: "Las preguntas de subir archivo obligan a iniciar sesión con Google. Quítala o haz una copia del formulario sin ella.",
  },
  FETCH_FAILED: {
    title: "Google no respondió",
    fix: "Puede ser algo temporal. Espera unos segundos y vuelve a intentarlo.",
  },
  TOO_MANY_QUESTIONS_WEB: {
    title: "El formulario es demasiado grande para el servicio web",
    fix: "El servicio web llena formularios de hasta 60 preguntas. FormsBot para Windows no tiene límite de preguntas ni de respuestas.",
  },
};

function validationHint(v: Validation | null | undefined, tr: (es: string, vars?: Record<string, string | number>) => string): string {
  if (!v) return "";
  const text = v.description || v.message || v.text;
  if (text) return text;
  const hasMin = v.min !== undefined && v.min !== null && v.min !== "";
  const hasMax = v.max !== undefined && v.max !== null && v.max !== "";
  if (hasMin && hasMax) return tr("Google exige un valor entre {min} y {max}.", { min: String(v.min), max: String(v.max) });
  if (hasMin) return tr("Google exige un valor mínimo de {min}.", { min: String(v.min) });
  if (hasMax) return tr("Google exige un valor máximo de {max}.", { max: String(v.max) });
  if (v.pattern) return tr("Google valida el formato de esta respuesta.");
  return "";
}

function sanitizeRecs(recs: Record<string, Rec>, questions: QuestionView[], aiAllowed: boolean): QConfMap {
  const out: QConfMap = {};
  for (const q of questions) {
    const r = recs[q.entry];
    let mode: Mode = r?.mode === "ai" || r?.mode === "fixed" || r?.mode === "random" ? r.mode : "random";
    if (mode === "ai" && !aiAllowed) mode = "random";
    if (mode === "fixed" && !(r?.value ?? "").trim()) mode = "random";
    out[q.entry] = { mode, value: mode === "fixed" ? r?.value ?? "" : "", prompt: r?.prompt ?? "" };
  }
  return out;
}

/**
 * El borrador solo vuelve para su dueño: el mismo correo, o quien inicia
 * sesión justo después de configurar sin cuenta. Vencido o ajeno, se descarta.
 */
function readDraft(email: string): SavedDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    const d = raw ? (JSON.parse(raw) as SavedDraft) : null;
    if (!d || !d.savedAt || Date.now() - d.savedAt > DRAFT_TTL_MS) return null;
    if (d.owner && d.owner.toLowerCase() !== email.toLowerCase()) return null;
    return d;
  } catch {
    return null;
  }
}

export default function HerramientaClient({ initialUrl = "", paidOrder = "" }: { initialUrl?: string; paidOrder?: string }) {
  const { me } = useMe();
  const { locale, tr } = useLang();
  const { limits: daily } = useDailyLimits(Boolean(me));
  /** Fecha del último envío de este formulario cuya configuración se aplicó sola. */
  const [restoredAt, setRestoredAt] = useState("");
  const settings = usePublicSettings();

  const [step, setStep] = useState<Step>("input");
  const [url, setUrl] = useState(initialUrl);
  const [analyzing, setAnalyzing] = useState(false);
  const [parseError, setParseError] = useState<{ code: string; reason: string } | null>(null);
  const [form, setForm] = useState<FormView | null>(null);
  const [warnings, setWarnings] = useState<Warning[]>([]);
  const [recs, setRecs] = useState<Record<string, Rec>>({});
  const [parsedMaxFree, setParsedMaxFree] = useState<number | null>(null);
  const [language, setLanguage] = useState<string>(SUPPORTED_LANGUAGES[0].code);
  const [total, setTotal] = useState(10);
  // "Usar mis datos": filas del cliente (no se guardan en el borrador del navegador).
  const [dataSet, setDataSet] = useState<DataSet | null>(null);
  /** Lapso de envío (minutos; 0 = lo antes posible). Solo con créditos. */
  const [spreadMinutes, setSpreadMinutes] = useState(0);
  /** Correo del encuestado con gmail/hotmail… (por defecto, dominios de ejemplo: Google no le escribe a nadie real). */
  const [realEmails, setRealEmails] = useState(false);
  const [customInstructions, setCustomInstructions] = useState("");
  const [qConfig, setQConfig] = useState<QConfMap>({});
  const [confirmUse, setConfirmUse] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ code: string; reason: string } | null>(null);
  const [aiSuggesting, setAiSuggesting] = useState(false);
  const [paidBanner, setPaidBanner] = useState(paidOrder);
  const [job, setJob] = useState<JobState | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [resumedTitle, setResumedTitle] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  /** Idioma detectado en el formulario (para avisar y preseleccionarlo). */
  const [detectedLang, setDetectedLang] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stoppedRef = useRef(false);
  const restoredRef = useRef(false);
  const prevStepRef = useRef(step);

  // Al cambiar de paso la tarjeta se acorta y la página quedaba desplazada
  // abajo (sobre los anuncios). Se lleva la tarjeta a la vista.
  useEffect(() => {
    if (prevStepRef.current === step) return;
    prevStepRef.current = step;
    const sheet = document.querySelector(".tool-page .sheet");
    if (sheet && sheet.getBoundingClientRect().top < 0) sheet.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [step]);

  const aiAllowed = !!me && me.credits >= total;
  const maxFreeQuestions = parsedMaxFree ?? settings.maxFreeQuestions;

  const saveDraft = useCallback(() => {
    try {
      localStorage.setItem(
        DRAFT_KEY,
        JSON.stringify({ url, total, language, customInstructions, qConfig, owner: me?.email ?? null, savedAt: Date.now() } satisfies SavedDraft)
      );
    } catch {
      /* sin localStorage: se pierde el borrador, aceptable */
    }
  }, [url, total, language, customInstructions, qConfig, me?.email]);

  // ── Leer un formulario ─────────────────────────────────────────
  const analyze = useCallback(
    async (targetUrl: string, keep: SavedDraft | null = null) => {
      const clean = targetUrl.trim();
      if (!clean) return;
      setAnalyzing(true);
      setParseError(null);
      setNotice(null);
      try {
        const res = await fetch("/api/web/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: clean }),
        });
        const data = await res.json().catch(() => ({}));
        if (!data.ok || !data.form) {
          setParseError({ code: String(data.code || ""), reason: String(data.reason || data.error || "") });
          setStep("parseError");
          return;
        }
        const f = data.form as FormView;
        const nextRecs: Record<string, Rec> = data.recommendations && typeof data.recommendations === "object" ? data.recommendations : {};
        setForm(f);
        setDataSet(null);
        setWarnings(Array.isArray(data.warnings) ? data.warnings : []);
        setRecs(nextRecs);
        if (data.limits?.maxFreeQuestions) setParsedMaxFree(Number(data.limits.maxFreeQuestions));
        const detected = detectLanguage([f.title, ...f.questions.map((q) => q.title)]);
        setDetectedLang(detected);
        if (keep) {
          setUrl(keep.url);
          setTotal(keep.total || 10);
          setLanguage(keep.language || detected || AI_LANGUAGE[locale]);
          setCustomInstructions(keep.customInstructions || "");
        } else {
          // Idioma del formulario si se reconoce; si no, el de la persona.
          setLanguage(detected || AI_LANGUAGE[locale]);
        }
        if (keep?.qConfig) {
          const merged: QConfMap = {};
          const fromRecs = sanitizeRecs(nextRecs, f.questions, true);
          for (const q of f.questions) merged[q.entry] = keep.qConfig[q.entry] ?? fromRecs[q.entry];
          setQConfig(merged);
        } else if (data.lastConfig && typeof data.lastConfig === "object" && data.lastConfig.qConfig) {
          // Ya usó este formulario antes: se aplica sola su última configuración
          // (solo en las preguntas que siguen existiendo).
          const last = data.lastConfig as { qConfig: QConfMap; total?: number; language?: string; customInstructions?: string; usedAt?: string };
          const fromRecs = sanitizeRecs(nextRecs, f.questions, aiAllowed);
          const merged: QConfMap = {};
          for (const q of f.questions) merged[q.entry] = last.qConfig[q.entry] ?? fromRecs[q.entry];
          setQConfig(merged);
          if (last.total) setTotal(Math.min(500, Math.max(1, Number(last.total) || 10)));
          if (last.language) setLanguage(last.language);
          if (typeof last.customInstructions === "string") setCustomInstructions(last.customInstructions);
          setRestoredAt(last.usedAt ?? "");
        } else {
          setQConfig(sanitizeRecs(nextRecs, f.questions, aiAllowed));
          setRestoredAt("");
        }
        setStep("preview");
      } catch {
        setParseError({ code: "FETCH_FAILED", reason: "" });
        setStep("parseError");
      } finally {
        setAnalyzing(false);
      }
    },
    [aiAllowed, locale]
  );

  // ── Restaurar borrador (al volver de Google o de pagar) o leer ?url= ──
  useEffect(() => {
    if (restoredRef.current || me === undefined) return;
    restoredRef.current = true;
    const draft = me ? readDraft(me.email) : null;
    if (draft?.url) {
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        /* nada */
      }
      // analyze() restaura url, cantidad, idioma y configuración del borrador al terminar de leer.
      queueMicrotask(() => void analyze(draft.url, draft));
    } else if (initialUrl) {
      queueMicrotask(() => void analyze(initialUrl));
    }
  }, [me, initialUrl, analyze]);

  // ── Volvió de pagar: aviso, saldo nuevo, URL limpia ──
  useEffect(() => {
    if (!paidOrder) return;
    announceBalanceChange();
    try {
      window.history.replaceState(null, "", "/");
    } catch {
      /* nada */
    }
  }, [paidOrder]);

  useEffect(() => {
    return () => {
      stoppedRef.current = true;
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, []);

  // ── Estado del envío ───────────────────────────────────────────
  const applyJobData = useCallback((jobId: string, d: Record<string, unknown>) => {
    setJob((prev) => ({
      jobId,
      sent: Number(d.sent ?? prev?.sent ?? 0),
      failed: Number(d.failed ?? prev?.failed ?? 0),
      total: Number(d.total ?? prev?.total ?? 0),
      queuePosition: Number(d.queuePosition ?? 0),
      isPaid: typeof d.isPaid === "boolean" ? d.isPaid : prev?.isPaid ?? false,
      failures: Array.isArray(d.failures) ? (d.failures as Failure[]) : prev?.failures ?? [],
      reason: typeof d.reason === "string" ? d.reason : prev?.reason ?? "",
      generated: typeof d.generated === "number" ? d.generated : prev?.generated,
      spreadNextMin: d.phase === "spreading" && typeof d.nextInMin === "number" ? d.nextInMin : undefined,
      spreadMinutes: typeof d.spreadMinutes === "number" ? d.spreadMinutes : prev?.spreadMinutes,
      failCode: typeof d.failCode === "string" ? d.failCode : prev?.failCode ?? null,
    }));
    const status = String(d.status || "");
    if (status === "queued") setStep("queued");
    else if (status === "processing") setStep("processing");
    else if (status === "done") {
      setStep("done");
      announceBalanceChange();
      return true;
    } else if (status === "failed" || status === "rejected") {
      setStep("failed");
      // Se abre sola la explicación de qué falló y cómo arreglarlo.
      if (status === "failed") setHelpOpen(true);
      announceBalanceChange();
      return true;
    }
    return false;
  }, []);

  const startPolling = useCallback(
    (jobId: string) => {
      if (pollRef.current) clearTimeout(pollRef.current);
      stoppedRef.current = false;
      let failStreak = 0;

      const tick = async () => {
        if (stoppedRef.current) return;
        let data: Record<string, unknown> = {};
        try {
          const res = await fetch(`/api/web/jobs/${jobId}/tick`, { method: "POST" });
          data = await res.json();
        } catch {
          data = { ok: false };
        }
        if (stoppedRef.current) return;
        if (!data.ok) {
          failStreak++;
          if (failStreak >= 3) {
            stoppedRef.current = true;
            setJob((prev) => (prev ? { ...prev, reason: String(data.reason || data.error || tr("No se pudo completar el envío.")) } : prev));
            setStep("failed");
            return;
          }
          pollRef.current = setTimeout(tick, POLL_MS);
          return;
        }
        failStreak = 0;
        // El siguiente tick solo se programa cuando este terminó, para que nunca haya dos en vuelo.
        if (applyJobData(jobId, data)) {
          stoppedRef.current = true;
          return;
        }
        // En fila la posición llega en vivo por LiveQueue: aquí basta un sondeo lento.
        pollRef.current = setTimeout(tick, data.status === "queued" ? 10_000 : POLL_MS);
      };

      void tick();
    },
    [applyJobData, tr]
  );

  // ── Retomar un envío en curso ──────────────────────────────────
  // Si el cliente cerró la pestaña (o vuelve desde otro dispositivo), el
  // envío siguió en la nube: al volver se busca en el servidor y se muestra
  // su avance real en vez de la pantalla vacía.
  const resumeCheckedRef = useRef(false);
  useEffect(() => {
    if (!me || resumeCheckedRef.current || step !== "input") return;
    resumeCheckedRef.current = true;
    (async () => {
      try {
        const list = await fetch("/api/web/jobs", { cache: "no-store" }).then((r) => r.json());
        const active = (list?.jobs ?? []).find((j: { status?: string }) => j.status === "queued" || j.status === "processing");
        if (!active?.id) return;
        const d = await fetch(`/api/web/jobs/${active.id}`, { cache: "no-store" }).then((r) => r.json());
        if (!d?.ok) return;
        setResumedTitle(String(active.title || d.title || ""));
        applyJobData(String(active.id), d);
        if (d.status === "queued" || d.status === "processing") startPolling(String(active.id));
      } catch {
        /* sin envío que retomar */
      }
    })();
  }, [me, step, applyJobData, startPolling]);

  async function cancelCurrentJob() {
    if (!job || cancelling) return;
    if (!window.confirm(tr("¿Cancelar el envío? Se detiene al instante y te devolvemos lo que no se envió."))) return;
    setCancelling(true);
    try {
      const res = await fetch(`/api/web/jobs/${job.jobId}/cancel`, { method: "POST" });
      const d = await res.json().catch(() => ({}));
      if (d?.ok) {
        // Se deja de consultar y se muestra el resultado (sin la ayuda de errores).
        stoppedRef.current = true;
        if (pollRef.current) clearTimeout(pollRef.current);
        setJob((prev) => (prev ? { ...prev, sent: Number(d.sent ?? prev.sent), reason: tr("Cancelaste el envío.") } : prev));
        setStep("failed");
        setHelpOpen(false);
        announceBalanceChange();
      } else if (res.status === 409) {
        await refreshJob();
      } else {
        window.alert(tr(String(d?.reason || "No se pudo cancelar. Intenta de nuevo.")));
      }
    } catch {
      window.alert(tr("No se pudo cancelar. Intenta de nuevo."));
    } finally {
      setCancelling(false);
    }
  }

  async function refreshJob() {
    if (!job) return;
    setRefreshing(true);
    try {
      const res = await fetch(`/api/web/jobs/${job.jobId}`, { cache: "no-store" });
      const d = await res.json();
      if (d?.ok) applyJobData(job.jobId, d);
    } catch {
      /* el polling sigue igual */
    } finally {
      setRefreshing(false);
    }
  }

  // ── Configuración ──────────────────────────────────────────────
  // Sin créditos comprados suficientes la IA no está disponible: esas preguntas
  // se tratan como aleatorio (y vuelven a IA solas si luego compra créditos).
  const effectiveQ = useMemo<QConfMap>(() => {
    if (aiAllowed || me === undefined) return qConfig;
    const next: QConfMap = {};
    for (const [k, v] of Object.entries(qConfig)) next[k] = v.mode === "ai" ? { ...v, mode: "random" } : v;
    return next;
  }, [qConfig, aiAllowed, me]);
  const usesAi = useMemo(() => Object.values(effectiveQ).some((c) => c.mode === "ai"), [effectiveQ]);
  // Lo que el bot ajusta solo en cada respuesta (ver lib/coherence.ts), para
  // decírselo al cliente en la pregunta: "solo si marcan Otro", "misma edad".
  const autoLinks = useMemo(() => {
    const qs = (form?.questions ?? []) as never as Parameters<typeof detectFollowUps>[0];
    const follows = new Map(detectFollowUps(qs).map((f) => [f.entry, f]));
    const ages = qs.filter((q) => ageKind(q));
    return { follows, ages: new Set(ages.length >= 2 ? ages.map((q) => q.entry) : []) };
  }, [form]);
  const tooManyQuestions = !!form && form.questions.length > maxFreeQuestions;
  const needsPaid = usesAi || tooManyQuestions;
  // El servidor no mezcla saldos: un envío sale entero de las respuestas
  // gratis (si alcanzan y no requiere pago) o entero de los créditos.
  const enough = me ? (!needsPaid && me.freeCredits >= total) || me.credits >= total : false;
  const available = me ? (!needsPaid && me.freeCredits >= total ? me.freeCredits : me.credits) : 0;

  function setQ(entry: string, patch: Partial<QConf>) {
    setQConfig((prev) => {
      const base: QConf = prev[entry] ?? { mode: "random", value: "" };
      return { ...prev, [entry]: { ...base, ...patch } };
    });
  }

  function applyRecommended() {
    if (!form) return;
    setQConfig(sanitizeRecs(recs, form.questions, aiAllowed));
  }

  async function suggestWithAi() {
    if (!form) return;
    setAiSuggesting(true);
    setNotice(null);
    try {
      const res = await fetch("/api/web/recommend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ formUrl: url }),
      });
      const d = await res.json().catch(() => ({}));
      if (!d.ok || !d.recommendations) {
        setNotice({ code: String(d.code || "AI_SUGGEST_FAILED"), reason: String(d.reason || d.error || tr("No se pudieron generar sugerencias ahora.")) });
        return;
      }
      const merged = { ...recs, ...(d.recommendations as Record<string, Rec>) };
      setRecs(merged);
      setQConfig(sanitizeRecs(merged, form.questions, aiAllowed));
    } catch {
      setNotice({ code: "AI_SUGGEST_FAILED", reason: tr("No se pudo conectar con el servidor.") });
    } finally {
      setAiSuggesting(false);
    }
  }

  function goBuy() {
    saveDraft();
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/comprar-creditos?volver=1";
  }

  function switchAiToRandom() {
    setQConfig((prev) => {
      const next: QConfMap = {};
      for (const [k, v] of Object.entries(prev)) next[k] = v.mode === "ai" ? { ...v, mode: "random" } : v;
      return next;
    });
    setNotice(null);
  }

  async function handleSend() {
    if (!form || !me || sending) return;
    if (!confirmUse) {
      setNotice({ code: "CONFIRM", reason: tr("Marca la confirmación de uso para enviar.") });
      return;
    }
    setSending(true);
    setNotice(null);
    try {
      const res = await fetch("/api/web/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ formUrl: url, total, language, customInstructions: "", qConfig: effectiveQ, acceptedTerms: true, spreadMinutes, realEmails: realEmails && form?.collectsEmail === true, ...(dataSet ? { dataRows: dataSet.rows.slice(0, total) } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok && data.code === "ACTIVE_JOB" && data.activeJobId) {
        // Ya tenía un envío en curso (otra pestaña u otro equipo): se muestra ese.
        const activeId = String(data.activeJobId);
        const d = await fetch(`/api/web/jobs/${activeId}`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
        if (d?.ok) {
          setResumedTitle(String(d.title || tr("tu formulario")));
          applyJobData(activeId, d);
          if (d.status === "queued" || d.status === "processing") startPolling(activeId);
          return;
        }
      }
      if (!data.ok) {
        setNotice({
          code: String(data.code || (data.needsCredits ? "NO_CREDITS" : "SEND_FAILED")),
          reason: String(data.reason || data.error || tr("No se pudo crear el envío.")),
        });
        return;
      }
      announceBalanceChange();
      setJob({
        jobId: String(data.jobId),
        sent: 0,
        failed: 0,
        total,
        queuePosition: Number(data.queuePosition) || 0,
        isPaid: typeof data.isPaid === "boolean" ? data.isPaid : needsPaid || me.freeCredits < total,
        failures: [],
        reason: "",
      });
      setStep(data.status === "queued" ? "queued" : "processing");
      startPolling(String(data.jobId));
    } catch {
      setNotice({ code: "SEND_FAILED", reason: tr("No se pudo conectar con el servidor.") });
    } finally {
      setSending(false);
    }
  }

  function backToConfig() {
    stoppedRef.current = true;
    if (pollRef.current) clearTimeout(pollRef.current);
    setNotice(null);
    setStep(form ? "preview" : "input");
  }

  function startOver() {
    stoppedRef.current = true;
    if (pollRef.current) clearTimeout(pollRef.current);
    setStep("input");
    setUrl("");
    setForm(null);
    setDataSet(null);
    setJob(null);
    setNotice(null);
    setParseError(null);
  }

  const waHref = whatsappLink(
    settings.whatsappNumber,
    url ? tr("Hola, quiero que me ayuden a llenar mi formulario: {url}. Necesito {n} respuestas.", { url, n: total }) : tr("Hola, quiero que me ayuden a llenar mi formulario.")
  );

  // ── Render ─────────────────────────────────────────────────────
  const stepIndex = step === "input" || step === "parseError" ? 0 : step === "preview" ? 1 : step === "queued" || step === "processing" ? 2 : 3;
  const stepsBar = (
    <ol className="stepper" aria-label={tr("Pasos")}>
      {[tr("Link"), tr("Configurar"), tr("Envío"), tr("Resultado")].map((label, i) => (
        <li key={label} className={i < stepIndex ? "is-done" : i === stepIndex ? "is-now" : ""} aria-current={i === stepIndex ? "step" : undefined}>
          <span className="stepper-n">{i + 1}</span>
          <span className="stepper-l">{label}</span>
        </li>
      ))}
    </ol>
  );

  const banner = paidBanner ? (
    <div className="note note-ok" role="status">
      <p>
        <Rich text={tr("<b>Pago confirmado.</b> Tus créditos ya están en tu cuenta y las respuestas con IA quedaron disponibles.")} />
      </p>
      <button type="button" className="note-close" onClick={() => setPaidBanner("")} aria-label={tr("Cerrar aviso")}>
        ×
      </button>
    </div>
  ) : null;

  const softwarePitch = (
    <aside className="pitch">
      <Image src="/soft.png" alt={tr("Ventana del programa FormsBot para escritorio llenando un Google Form")} width={1245} height={847} sizes="(max-width: 700px) 100vw, 640px" />
      <div className="pitch-body">
        <h3>{tr("¿Lo usas seguido? Llévate el programa")}</h3>
        <p>{tr("FormsBot para Windows llena formularios sin fila, sin límite de respuestas y con tu propia IA. Pago único.")}</p>
        <SoftwareButton className="b b-ghost" href={settings.buySoftwareUrl}>
          {tr("Ver el software")}
        </SoftwareButton>
      </div>
    </aside>
  );

  const concierge = (
    <section className="concierge" aria-labelledby="concierge-h">
      <h3 id="concierge-h">{tr("¿Prefieres que lo llene yo?")}</h3>
      <p>{tr("Mándame el link y la cantidad por WhatsApp. Antes, revisa que tu formulario cumpla esto:")}</p>
      <ul>
        <li>{tr("Se abre sin iniciar sesión con Google.")}</li>
        <li>{tr("No recolecta correos verificados.")}</li>
        <li>{tr("No tiene preguntas para subir archivos.")}</li>
        <li>{tr("No es un concurso, sorteo ni votación.")}</li>
      </ul>
      <a className="b b-wa" href={waHref} target="_blank" rel="noopener">
        {tr("Escribir por WhatsApp al {phone}", { phone: formatPhone(settings.whatsappNumber) })}
      </a>
    </section>
  );

  // Paso 1 — link
  if (step === "input") {
    return (
      <div className="sheet">
        {banner}
        {stepsBar}
        <form
          className="sheet-body"
          onSubmit={(e) => {
            e.preventDefault();
            void analyze(url);
          }}
        >
          <h2>{tr("Pega el link de tu formulario")}</h2>
          <p className="sheet-lead">{tr("Tiene que abrirse sin iniciar sesión. Leemos las preguntas y te mostramos cómo vamos a responderlas antes de enviar nada.")}</p>
          <div className="field">
            <label htmlFor="form-url">{tr("Link de tu Google Form")}</label>
            <input
              id="form-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="https://docs.google.com/forms/d/e/…/viewform"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              maxLength={500}
              required
            />
          </div>
          <button className="b b-primary b-block" type="submit" disabled={!url.trim() || analyzing}>
            {analyzing ? tr("Leyendo el formulario…") : tr("Leer formulario")}
          </button>
          <p className="fine">{tr("No procesamos concursos, sorteos ni votaciones.")}</p>
        </form>
      </div>
    );
  }

  // Paso 1 — no se pudo leer
  // Solo pago: no es un error del formulario, es que hay que comprar créditos.
  if (step === "parseError" && parseError?.code === "PAID_ONLY") {
    return (
      <div className="sheet">
        {stepsBar}
        <div className="sheet-body">
          <h2>{tr("Comprar créditos")}</h2>
          <p className="sheet-lead">{tr(parseError.reason)}</p>
          <div className="actions">
            <button className="b b-primary" type="button" onClick={goBuy}>
              {tr("Comprar créditos")}
            </button>
            <button className="b b-ghost" type="button" onClick={startOver}>
              {tr("Usar otro link")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (step === "parseError") {
    const help = PARSE_HELP[parseError?.code ?? ""];
    return (
      <div className="sheet">
        {stepsBar}
        <div className="sheet-body">
          <h2>{help ? tr(help.title) : tr("No pudimos leer el formulario")}</h2>
          {parseError?.reason && <p className="sheet-lead">{tr(parseError.reason)}</p>}
          <div className="note note-warn">
            <p>
              <strong>{tr("Cómo arreglarlo.")}</strong> {help ? tr(help.fix) : tr("Revisa que el link sea correcto y que el formulario sea público.")}
            </p>
          </div>
          <div className="actions">
            <button className="b b-primary" type="button" onClick={() => void analyze(url)} disabled={analyzing}>
              {analyzing ? tr("Leyendo…") : tr("Volver a intentar")}
            </button>
            <button className="b b-ghost" type="button" onClick={startOver}>
              {tr("Usar otro link")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Paso 2 — configurar
  if (step === "preview" && form) {
    const hasRecs = Object.keys(recs).length > 0;
    return (
      <div className="sheet">
        {banner}
        {stepsBar}
        <div className="sheet-body">
          <h2>{form.title || tr("Tu formulario")}</h2>
          <p className="sheet-lead">
            {tr("{n} preguntas", { n: form.questions.length })}
            {form.numSections > 1 ? tr(" en {n} secciones", { n: form.numSections }) : ""}
            {tr(". Elige cuántas respuestas quieres y cómo se llena cada pregunta.")}
          </p>

          {restoredAt && (
            <div className="note note-ok">
              <p>
                {tr("Usamos la configuración de tu último envío de este formulario ({date}). Puedes cambiar lo que quieras.", {
                  date: new Date(restoredAt).toLocaleDateString(locale),
                })}
              </p>
            </div>
          )}

          {warnings.length > 0 && (
            <div className="note note-warn">
              {warnings.map((w) => (
                <p key={w.code + w.message}>{w.message}</p>
              ))}
              {warnings.some((w) => w.code === "FORM_FREE_USED") && !(me && me.credits >= total) && (
                <button type="button" className="b b-small b-primary" onClick={goBuy}>
                  {tr("Comprar créditos para este formulario")}
                </button>
              )}
            </div>
          )}

          {tooManyQuestions && !(me && me.credits >= total) && (
            <div className="note note-warn">
              <p>
                <Rich
                  text={tr("<b>Este formulario tiene {n} preguntas.</b> El plan gratis llega hasta {max}. Con créditos comprados puedes enviarlo completo.", {
                    n: form.questions.length,
                    max: maxFreeQuestions,
                  })}
                />
              </p>
              <button type="button" className="b b-small" onClick={goBuy}>
                {tr("Comprar créditos")}
              </button>
            </div>
          )}

          <DataImport
            key={form.formId ?? form.title}
            allowed={!!me && me.credits > 0}
            onBuy={goBuy}
            questions={form.questions}
            onChange={(d) => {
              setDataSet(d);
              // Una respuesta por fila (máx. 500).
              if (d) setTotal(Math.max(1, Math.min(500, d.rows.length)));
            }}
          />

          <fieldset className="group">
            <legend>{tr("Envío")}</legend>
            <div className="grid-2">
              <div className="field">
                <label htmlFor="total">{tr("Cantidad de respuestas")}</label>
                <input
                  id="total"
                  type="number"
                  min={1}
                  max={dataSet ? Math.min(500, dataSet.rows.length) : 500}
                  value={total}
                  onChange={(e) => setTotal(Math.min(dataSet ? Math.min(500, dataSet.rows.length) : 500, Math.max(1, Number(e.target.value) || 1)))}
                />
                {dataSet && <p className="fine">{tr("Tus datos tienen {n} filas: máximo {n} respuestas.", { n: Math.min(500, dataSet.rows.length) })}</p>}
                {daily && (
                  <p className="fine">
                    <Rich text={tr("Hoy te quedan <b>{left}</b> de {max} respuestas (se renueva cada 24 h).", { left: daily.responses.left, max: daily.responses.max })} />
                  </p>
                )}
              </div>
              {SPREAD_OPTIONS.length > 1 && me && me.credits >= total && (
                <div className="field">
                  <label htmlFor="spread">{tr("Ritmo de envío")}</label>
                  <select
                    id="spread"
                    value={spreadMinutes <= maxJobMinutes(form.questions.length) ? spreadMinutes : 0}
                    onChange={(e) => setSpreadMinutes(Number(e.target.value))}
                  >
                    {SPREAD_OPTIONS.filter((m) => m <= maxJobMinutes(form.questions.length)).map((m) => (
                      <option key={m} value={m}>
                        {m === 0 ? tr("Lo antes posible") : m === 5 ? tr("Repartir en 5 minutos") : tr("Repartir en 10 minutos")}
                      </option>
                    ))}
                  </select>
                  <p className="fine">
                    {spreadMinutes
                      ? spreadMinutes / total >= 1
                        ? tr("Llegará una respuesta cada ~{n} min, como encuestados reales. Puedes cerrar la pestaña.", { n: Math.round(spreadMinutes / total) })
                        : tr("Llegarán unas {n} respuestas por minuto durante {m} min. Puedes cerrar la pestaña.", { n: Math.ceil(total / spreadMinutes), m: spreadMinutes })
                      : tr("Con créditos puedes repartir las respuestas en el tiempo para que lleguen como encuestados reales.")}{" "}
                    {tr("Cada envío termina en máximo {m} min (formularios de hasta 25 preguntas: 5 min; más grandes: 10 min).", {
                      m: maxJobMinutes(form.questions.length),
                    })}
                  </p>
                </div>
              )}
              {form.collectsEmail && (
                <div className="field">
                  <div className="check">
                    <input id="real-emails" type="checkbox" checked={realEmails} onChange={(e) => setRealEmails(e.target.checked)} />
                    <label htmlFor="real-emails">{tr("Usar correos con dominios reales (gmail, hotmail…)")}</label>
                  </div>
                  <p className="fine">
                    {realEmails
                      ? tr("Márcalo solo si tu formulario NO envía a los encuestados una copia de sus respuestas: si la envía, Google les escribiría a personas reales.")
                      : tr("Tu formulario pide el correo del encuestado. Por seguridad usamos correos de ejemplo (nombre.apellido@example.com), así Google no le escribe a nadie real.")}
                  </p>
                </div>
              )}
              <div className="field">
                <label htmlFor="lang">{tr("Idioma de las respuestas")}</label>
                <select id="lang" value={language} onChange={(e) => setLanguage(e.target.value)}>
                  {SUPPORTED_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
                {detectedLang && (
                  <p className="fine lang-note">
                    {detectedLang === language
                      ? tr("Detectamos que tu formulario está en {lang}: nombres, textos y respuestas con IA saldrán en ese idioma. Puedes cambiarlo.", {
                          lang: SUPPORTED_LANGUAGES.find((l) => l.code === detectedLang)?.label ?? detectedLang,
                        })
                      : tr("Tu formulario parece estar en {lang}, pero elegiste otro idioma para las respuestas.", {
                          lang: SUPPORTED_LANGUAGES.find((l) => l.code === detectedLang)?.label ?? detectedLang,
                        })}
                  </p>
                )}
              </div>
            </div>
            {me && (
              <p className="fine">
                {me.freeCredits > 0
                  ? tr("Tienes {n} créditos comprados y {f} respuestas gratis.", { n: me.credits, f: me.freeCredits })
                  : tr("Tienes {n} créditos comprados.", { n: me.credits })}
              </p>
            )}
          </fieldset>

          {me && form.formId && (
            <PresetsBar
              formId={form.formId}
              formTitle={form.title}
              current={{ total, language, customInstructions, qConfig: effectiveQ }}
              onApply={(p) => {
                setTotal(p.total);
                setLanguage(p.language);
                setCustomInstructions(p.customInstructions);
                // Solo preguntas que siguen existiendo en el formulario (pudo cambiar).
                setQConfig((prev) => {
                  const next = { ...prev };
                  for (const q of form.questions) if (p.qConfig[q.entry]) next[q.entry] = p.qConfig[q.entry];
                  return next;
                });
              }}
            />
          )}

          <fieldset className="group">
            <legend>{tr("Cómo se responde cada pregunta")}</legend>
            <p className="group-hint">
              {aiAllowed
                ? tr("Aleatorio y fijo se llenan al instante y no gastan IA. La IA escribe respuestas naturales y necesita créditos comprados.")
                : tr("Aleatorio y fijo se llenan al instante y no gastan IA. La IA escribe respuestas naturales y necesita créditos comprados: tener al menos {n} para este envío.", { n: total })}
            </p>
            <div className="toolbar">
              {hasRecs && (
                <button type="button" className="b b-small b-ghost" onClick={applyRecommended}>
                  {tr("Aplicar configuración recomendada")}
                </button>
              )}
              {me && me.credits > 0 && (
                <button type="button" className="b b-small b-ghost" onClick={suggestWithAi} disabled={aiSuggesting}>
                  {aiSuggesting ? tr("Pensando sugerencias…") : tr("Sugerencias con IA")}
                </button>
              )}
            </div>

            <FlowSummary questions={form.questions} qConfig={effectiveQ} />

            <ol className="qlist">
              {form.questions.map((q, i) => {
                const gates = sectionGates(form.questions);
                const conf = effectiveQ[q.entry] ?? { mode: "random" as Mode, value: "" };
                const rec = recs[q.entry];
                const vHint = validationHint(q.validation, tr);
                const selectId = `mode-${q.entry}`;
                const valueId = `value-${q.entry}`;
                return (
                  <li key={q.entry} className="q">
                    <div className="q-head">
                      <span className="q-n">{i + 1}</span>
                      <div>
                        <p className="q-title">
                          {q.title}
                          {q.required && <span className="q-req" aria-label={tr("obligatoria")}> *</span>}
                        </p>
                        <p className="q-type">
                          {q.typeName}
                          {form.numSections > 1 && q.section ? tr(" · Sección {n}", { n: q.section }) : ""}
                        </p>
                        {(q.section ?? 1) > 1 && gates.get(q.section ?? 1) && (
                          <p className="q-gate">{tr("Solo se responde si {cond}.", { cond: (gates.get(q.section ?? 1) ?? []).join(tr(" o ")) })}</p>
                        )}
                        {q.jumps && Object.keys(q.jumps).length > 0 && (
                          <p className="q-jumps">
                            {tr("Según la respuesta salta:")}{" "}
                            {Object.entries(q.jumps)
                              .map(([opt, sec]) => `“${opt}” → ${tr("sección {n}", { n: sec })}`)
                              .join(" · ")}
                            {tr(". Cada respuesta sigue su camino solo: lo que no se abre queda vacío.")}
                          </p>
                        )}
                      </div>
                    </div>
                    {(() => {
                      const f = autoLinks.follows.get(q.entry);
                      if (!f || (conf.when ?? []).length || conf.onlyIf?.anyOf?.length) return null;
                      const pi = form.questions.findIndex((x) => x.entry === f.parent);
                      return (
                        <p className="q-gate">
                          {q.required
                            ? tr("Depende de la pregunta {n}: se detalla solo cuando ahí se marca “{opt}”; si no, se responde “No aplica”.", { n: pi + 1, opt: f.trigger })
                            : tr("Depende de la pregunta {n}: solo se responde cuando ahí se marca “{opt}”; si no, queda vacía.", { n: pi + 1, opt: f.trigger })}{" "}
                          <button type="button" className="linkish" onClick={() => setQ(q.entry, { onlyIf: { entry: f.parent, anyOf: [f.trigger] } })}>
                            {tr("Ajustar")}
                          </button>
                        </p>
                      );
                    })()}
                    {autoLinks.ages.has(q.entry) && (
                      <p className="q-gate">{tr("Edad coherente: en cada respuesta la fecha de nacimiento, la edad y el rango de edad coinciden.")}</p>
                    )}
                    <QuestionControls
                      q={q}
                      index={i}
                      conf={conf}
                      aiAllowed={aiAllowed}
                      total={total}
                      onChange={(patch) => setQ(q.entry, patch)}
                    />
                    <QuestionRules q={q} index={i} conf={conf} all={form.questions} onChange={(patch) => setQ(q.entry, patch)} />
                    {dataSet && (dataSet.mapping[q.entry] ?? -1) >= 0 && (
                      <p className="q-hint q-hint-data">{tr("Desde tus datos: columna “{c}”.", { c: dataSet.headers[dataSet.mapping[q.entry]] || String(dataSet.mapping[q.entry] + 1) })}</p>
                    )}
                    {vHint && <p className="q-hint q-hint-strong">{vHint}</p>}
                    {rec?.reason && <p className="q-hint">{tr("Recomendado: {why}", { why: rec.reason })}</p>}
                  </li>
                );
              })}
            </ol>
          </fieldset>


          {notice && (
            <div className={notice.code === "CONFIRM" ? "note note-warn" : "note note-err"} role="alert">
              <p>{tr(notice.reason)}</p>
              {(notice.code === "NO_CREDITS" ||
                notice.code === "TOO_MANY_QUESTIONS" ||
                notice.code === "AI_REQUIRES_PAID" ||
                notice.code === "DATA_REQUIRES_PAID" ||
                notice.code === "FREE_UNAVAILABLE" ||
                notice.code === "FORM_FREE_USED") && (
                <div className="actions">
                  <button type="button" className="b b-small b-primary" onClick={goBuy}>
                    {tr("Comprar créditos")}
                  </button>
                  {notice.code === "AI_REQUIRES_PAID" && (
                    <button type="button" className="b b-small b-ghost" onClick={switchAiToRandom}>
                      {tr("Cambiar IA por aleatorio")}
                    </button>
                  )}
                </div>
              )}
              {(notice.code === "TOO_MANY_QUESTIONS_WEB" || notice.code === "DAILY_LIMIT") && (
                <div className="actions">
                  <SoftwareButton className="b b-small b-primary" href={settings.buySoftwareUrl}>
                    {tr("Ver FormsBot para Windows")}
                  </SoftwareButton>
                </div>
              )}
            </div>
          )}

          <div className="submit-area">
            {me === undefined && <p className="fine">{tr("Comprobando tu sesión…")}</p>}

            {me === null && (
              <SignInCard next="/" freeCredits={settings.freeSignupCredits} title={tr("Inicia sesión para enviar")} compact onNavigate={saveDraft} />
            )}

            {me && !enough && (
              <>
                <p className="submit-why">
                  {needsPaid
                    ? tr("Este envío necesita {n} créditos comprados y tienes {have}.", { n: total, have: available })
                    : tr("Este envío necesita {n} créditos o respuestas gratis y tienes {have}.", { n: total, have: available })}
                  {needsPaid && usesAi ? tr(" Las preguntas con IA solo usan créditos comprados.") : ""}
                </p>
                <button type="button" className="b b-primary b-block" onClick={goBuy}>
                  {tr("Comprar créditos y volver aquí")}
                </button>
              </>
            )}

            {me && enough && (
              <>
                <div className="check">
                  <input id="confirm-use" type="checkbox" checked={confirmUse} onChange={(e) => setConfirmUse(e.target.checked)} />
                  <label htmlFor="confirm-use">
                    <Rich
                      text={tr("El formulario es mío o tengo permiso para probarlo, y no es un concurso ni una votación. Acepto los <terms>términos</terms>.")}
                      tags={{
                        terms: (c) => (
                          <a href={legalHref(locale, "terms")} target="_blank" rel="noopener">
                            {c}
                          </a>
                        ),
                      }}
                    />
                  </label>
                </div>
                <button type="button" className="b b-primary b-block" onClick={handleSend} disabled={sending}>
                  {sending ? tr("Creando el envío…") : tr("Enviar {n} respuestas", { n: total })}
                </button>
                <p className="fine">
                  {!needsPaid && me.freeCredits >= total
                    ? total < me.freeCredits
                      ? tr("Es tu envío gratis: hay uno solo por cuenta. Pides {n} de {f}; las {rest} que no uses se pierden.", { n: total, f: me.freeCredits, rest: me.freeCredits - total })
                      : tr("Es tu envío gratis: hay uno solo por cuenta.")
                    : tr("Usa {n} de tus {c} créditos.", { n: total, c: me.credits })}
                </p>
              </>
            )}

            <button type="button" className="b b-text" onClick={startOver}>
              {tr("Usar otro formulario")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Paso 3 — en la fila
  if (step === "queued" && job) {
    return (
      <div className="sheet">
        {stepsBar}
        <div className="sheet-body">
          <LiveQueue
            jobId={job.jobId}
            isPaid={job.isPaid}
            initialPosition={job.queuePosition}
            onState={(d) => applyJobData(job.jobId, d)}
            onBuy={goBuy}
          />
          <div className="actions actions-center">
            <button type="button" className="b b-ghost b-small" onClick={cancelCurrentJob} disabled={cancelling}>
              {cancelling ? tr("Cancelando…") : tr("Cancelar envío")}
            </button>
          </div>

          {softwarePitch}
          {concierge}
        </div>
      </div>
    );
  }

  // Paso 3 — enviando
  if (step === "processing" && job) {
    const done = job.sent + job.failed;
    const generated = job.generated ?? 0;
    const preparing = done === 0 && generated < job.total;
    // La barra cuenta la preparación como el primer 15% para que nunca se vea congelada.
    const pct =
      job.total > 0
        ? preparing
          ? Math.round((generated / job.total) * 15)
          : 15 + Math.round((done / job.total) * 85)
        : 0;
    const left = job.total - done;
    const ratio = job.total > 0 ? done / job.total : 0;
    const stage = job.spreadNextMin
      ? {
          title: tr("Enviando de a poco"),
          detail: job.spreadMinutes
            ? tr("Repartiendo las respuestas en {d}. La próxima sale en ~{n} min; puedes cerrar la pestaña.", {
                d: job.spreadMinutes >= 60 ? `${job.spreadMinutes / 60} h` : `${job.spreadMinutes} min`,
                n: job.spreadNextMin,
              })
            : tr("Repartiendo las respuestas. La próxima sale en ~{n} min; puedes cerrar la pestaña.", { n: job.spreadNextMin }),
        }
      : preparing
      ? {
          title: tr("Preparando las respuestas"),
          detail: generated > 0 ? tr("{n} de {t} listas para enviar.", { n: generated, t: job.total }) : tr("Armando cada respuesta según tu configuración."),
        }
      : ratio < 0.5
        ? { title: tr("Enviando respuestas"), detail: tr("Las respuestas están llegando a tu formulario.") }
        : ratio < 0.9
          ? { title: tr("Ya casi"), detail: tr("Más de la mitad ya está en tu formulario.") }
          : { title: tr("Terminando"), detail: tr("Enviando las últimas respuestas.") };
    // ~12 respuestas cada ~5 s mientras envía; la preparación con IA es más lenta.
    const secs = preparing ? Math.ceil((job.total - generated) / 6) * 4 + Math.ceil(left / 12) * 5 : Math.ceil(left / 12) * 5;
    const eta = left > 0 ? (secs < 60 ? tr("unos {n} s", { n: Math.max(5, secs) }) : tr("unos {n} min", { n: Math.ceil(secs / 60) })) : "";
    return (
      <div className="sheet">
        {stepsBar}
        <div className="sheet-body">
          {resumedTitle && (
            <div className="note note-ok">
              <p>
                {resumedTitle
                  ? tr("Retomamos tu envío en curso de “{title}”: siguió avanzando mientras no estabas.", { title: resumedTitle })
                  : tr("Retomamos tu envío en curso: siguió avanzando mientras no estabas.")}
              </p>
            </div>
          )}
          <h2>{stage.title}</h2>
          <p className="sheet-lead" aria-live="polite">
            {stage.detail}
          </p>
          <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={tr("Avance del envío")}>
            <span style={{ width: `${pct}%` }} />
          </div>
          <p className="fine center">
            {tr("{d} de {t} enviadas", { d: done, t: job.total })}
            {job.failed > 0 ? tr(", {n} rechazadas", { n: job.failed }) : ""}
            {eta ? tr(". Quedan {eta}.", { eta }) : "."}
          </p>
          <p className="fine center">{tr("Puedes cerrar esta pestaña: el envío sigue en la nube y lo verás al volver.")}</p>
          <div className="actions actions-center">
            <button type="button" className="b b-ghost b-small" onClick={refreshJob} disabled={refreshing}>
              {refreshing ? tr("Actualizando…") : tr("Actualizar")}
            </button>
            <button type="button" className="b b-ghost b-small" onClick={cancelCurrentJob} disabled={cancelling}>
              {cancelling ? tr("Cancelando…") : tr("Cancelar envío")}
            </button>
          </div>
          {softwarePitch}
        </div>
      </div>
    );
  }

  // Paso 4 — resultado
  if ((step === "done" || step === "failed") && job) {
    const allFailed = step === "failed" || (job.sent === 0 && job.failed > 0);
    const coded = job.failures.find((f) => isFailCode(f.code));
    const failCode: FailCode = isFailCode(job.failCode) ? job.failCode : isFailCode(coded?.code) ? coded.code : "OTHER";
    const refundText =
      job.sent === 0
        ? job.isPaid
          ? tr("Te devolvimos los {n} créditos: no se gastó nada.", { n: job.total })
          : tr("Te devolvimos tus respuestas gratis: arregla el formulario y vuelve a intentarlo.")
        : job.isPaid && job.total - job.sent > 0
          ? tr("Te devolvimos {n} créditos por las respuestas que no llegaron.", { n: job.total - job.sent })
          : "";
    return (
      <div className="sheet">
        {stepsBar}
        {helpOpen && allFailed && (
          <FailHelp
            code={failCode}
            failures={job.failures}
            refundText={refundText}
            onRetry={
              form
                ? () => {
                    setHelpOpen(false);
                    backToConfig();
                  }
                : undefined
            }
            onClose={() => setHelpOpen(false)}
          />
        )}
        <div className="sheet-body">
          <h2>{allFailed ? tr("No se pudieron enviar las respuestas") : job.failed > 0 ? tr("Envío terminado con algunos errores") : tr("Listo, respuestas enviadas")}</h2>
          <p className="sheet-lead">
            {tr("{s} de {t} respuestas llegaron a tu formulario", { s: job.sent, t: job.total })}
            {job.failed > 0 ? tr("; {n} fueron rechazadas por Google", { n: job.failed }) : ""}.
          </p>
          {job.reason && (
            <div className="note note-err">
              <p>{tr(job.reason)}</p>
            </div>
          )}
          {allFailed && (
            <div className="actions actions-center">
              <button type="button" className="b b-ghost b-small" onClick={() => setHelpOpen(true)}>
                {tr("Ver cómo arreglarlo")}
              </button>
            </div>
          )}

          {job.failures.length > 0 && (
            <section className="failures" aria-labelledby="failures-h">
              <h3 id="failures-h">{tr("Qué rechazó Google")}</h3>
              <ul>
                {job.failures.slice(0, 20).map((f, i) => (
                  <li key={i}>
                    <p className="failure-what">
                      {typeof f.index === "number" ? tr("Respuesta {n}", { n: f.index }) : tr("Una respuesta")}
                      {f.question ? tr(", pregunta \"{q}\"", { q: f.question }) : ""}
                    </p>
                    {f.message && <p>{f.message}</p>}
                    {f.hint && <p className="failure-hint">{f.hint}</p>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {job.sent > 0 && me && (
            <div className="actions">
              <ExportButton jobId={job.jobId} premium={me.hasPaid} />
            </div>
          )}

          <div className="actions">
            {form && (job.failed > 0 || allFailed) && (
              <button type="button" className="b b-primary" onClick={backToConfig}>
                {tr("Ajustar configuración y reintentar")}
              </button>
            )}
            <button type="button" className={form && (job.failed > 0 || allFailed) ? "b b-ghost" : "b b-primary"} onClick={startOver}>
              {tr("Probar otro formulario")}
            </button>
          </div>

          {softwarePitch}
        </div>
      </div>
    );
  }

  return null;
}
