import {
  createLocalJWKSet,
  createRemoteJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import { prisma } from "./db.js";

// Valida el access token de Supabase localmente (sin llamada de red ni supabase-js).
// Soporta:
//   - HS256 con SUPABASE_JWT_SECRET (legacy symmetric).
//   - Asimétrico vía JWKS de Supabase (SUPABASE_URL/auth/v1/.well-known/jwks.json).
const SUPABASE_URL = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/+$/, "");
const JWT_SECRET = process.env.SUPABASE_JWT_SECRET ?? "";

let hsKey: Uint8Array | null = JWT_SECRET ? new TextEncoder().encode(JWT_SECRET) : null;
let jwks: JWTVerifyGetKey | null = null;
function getJwks(): JWTVerifyGetKey | null {
  if (!SUPABASE_URL) return null;
  if (!jwks) jwks = createRemoteJWKSet(new URL(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`));
  return jwks;
}

if (!hsKey && !SUPABASE_URL) {
  console.warn("[auth] Falta SUPABASE_JWT_SECRET o SUPABASE_URL — la validación de token fallará.");
}

export type SupabaseAuthClaims = {
  authUid: string;
  email: string | null;
};

async function verificar(accessToken: string): Promise<JWTPayload | null> {
  try {
    const { alg } = decodeProtectedHeader(accessToken);
    if (alg === "HS256") {
      if (!hsKey) return null;
      const { payload } = await jwtVerify(accessToken, hsKey, {
        ...(SUPABASE_URL ? { issuer: `${SUPABASE_URL}/auth/v1` } : {}),
        audience: "authenticated",
      });
      return payload;
    }
    const set = getJwks();
    if (!set) return null;
    const { payload } = await jwtVerify(accessToken, set, {
      issuer: `${SUPABASE_URL}/auth/v1`,
      audience: "authenticated",
    });
    return payload;
  } catch {
    return null;
  }
}

// ── Sesión local de MotorDesk (rama feat/auth-local) ─────────────────────
// El monolito puede emitir su propio JWT (ES256, iss "motordesk") en vez del de
// Supabase (AUTH_PROVIDER=local). Se acepta igual que el de Supabase, en los
// dos modos, verificado contra las llaves públicas del monolito:
//   - MONOLITO_JWKS_URL (p. ej. https://motordesk.nexcoreia.com/api/auth/jwks), o
//   - AUTH_JWT_PUBLIC_JWKS: el JWKS en JSON, sin depender de la red.
// Sin ninguna de las dos, un token local se rechaza y todo sigue como antes.
const EMISOR_LOCAL = "motordesk";
let jwksLocal: JWTVerifyGetKey | null | undefined;
function getJwksLocal(): JWTVerifyGetKey | null {
  if (jwksLocal !== undefined) return jwksLocal;
  const enLinea = process.env.AUTH_JWT_PUBLIC_JWKS;
  const url = process.env.MONOLITO_JWKS_URL;
  if (enLinea) jwksLocal = createLocalJWKSet(JSON.parse(enLinea) as JSONWebKeySet);
  else if (url) jwksLocal = createRemoteJWKSet(new URL(url), { cacheMaxAge: 10 * 60 * 1000 });
  else jwksLocal = null;
  return jwksLocal;
}

async function verificarLocal(accessToken: string): Promise<JWTPayload | null> {
  const set = getJwksLocal();
  if (!set) return null;
  try {
    const { payload } = await jwtVerify(accessToken, set, {
      issuer: EMISOR_LOCAL,
      audience: "authenticated",
      algorithms: ["ES256"],
    });
    if (typeof payload.sid !== "string") return null;
    // Misma regla que el monolito: un cierre de sesión o un cambio de
    // contraseña echa al instante, no a los 15 minutos. La base es la misma.
    const vigente = await prisma.$queryRaw<{ ok: number }[]>`
      SELECT 1 AS ok FROM auth_sessions s JOIN auth_accounts a ON a.id = s.account_id
       WHERE s.id = ${payload.sid}::uuid AND s.account_id::text = ${payload.sub ?? ""}
         AND s.revoked_at IS NULL AND s.expires_at > now()
         AND (a.banned_until IS NULL OR a.banned_until <= now())`;
    return vigente.length ? payload : null;
  } catch {
    return null;
  }
}

// Devuelve únicamente identidad autenticada (Supabase o sesión local). Los permisos y el
// taller se resuelven después contra la base de datos; nunca desde user_metadata.
export async function resolverAuthClaims(accessToken: string): Promise<SupabaseAuthClaims | null> {
  let emisor: unknown;
  try {
    emisor = decodeJwt(accessToken).iss; // sin verificar: solo elige el camino
  } catch {
    return null;
  }
  const payload = emisor === EMISOR_LOCAL ? await verificarLocal(accessToken) : await verificar(accessToken);
  if (!payload || payload.role !== "authenticated" || typeof payload.sub !== "string") return null;
  return {
    authUid: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
  };
}

// Compatibilidad con los guards existentes del control-plane.
export async function resolverAuthUid(accessToken: string): Promise<string | null> {
  return (await resolverAuthClaims(accessToken))?.authUid ?? null;
}
