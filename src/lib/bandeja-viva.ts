import { prisma } from "./db.js";

// La bandeja del proveedor en vivo: la petición queda abierta y se responde
// cuando algo cambia, en vez de preguntar cada pocos segundos.
//
// Lo que entra por WhatsApp pasa por este proceso (`avisarCambioEnBandeja`),
// pero el chat de la landing lo escribe el monolito directo en la base. Por eso
// hay también un reloj: mientras alguien espera, UNA consulta por segundo —la
// misma para todos— mira si algo cambió.

const CADA_MS = 1000;
const MAXIMO_ESPERANDO = 20;

const esperando = new Set<() => void>();
let reloj: ReturnType<typeof setTimeout> | null = null;
let ultimaVista = "";

/** Cambia con cualquier mensaje nuevo, borrado, leído o conversación nueva de los leads. */
export async function versionDeLaBandeja(): Promise<string> {
  const [r] = await prisma.$queryRaw<Array<{ v: string }>>`
    SELECT concat_ws('-',
      (SELECT count(*) FROM chat_messages), (SELECT max(id) FROM chat_messages), (SELECT count(*) FROM chat_message_media),
      count(*), extract(epoch FROM max(last_at)), extract(epoch FROM max(seen_at))) AS v
      FROM chat_sessions WHERE workshop_id IS NULL`;
  return r?.v ?? "";
}

function despertar() {
  for (const f of [...esperando]) f();
}

/** Después de guardar, nunca antes: quien despierta va a leer la base. */
export function avisarCambioEnBandeja(): void {
  despertar();
}

function programar() {
  if (reloj || esperando.size === 0) return;
  reloj = setTimeout(async () => {
    const v = await versionDeLaBandeja().catch(() => ultimaVista);
    reloj = null;
    if (v !== ultimaVista) {
      ultimaVista = v;
      despertar();
    }
    programar();
  }, CADA_MS);
}

/** Espera a que la bandeja deje de estar en `version`, o a que se acabe el tiempo. Devuelve en cuál quedó. */
export async function esperarCambio(version: string, ms: number, seFue: AbortSignal): Promise<string> {
  const fin = Date.now() + ms;
  for (;;) {
    let alCambiar = () => {};
    // Se apunta antes de leer: un cambio entre la lectura y la espera no se pierde.
    const cambio = new Promise<void>((r) => (alCambiar = r));
    esperando.add(alCambiar);
    let tope: ReturnType<typeof setTimeout> | undefined;
    try {
      const actual = await versionDeLaBandeja();
      if (actual !== version || Date.now() >= fin || seFue.aborted || esperando.size > MAXIMO_ESPERANDO) return actual;
      ultimaVista = actual;
      programar();
      tope = setTimeout(alCambiar, fin - Date.now());
      seFue.addEventListener("abort", alCambiar);
      await cambio;
    } finally {
      clearTimeout(tope);
      seFue.removeEventListener("abort", alCambiar);
      esperando.delete(alCambiar);
    }
  }
}
