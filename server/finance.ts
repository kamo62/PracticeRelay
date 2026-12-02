import type { FinanceAccount, FinanceDay, FinanceEntry, FinanceEntryInput, PaymentMethod } from "../shared/api"
import { getEncounterAppointment } from "./operations/appointments"
import { currentChargeJoin } from "./operations/billing"
import { body, civilDate, invalid, practiceTimeZone, requiredText, uuid } from "./operations/input"
import { audit, HttpError, one, requireRole, transaction, type Context, type Query } from "./platform"

type AccountRow = Omit<FinanceAccount, "approvedCents" | "invoicedCents" | "receivedCents" | "balanceCents"> & {
  approvedCents: string
  invoicedCents: string | null
  receivedCents: string
}

function cents(value: string) {
  const result = Number(value)
  if (!Number.isSafeInteger(result)) throw new HttpError(409, "amount_out_of_range", "The balance exceeds the supported range.")
  return result
}

function accountFrom(row: AccountRow): FinanceAccount {
  const approvedCents = cents(row.approvedCents)
  const invoicedCents = row.invoicedCents === null ? null : cents(row.invoicedCents)
  const receivedCents = cents(row.receivedCents)
  return { ...row, approvedCents, invoicedCents, receivedCents, balanceCents: invoicedCents === null ? null : invoicedCents - receivedCents }
}

async function accounts(db: Query, practiceId: string, filter: { date: string; open: boolean } | { encounterId: string }) {
  const single = "encounterId" in filter
  const { rows } = await db.query<AccountRow>(`
    SELECT e.id AS "encounterId", p.first_name || ' ' || p.last_name AS "patientName", m.name AS "providerName",
      COALESCE(m.profession, 'doctor') AS profession, (a.starts_at AT TIME ZONE $2)::date::text AS "serviceDate",
      current_charge.revision, accepted.revision AS "acceptedRevision", current_charge.status,
      current_charge."invoiceReference", approved.total::text AS "approvedCents", accepted.total::text AS "invoicedCents",
      COALESCE(received.total, 0)::text AS "receivedCents"
    FROM encounter e
    JOIN appointment a ON a.practice_id = e.practice_id AND a.id = e.appointment_id
    JOIN patient p ON p.practice_id = e.practice_id AND p.id = e.patient_id
    JOIN membership m ON m.practice_id = e.practice_id AND m.user_id = e.clinician_id
    ${currentChargeJoin}
    JOIN LATERAL (
      SELECT COALESCE(sum((line->>'amountCents')::bigint), 0) AS total
      FROM jsonb_array_elements(current_charge.lines) line
    ) approved ON current_charge.revision IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT r.revision, (SELECT sum((line->>'amountCents')::bigint) FROM jsonb_array_elements(r.lines) line) AS total
      FROM charge_revision r
      WHERE r.practice_id = e.practice_id AND r.encounter_id = e.id AND EXISTS (
        SELECT 1 FROM charge_handover_event h
        WHERE h.practice_id = r.practice_id AND h.encounter_id = r.encounter_id AND h.revision = r.revision
          AND h.status = 'accepted'
      )
      ORDER BY r.revision DESC LIMIT 1
    ) accepted ON TRUE
    LEFT JOIN LATERAL (
      SELECT sum(net_cents) AS total FROM finance_entry
      WHERE practice_id = e.practice_id AND encounter_id = e.id
    ) received ON TRUE
    WHERE e.practice_id = $1 AND a.status IN ('ready_for_checkout', 'closed')
      AND ${single ? "e.id = $3" : filter.open
        ? "(current_charge.status <> 'accepted' OR accepted.total <> COALESCE(received.total, 0))"
        : "(a.starts_at AT TIME ZONE $2)::date = $3::date"}
    ORDER BY a.starts_at DESC, e.id
  `, [practiceId, practiceTimeZone, ...(single ? [filter.encounterId] : filter.open ? [] : [filter.date])])
  return rows.map(accountFrom)
}

async function accountFor(db: Query, practiceId: string, encounterId: string) {
  const [account] = await accounts(db, practiceId, { encounterId })
  if (!account) throw new HttpError(404, "not_found", "The requested financial account is unavailable.")
  return account
}

type EntryRow = Omit<FinanceEntry, "amountCents" | "recordedAt"> & { amountCents: string; recordedAt: Date }

const entryFields = `f.id, f.kind, f.method, f.net_cents::text AS "amountCents", f.reference, f.reason,
  f.reverses_entry_id AS "reversesEntryId", f.recorded_at AS "recordedAt", m.name AS "recordedBy"`
const entryTable = `FROM finance_entry f JOIN membership m ON m.practice_id = f.practice_id AND m.user_id = f.recorded_by`

function entryFrom(row: EntryRow): FinanceEntry {
  return { ...row, amountCents: cents(row.amountCents), recordedAt: row.recordedAt.toISOString() }
}

