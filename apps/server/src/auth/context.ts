import type { Context } from "hono";
import { auth } from "./index.js";
import { resolvePersonalApiKey } from "./api-key.js";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  image: string | null;
}

export async function resolveRequestUser(c: Context): Promise<AuthUser | null> {
  const authorization = c.req.header("authorization");
  if (authorization?.toLowerCase().startsWith("bearer ")) {
    const token = authorization.slice(7).trim();
    if (token) {
      try {
        const patUser = await resolvePersonalApiKey(token);
        if (patUser) {
          return {
            id: patUser.id,
            email: patUser.email,
            name: patUser.name,
            image: patUser.image,
          };
        }
      } catch {
        return null;
      }
    }
  }
  try {
    const session = await auth.api.getSession({
      headers: c.req.raw.headers,
    });
    if (!session?.user) return null;
    return {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      image: session.user.image ?? null,
    };
  } catch {
    return null;
  }
}
