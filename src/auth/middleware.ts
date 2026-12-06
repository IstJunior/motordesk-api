import type { Context, Next } from "hono";
import { prisma } from "../lib/db.js";
import { resolverAuthClaims } from "../lib/supabase.js";
import { verificarToken as verificarSuperadminToken } from "../lib/superadmin.js";

// Usuario autenticado resuelto desde el token de Supabase o de la sesión local
// del monolito (ver resolverAuthClaims).
export type AuthUser = {
  id: bigint;
  email: string;
  isSuperAdmin: boolean;
  // Talleres a los que pertenece (workshopId → rol/owner).
  workshops: { workshopId: bigint; role: string; isOwner: boolean }[];
};

// Cache corta authUid → user (evita golpear Supabase + DB en cada request de un
// mismo cliente). TTL 30s.
const cache = new Map<string, { user: AuthUser; exp: number }>();

async function cargarUsuario(authUid: string, email?: string | null): Promise<AuthUser | null> {
  const hit = cache.get(authUid);
  if (hit && hit.exp > Date.now()) return hit.user;

  const dbUser = await prisma.user.findFirst({
    where: {
      deletedAt: null,
      OR: [{ authId: authUid }, ...(email ? [{ email, authId: null }] : [])],
    },
    select: {
      id: true,
      email: true,
      isSuperAdmin: true,
      workshops: { select: { workshopId: true, role: true, isOwner: true } },
    },
  });
  if (!dbUser) return null;
  // Enlaza la cuenta solo si aún no tiene una. En SQL y no con `updateMany`:
  // Prisma lo parte en SELECT + UPDATE por id sin volver a mirar `auth_id IS
  // NULL`, y dos peticiones a la vez podrían pisar un enlace ya hecho.
  await prisma.$executeRaw`UPDATE users SET auth_id = ${authUid}::uuid WHERE id = ${dbUser.id} AND auth_id IS NULL`;
  const user: AuthUser = {
    id: dbUser.id,
    email: dbUser.email,
    isSuperAdmin: dbUser.isSuperAdmin,
    workshops: dbUser.workshops.map((w) => ({ workshopId: w.workshopId, role: w.role, isOwner: w.isOwner })),
  };
  cache.set(authUid, { user, exp: Date.now() + 30_000 });
  return user;
}

// Exige un Bearer token válido (Supabase o sesión local) y carga el usuario.
export async function requireAuth(c: Context, next: Next) {
  const auth = c.req.header("Authorization");
  if (!auth?.startsWith("Bearer ")) return c.json({ error: "No autenticado" }, 401);
  const claims = await resolverAuthClaims(auth.slice(7));
  if (!claims) return c.json({ error: "Token inválido o expirado" }, 401);
  const user = await cargarUsuario(claims.authUid, claims.email);
  if (!user) return c.json({ error: "Usuario no encontrado" }, 401);
  c.set("user", user);
  await next();
}

// Exige que el usuario autenticado sea superadmin. Usar DESPUÉS de requireAuth.
export async function requireSuperAdmin(c: Context, next: Next) {
  const user = c.get("user");
  if (!user) return c.json({ error: "No autenticado" }, 401);
  if (!user.isSuperAdmin) return c.json({ error: "Sin permiso" }, 403);
  await next();
}

// Guard del panel superadmin: acepta el token propio del superadmin (login por
// credencial, estilo SmartPOS) O un usuario de Supabase con isSuperAdmin.
export async function superadminGuard(c: Context, next: Next) {
  const auth = c.req.header("Authorization");
  if (!auth?.startsWith("Bearer ")) return c.json({ error: "No autenticado" }, 401);
  const raw = auth.slice(7);

  // 1) Token propio del superadmin.
  const sa = await verificarSuperadminToken(raw);
  if (sa) {
    c.set("superadmin", sa.user);
    await next();
    return;
  }

  // 2) Fallback: usuario Supabase con isSuperAdmin.
  const claims = await resolverAuthClaims(raw);
  if (claims) {
    const user = await cargarUsuario(claims.authUid, claims.email);
    if (user?.isSuperAdmin) {
      c.set("user", user);
      c.set("superadmin", user.email);
      await next();
      return;
    }
  }
  return c.json({ error: "Sin permiso" }, 403);
}

declare module "hono" {
  interface ContextVariableMap {
    user: AuthUser;
    superadmin: string;
  }
}