async function getDay({ db, actor }: Context, url: URL): Promise<FinanceDay> {
  const date = civilDate(url.searchParams.get("date"), "date")
  const view = url.searchParams.get("view") ?? "service"
  if (view !== "service" && view !== "open") invalid("Choose the service day or open accounts.")
  return transaction(db, async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    const items = await accounts(tx, actor.practiceId, { date, open: view === "open" })
    const { rows } = await tx.query<{ method: PaymentMethod; total: string }>(`
      SELECT method, sum(net_cents)::text AS total FROM finance_entry
      WHERE practice_id = $1 AND recorded_at >= $2::date::timestamp AT TIME ZONE $3
        AND recorded_at < ($2::date + 1)::timestamp AT TIME ZONE $3
      GROUP BY method
    `, [actor.practiceId, date, practiceTimeZone])
    const totals: FinanceDay["totals"] = { cash: 0, card: 0, eft: 0, biller: 0 }
    for (const row of rows) totals[row.method] = cents(row.total)
    return { accounts: items, totals }
  })
}

async function getAccount({ db, actor }: Context, id: string) {
  return transaction(db, async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    const account = await accountFor(tx, actor.practiceId, id)
    const { rows } = await tx.query<EntryRow>(`
      SELECT ${entryFields} ${entryTable} WHERE f.practice_id = $1 AND f.encounter_id = $2
      ORDER BY f.recorded_at DESC, f.id DESC
    `, [actor.practiceId, id])
    return { account, entries: rows.map(entryFrom) }
  })
}

async function entryInput(request: Request): Promise<FinanceEntryInput> {
  const input = await body(request, "requestId", "kind", "method", "amountCents", "reference", "reversesEntryId", "reason")
  const requestId = uuid(input.requestId, "requestId")
  const reason = input.reason === undefined ? undefined : requiredText(input.reason, "reason", 500)
  if (input.kind === "reversal") {
    if (!reason || input.method !== undefined || input.amountCents !== undefined || input.reference !== undefined) {
      invalid("A reversal requires the original entry and a reason.")
    }
    return { requestId, kind: "reversal", reason, reversesEntryId: uuid(input.reversesEntryId, "reversesEntryId") }
  }
  const { kind, method, amountCents } = input
  if ((kind !== "payment" && kind !== "refund") || input.reversesEntryId !== undefined) invalid("Choose a payment, refund or reversal.")
  if (method !== "cash" && method !== "card" && method !== "eft" && method !== "biller") invalid("Choose the payment method.")
  if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents <= 0) invalid("Enter a positive amount in cents.")
  const reference = input.reference === undefined ? undefined : requiredText(input.reference, "reference", 160)
  if (method !== "cash" && !reference) invalid("Enter the payment or refund reference.")
  if (kind === "refund" && !reason) invalid("Enter a reason for the refund.")
  return { requestId, kind, method, amountCents, reference, reason }
}

