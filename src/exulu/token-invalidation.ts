import type { Knex } from "knex";
import type { User } from "@EXULU_TYPES/models/user";

export type InvalidationResult =
  | { status: 200; body: { valid_after: number } } // epoch seconds of the stored cutoff
  | { status: 403 | 404; body: { detail: string } };

const isPerson = (user: User): boolean => {
  const u = user as any;
  return u.type !== "api" && u.via_companion !== true;
};

const toSeconds = (now: Date) => Math.floor(now.getTime() / 1000);

/** Every personal token issued before now stops working for the caller. */
export async function invalidateOwnTokens(
  db: Knex,
  caller: User,
  now: Date = new Date(),
): Promise<InvalidationResult> {
  if (!isPerson(caller)) {
    return { status: 403, body: { detail: "Personal tokens can only be renewed by the signed-in person." } };
  }
  await db("users").where({ id: caller.id }).update({ tokens_valid_after: now });
  return { status: 200, body: { valid_after: toSeconds(now) } };
}

/** An admin invalidates another person's personal tokens. */
export async function invalidateUserTokens(
  db: Knex,
  caller: User,
  targetId: string,
  now: Date = new Date(),
): Promise<InvalidationResult> {
  const c = caller as any;
  const role = c.role && typeof c.role === "object" ? c.role : null;
  const mayAdminister = isPerson(caller) && (c.super_admin === true || role?.users === "write");
  if (!mayAdminister) {
    return { status: 403, body: { detail: "You are not authorized to invalidate this user's tokens." } };
  }

  const notFound: InvalidationResult = { status: 404, body: { detail: "User not found." } };
  // users.id is numeric; a non-numeric id must not reach the database.
  if (!/^\d+$/.test(targetId)) return notFound;
  const id = Number(targetId);
  // users.id is a 32-bit serial: anything outside it cannot exist and would error in Postgres.
  if (id < 1 || id > 2147483647) return notFound;

  const target = await db("users").where({ id }).select("id", "type").first();
  if (!target || target.type === "api") return notFound;

  await db("users").where({ id }).update({ tokens_valid_after: now });
  return { status: 200, body: { valid_after: toSeconds(now) } };
}
