import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../lib/db.js";
import { superadminGuard } from "../auth/middleware.js";
import { avisarCambioEnBandeja, esperarCambio } from "../lib/bandeja-viva.js";
import { UUID_RE } from "../lib/chat-notify.js";
import { enviarTextoAChat, openwaHabilitado, SESION_LEADS } from "../lib/openwa.js";

// Bandeja del proveedor: SOLO los leads de la landing (`workshop_id IS NULL`).
//
// El webhook de OpenWA también crea sesiones con `workshop_id` cuando un cliente
// le escribe por WhatsApp a un taller. Esas son conversaciones privadas entre el
// taller y su cliente y se leen desde la bandeja del taller (`/tenant/inbox`),
// no desde aquí: el proveedor no tiene por qué verlas de forma rutinaria.
export const inboxRoutes = new Hono();
inboxRoutes.use("*", superadminGuard);

// Recorte de la bandeja del proveedor. Se aplica en TODOS los endpoints, no solo
// en el listado: si no, bastaría con conocer el UUID para leer o responder la
// conversación de un taller.
const SOLO_LEADS = { workshopId: null } as const;

type Fila = {
  id: string; name: string | null; phone: string | null; channel: string; last_at: Date;
  ultimo: string | null; total: number; no_leidos: number;
};

// Todo en una consulta. Antes los no leídos se contaban conversación por
// conversación, una tras otra: con 92 eran 93 viajes a la base cada vez que se
// refrescaba la lista.
async function listar() {
  const filas = await prisma.$queryRaw<Fila[]>`
    SELECT s.id::text AS id, s.name, s.phone, s.channel, s.last_at, u.text AS ultimo,
           coalesce(n.total, 0)::int AS total, coalesce(n.no_leidos, 0)::int AS no_leidos
      FROM (SELECT * FROM chat_sessions WHERE workshop_id IS NULL ORDER BY last_at DESC LIMIT 100) s
      LEFT JOIN LATERAL (SELECT text FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1) u ON true
      LEFT JOIN LATERAL (
        SELECT count(*) AS total,
               count(*) FILTER (WHERE m.sender IN ('visitante', 'cliente') AND (s.seen_at IS NULL OR m.created_at > s.seen_at)) AS no_leidos
          FROM chat_messages m WHERE m.session_id = s.id) n ON true
     ORDER BY s.last_at DESC`;
  return filas.map((f) => ({
    id: f.id,
    nombre: f.name,
    telefono: f.phone,
    canal: f.channel,
    workshopId: null,
    workshopNombre: null,
    ultimo: f.ultimo,
    ultimoAt: f.last_at,
    total: f.total,
    noLeidos: f.no_leidos,
  }));
}

/** Los mensajes de una conversación, del más viejo al más reciente; con `ultimos`, solo esos. */
async function mensajesDe(sid: string, ultimos?: number) {
  const filas = await prisma.chatMessage.findMany({
    where: { sessionId: sid },
    orderBy: { id: "desc" },
    ...(ultimos ? { take: ultimos } : {}),
    select: { id: true, sender: true, text: true, createdAt: true, media: { select: { mime: true, nombre: true, tamano: true } } },
  });
  return filas.reverse().map((m) => ({ id: m.id, de: m.sender, texto: m.text, creadoAt: m.createdAt, adjunto: m.media ?? null }));
}

async function marcarLeida(sid: string) {
  await prisma.chatSession.update({ where: { id: sid }, data: { seenAt: new Date() } });
  avisarCambioEnBandeja();
}

// Devuelve la sesión si es un lead; null si no existe o pertenece a un taller.
async function leadONada(sid: string) {
  return prisma.chatSession.findFirst({
    where: { id: sid, ...SOLO_LEADS },
    select: { id: true, canal: true, whatsappChatId: true },
  });
}

// GET /inbox — conversaciones (recientes primero).
inboxRoutes.get("/", async (c) => c.json(await listar()));