async function postEntry(request: Request, { db, actor }: Context, id: string) {
  const input = await entryInput(request)
  return transaction(db, async (tx) => {
    // Share the appointment lock with charge approval and biller reconciliation.
    await getEncounterAppointment(tx, actor.practiceId, id, true)
    const existing = async () => {
      const { rows: [row] } = await tx.query<EntryRow & { encounterId: string }>(`
        SELECT ${entryFields}, f.encounter_id AS "encounterId" ${entryTable} WHERE f.practice_id = $1 AND f.request_id = $2
      `, [actor.practiceId, input.requestId])
      if (!row) return
      const { encounterId, ...fields } = row
      const entry = entryFrom(fields)
      if (encounterId !== id || entry.kind !== input.kind || entry.reason !== (input.reason ?? null)
        || (input.kind === "reversal" ? entry.reversesEntryId !== input.reversesEntryId
          : entry.method !== input.method || Math.abs(entry.amountCents) !== input.amountCents || entry.reference !== (input.reference ?? null))) {
        throw new HttpError(409, "request_conflict", "This request was already used for another financial entry.")
      }
      return entry
    }
    const replay = await existing()
    if (replay) return replay

    const account = await accountFor(tx, actor.practiceId, id)
    let values: { method: PaymentMethod; amount: number; reference: string | null; reversal: string | null }
    if (input.kind === "reversal") {
      const original = await one<{ method: PaymentMethod; net: string; reversed: boolean }>(tx, `
        SELECT method, net_cents::text AS net, EXISTS (
          SELECT 1 FROM finance_entry r WHERE r.practice_id = f.practice_id AND r.encounter_id = f.encounter_id
            AND r.reverses_entry_id = f.id
        ) AS reversed
        FROM finance_entry f WHERE f.practice_id = $1 AND f.encounter_id = $2 AND f.id = $3 AND kind <> 'reversal'
      `, [actor.practiceId, id, input.reversesEntryId])
      if (original.reversed) throw new HttpError(409, "already_reversed", "This entry has already been reversed.")
      const amount = -cents(original.net)
      if (account.receivedCents + amount < 0) {
        throw new HttpError(409, "refund_exists", "Reverse the related refund before reversing this payment.")
      }
      values = { method: original.method, amount, reference: null, reversal: input.reversesEntryId }
    } else {
      if (account.status !== "accepted" || account.balanceCents === null) {
        throw new HttpError(409, "invoice_pending", "Wait for acceptance of the current invoice revision.")
      }
      const limit = input.kind === "payment" ? account.balanceCents : -account.balanceCents
      if (input.amountCents > limit) {
        throw new HttpError(409, "amount_exceeds_balance", input.kind === "payment" ? "The payment exceeds the outstanding balance." : "The refund exceeds the credit balance.")
      }
      if (input.reference && (await tx.query(`SELECT 1 FROM finance_entry f
        WHERE f.practice_id=$1 AND f.encounter_id=$2 AND f.kind=$3 AND f.method=$4 AND f.reference=$5
          AND NOT EXISTS (SELECT 1 FROM finance_entry r WHERE r.practice_id=f.practice_id AND r.encounter_id=f.encounter_id AND r.reverses_entry_id=f.id)`,
        [actor.practiceId, id, input.kind, input.method, input.reference])).rowCount) {
        throw new HttpError(409, "duplicate_reference", "This reference has already been recorded on this account.")
      }
      values = { method: input.method, amount: input.kind === "payment" ? input.amountCents : -input.amountCents, reference: input.reference ?? null, reversal: null }
    }
    if (!Number.isSafeInteger(account.receivedCents + values.amount)) {
      throw new HttpError(409, "amount_out_of_range", "The resulting balance exceeds the supported range.")
    }
    const { rows: [inserted] } = await tx.query<{ id: string }>(`
      INSERT INTO finance_entry (practice_id, encounter_id, request_id, kind, method, net_cents, reference, reason, reverses_entry_id, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (practice_id, request_id) DO NOTHING RETURNING id
    `, [actor.practiceId, id, input.requestId, input.kind, values.method, values.amount, values.reference, input.reason ?? null, values.reversal, actor.userId])
    if (!inserted) return (await existing())!
    await audit(tx, actor, `finance.${input.kind}`, "finance_entry", inserted.id)
    return entryFrom(await one<EntryRow>(tx, `SELECT ${entryFields} ${entryTable} WHERE f.practice_id = $1 AND f.id = $2`, [actor.practiceId, inserted.id]))
  })
}

async function receipt({ db, actor }: Context, entryId: string) {
  const row = await one<EntryRow & { encounterId: string; reversed: boolean }>(db, `
    SELECT ${entryFields}, f.encounter_id AS "encounterId", EXISTS (
      SELECT 1 FROM finance_entry r WHERE r.practice_id = f.practice_id AND r.encounter_id = f.encounter_id AND r.reverses_entry_id = f.id
    ) AS reversed ${entryTable} WHERE f.practice_id = $1 AND f.id = $2 AND f.kind = 'payment'
  `, [actor.practiceId, entryId])
  const account = await accountFor(db, actor.practiceId, row.encounterId)
  const entry = entryFrom(row)
  const amount = new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" }).format(entry.amountCents / 100)
  await audit(db, actor, "finance.receipt_downloaded", "finance_entry", entryId)
  const content = [actor.practiceName, "Payment acknowledgement", `Receipt ${entryId}`, `Invoice ${account.invoiceReference}`,
    `Patient ${account.patientName}`, `Recorded ${entry.recordedAt}`, `${amount} via ${entry.method}`,
    ...(entry.reference ? [`Payment reference ${entry.reference}`] : []), ...(row.reversed ? ["Reversed. This acknowledgement is void."] : [])]
  return new Response(content.join("\n") + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="receipt-${entryId}.txt"` } })
}

export async function handleFinance(request: Request, context: Context, url: URL) {
  const path = url.pathname
  if (path !== "/api/finance" && !path.startsWith("/api/finance/")) return
  requireRole(context.actor, "finance")
  if (path === "/api/finance" && request.method === "GET") return Response.json(await getDay(context, url))
  const account = /^\/api\/finance\/accounts\/([^/]+)(\/entries)?$/.exec(path)
  if (account) {
    const id = uuid(account[1], "encounterId")
    if (!account[2] && request.method === "GET") return Response.json(await getAccount(context, id))
    if (account[2] && request.method === "POST") return Response.json(await postEntry(request, context, id))
  }
  const payment = /^\/api\/finance\/entries\/([^/]+)\/receipt$/.exec(path)
  if (payment && request.method === "GET") return receipt(context, uuid(payment[1], "entryId"))
}
