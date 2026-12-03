import { useEffect, useState, type FormEvent } from "react"
import type { Charge, ChargeLine } from "../../shared/api"
import { Badge, Button, ErrorNote, Loading, Section, useToast } from "../components/ui"
import { api } from "../lib/api"
import { centsToInput, handoverStatus, money, parseRand } from "../lib/format"
import { useAction, useLoad } from "../lib/hooks"

type DraftLine = { description: string; amount: string; code: string }

const emptyLine = (): DraftLine => ({ description: "", amount: "", code: "" })

export function ChargeSummary({ charge }: { charge: Charge }) {
  const total = charge.lines.reduce((n, l) => n + l.amountCents, 0)
  const status = handoverStatus[charge.status]
  return (
    <div className="slip">
      <div className="slip-head">
        <span>
          Slip <strong>{charge.reference}</strong>, revision {charge.revision}
        </span>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <table className="table table-compact">
        <caption className="sr-only">Approved charge lines</caption>
        <thead>
          <tr>
            <th scope="col">Service</th>
            <th scope="col">Code</th>
            <th scope="col" className="num">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {charge.lines.map((l, i) => (
            <tr key={i}>
              <td>{l.description}</td>
              <td>{l.code || <span className="muted">None</span>}</td>
              <td className="num">{money(l.amountCents)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={2}>
              Total
            </th>
            <td className="num">
              <strong>{money(total)}</strong>
            </td>
          </tr>
        </tfoot>
      </table>
      {charge.invoiceReference ? <p className="muted small">Biller invoice {charge.invoiceReference}</p> : null}
    </div>
  )
}

/** The assigned clinician approves services and any manual diagnosis code. Independent of note signing. */
export function ChargePanel({ encounterId, checkout }: { encounterId: string; checkout: boolean }) {
  const loaded = useLoad(() => api.charge(encounterId), [encounterId])
  const [editing, setEditing] = useState(false)
  const { reload } = loaded
  useEffect(() => {
    if (!checkout || editing) return
    const refresh = () => {
      if (document.visibilityState === "visible") void reload()
    }
    const timer = window.setInterval(refresh, 10_000)
    window.addEventListener("focus", refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener("focus", refresh)
    }
  }, [checkout, editing, reload])
  if (!loaded.data) return loaded.error ? <ErrorNote error={loaded.error} /> : <Loading label="Loading the charge slip" />
  const charge = loaded.data.charge
  return (
    <Section
      title="Charge slip"
      headingLevel={3}
      actions={
        charge && !editing ? (
          <Button size="sm" onClick={() => setEditing(true)}>
            Correct charges
          </Button>
        ) : null
      }
    >
      <ErrorNote error={loaded.error} />
      {charge && !editing ? (
        <ChargeSummary charge={charge} />
      ) : (
        <ChargeEditor
          encounterId={encounterId}
          charge={charge}
          onCancel={charge ? () => setEditing(false) : undefined}
          onSaved={async () => {
            setEditing(false)
            await loaded.reload()
          }}
        />
      )}
    </Section>
  )
}

function ChargeEditor({
  encounterId,
  charge,
  onSaved,
  onCancel,
}: {
  encounterId: string
  charge: Charge | null
  onSaved: () => Promise<void>
  onCancel?: () => void
}) {
  const [lines, setLines] = useState<DraftLine[]>(() =>
    charge ? charge.lines.map((l) => ({ description: l.description, amount: centsToInput(l.amountCents), code: l.code ?? "" })) : [emptyLine()],
  )
  const [reason, setReason] = useState("")
  const action = useAction()
  const toast = useToast()

  const parsed = lines.map((l) => ({ ...l, cents: parseRand(l.amount) }))
  const invalid = parsed.some((l) => !l.description.trim() || l.cents === null)
  const total = parsed.reduce((n, l) => n + (l.cents ?? 0), 0)
  const update = (i: number, patch: Partial<DraftLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (invalid) return
    const body: ChargeLine[] = parsed.map((l) => ({
      description: l.description.trim(),
      amountCents: l.cents!,
      ...(l.code.trim() ? { code: l.code.trim().toUpperCase() } : {}),
    }))
    const result = await action.run("approve", () =>
      api.approveCharge(encounterId, { revision: charge?.revision ?? null, lines: body, ...(charge ? { reason: reason.trim() } : {}) }),
    )
    if (result) {
      toast(charge ? `Correction approved as revision ${result.revision}` : `Charges approved, slip ${result.reference}`)
      await onSaved()
    }
  }

  return (
    <form className="stack" onSubmit={submit}>
      {charge ? (
        <p className="muted small">
          Correcting revision {charge.revision}. A correction creates a linked revision and the biller is told about the change.
        </p>
      ) : (
        <p className="muted small">Approve the services for this visit. Reception can check out once this is approved, even if the note is unsigned.</p>
      )}
      <table className="table table-edit">
        <caption className="sr-only">Charge lines</caption>
        <thead>
          <tr>
            <th scope="col">Service</th>
            <th scope="col">Diagnosis code (optional)</th>
            <th scope="col" className="num">
              Amount (R)
            </th>
            <th scope="col">
              <span className="sr-only">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {parsed.map((l, i) => (
            <tr key={i}>
              <td>
                <input
                  aria-label={`Service ${i + 1}`}
                  required
                  value={l.description}
                  placeholder="Consultation"
                  onChange={(e) => update(i, { description: e.target.value })}
                />
              </td>
              <td>
                <input
                  aria-label={`Diagnosis code ${i + 1}`}
                  value={l.code}
                  placeholder="ICD-10, as approved"
                  onChange={(e) => update(i, { code: e.target.value })}
                />
              </td>
              <td className="num">
                <input
                  aria-label={`Amount in rand ${i + 1}`}
                  aria-invalid={l.amount !== "" && l.cents === null}
                  inputMode="decimal"
                  required
                  value={l.amount}
                  placeholder="0.00"
                  onChange={(e) => update(i, { amount: e.target.value })}
                />
              </td>
              <td>
                {lines.length > 1 ? (
                  <Button size="sm" variant="quiet" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                    Remove
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={2}>
              <Button size="sm" variant="quiet" onClick={() => setLines((ls) => [...ls, emptyLine()])}>
                Add line
              </Button>
            </td>
            <td className="num">
              <strong>{money(total)}</strong>
            </td>
            <td />
          </tr>
        </tfoot>
      </table>
      {charge ? (
        <label className="field">
          <span>Reason for correction</span>
          <input required value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        {onCancel ? <Button onClick={onCancel}>Keep current slip</Button> : null}
        <Button type="submit" variant="primary" pending={action.pending === "approve"} disabled={invalid || (charge !== null && !reason.trim())}>
          {charge ? "Approve correction" : "Approve charges"}
        </Button>
      </div>
    </form>
  )
}