// GET /inbox/contador — nº de conversaciones con no leídos.
inboxRoutes.get("/contador", async (c) => {
  const [r] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM chat_sessions s
     WHERE s.workshop_id IS NULL AND EXISTS (
       SELECT 1 FROM chat_messages m
        WHERE m.session_id = s.id AND m.sender IN ('visitante', 'cliente') AND (s.seen_at IS NULL OR m.created_at > s.seen_at))`;
  return c.json({ noLeidos: r?.n ?? 0 });
});

// GET /inbox/novedades?version=&chat= — lo que cambió desde `version`.
//
// Si nada ha cambiado, la respuesta espera hasta veinte segundos a que algo
// cambie. De la conversación abierta van los últimos mensajes y no solo los
// nuevos: el archivo de uno llega después que el mensaje.
const ESPERA_MS = 20_000;
const VENTANA = 40;
inboxRoutes.get("/novedades", async (c) => {
  const version = await esperarCambio(c.req.query("version") ?? "", ESPERA_MS, c.req.raw.signal);
  const chat = c.req.query("chat") ?? "";
  const lead = UUID_RE.test(chat) ? await leadONada(chat) : null;
  const [conversaciones, mensajes] = await Promise.all([listar(), lead ? mensajesDe(chat, VENTANA) : null]);
  return c.json({ version, conversaciones, mensajes });
});

// GET /inbox/:sid/mensajes/:mid/adjunto — el archivo del mensaje (nota de voz,
// foto…), para reproducirlo en la bandeja.
inboxRoutes.get("/:sid/mensajes/:mid/adjunto", async (c) => {
  const sid = c.req.param("sid") ?? "";
  const mid = c.req.param("mid") ?? "";
  if (!UUID_RE.test(sid) || !/^\d+$/.test(mid)) return c.json({ error: "No encontrado" }, 404);
  const media = await prisma.chatMessageMedia.findFirst({
    where: { messageId: BigInt(mid), message: { sessionId: sid, session: SOLO_LEADS } },
    select: { mime: true, bytes: true },
  });
  if (!media) return c.json({ error: "No encontrado" }, 404);
  return c.body(new Uint8Array(media.bytes), 200, {
    "Content-Type": media.mime,
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  });
});

// GET /inbox/:sid — mensajes (marca leída, salvo `?leer=0`: se trae por
// adelantado, sin que nadie la haya abierto).
inboxRoutes.get("/:sid", async (c) => {
  const sid = c.req.param("sid") ?? "";
  if (!UUID_RE.test(sid)) return c.json({ error: "Conversación inválida" }, 400);
  if (!(await leadONada(sid))) return c.json({ error: "No encontrada" }, 404);
  const mensajes = await mensajesDe(sid);
  if (c.req.query("leer") !== "0") await marcarLeida(sid);
  return c.json(mensajes);
});

// POST /inbox/:sid/leido — la está viendo.
inboxRoutes.post("/:sid/leido", async (c) => {
  const sid = c.req.param("sid") ?? "";
  if (!UUID_RE.test(sid)) return c.json({ error: "Conversación inválida" }, 400);
  if (!(await leadONada(sid))) return c.json({ error: "No encontrada" }, 404);
  await marcarLeida(sid);
  return c.json({ ok: true });
});

// POST /inbox/:sid — responder (sender='proveedor').
inboxRoutes.post("/:sid", async (c) => {
  const sid = c.req.param("sid") ?? "";
  if (!UUID_RE.test(sid)) return c.json({ error: "Conversación inválida" }, 400);
  const parsed = z
    .object({ texto: z.string().trim().min(1).max(2000) })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Datos inválidos" }, 400);
  const lead = await leadONada(sid);
  if (!lead) return c.json({ error: "No encontrada" }, 404);

  // Se guarda antes de enviar: OpenWA devuelve lo enviado por el webhook
  // (`message.sent`) y, si llegara primero, el webhook no tendría con qué
  // reconocerlo y lo guardaría dos veces.
  const msg = await prisma.chatMessage.create({
    data: { sessionId: sid, sender: "proveedor", text: parsed.data.texto },
    select: { id: true, sender: true, text: true, createdAt: true },
  });

  // A quien escribió por WhatsApp se le responde por WhatsApp. Si no sale, no
  // se guarda: la bandeja no puede mostrar como enviado algo que no le llegó.
  if (lead.canal === "whatsapp" && lead.whatsappChatId) {
    const error = !openwaHabilitado()
      ? { texto: "El WhatsApp de MotorDesk no está configurado.", status: 503 as const }
      : await enviarTextoAChat(SESION_LEADS, lead.whatsappChatId, parsed.data.texto).then(
          () => null,
          (e) => {
            console.error("bandeja: no salió por WhatsApp:", e instanceof Error ? e.message : e);
            return { texto: "No se pudo enviar por WhatsApp. Revise que la sesión esté conectada.", status: 502 as const };
          },
        );
    if (error) {
      await prisma.chatMessage.delete({ where: { id: msg.id } }).catch(() => {});
      avisarCambioEnBandeja();
      return c.json({ error: error.texto }, error.status);
    }
  }

  await prisma.chatSession.update({
    where: { id: sid },
    data: { lastAt: new Date(), seenAt: new Date() },
  });
  avisarCambioEnBandeja();
  return c.json({ id: msg.id, de: msg.sender, texto: msg.text, creadoAt: msg.createdAt }, 201);
});
