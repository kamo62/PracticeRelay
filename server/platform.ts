import type { Pool, PoolClient, QueryResultRow } from "pg"
import type { Actor, Patient, Role } from "../shared/api"

export type Query = Pick<PoolClient, "query">

export interface ReportStorage {
  put(bytes: Uint8Array): Promise<string>
  get(key: string): Promise<Uint8Array>
  remove(key: string): Promise<void>
}

export interface Context {
  actor: Actor
  db: Pool
  reports: ReportStorage
}

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: { candidates: Patient[] }) {
    super(message)
  }
}

export function requireRole(actor: Actor, ...anyOf: Role[]) {
  if (!anyOf.some((role) => actor.roles.includes(role))) {
    throw new HttpError(403, "forbidden", "Your role cannot perform this action.")
  }
}

export async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  try {
    await db.query("BEGIN")
    const result = await work(db)
    await db.query("COMMIT")
    return result
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    db.release()
  }
}

export async function one<T extends QueryResultRow>(db: Query, sql: string, params: unknown[] = []): Promise<T> {
  const row = (await db.query<T>(sql, params)).rows[0]
  if (!row) throw new HttpError(404, "not_found", "The requested record is unavailable.")
  return row
}

export async function audit(db: Query, actor: Actor, action: string, resourceType: string, resourceId: string) {
  await db.query(
    "INSERT INTO audit_event (practice_id, actor_id, action, resource_type, resource_id) VALUES ($1, $2, $3, $4, $5)",
    [actor.practiceId, actor.userId, action, resourceType, resourceId],
  )
}

export async function readJson<T>(request: Request): Promise<T> {
  try {
    const value: unknown = await request.json()
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object")
    return value as T
  } catch {
    throw new HttpError(400, "invalid_json", "Send a valid JSON object.")
  }
}
