import { useEffect, useState, type FormEvent } from "react"
import type { Actor, Appointment, Charge } from "../../shared/api"
import { ChargeSummary } from "../consult/ChargePanel"
import { Badge, Button, Empty, ErrorNote, Field, InfoNote, Loading, useToast } from "../components/ui"
import { api } from "../lib/api"
import { appointmentStatus, handoverStatus, patientFileName, patientName } from "../lib/format"
import { useAction, useLoad, useShortcuts } from "../lib/hooks"
import { practiceDateTime, practiceTime } from "../lib/time"

type Item = { appointment: Appointment; charge: Charge | null }

function stage(item: Item): { order: number; label: string } {
  const c = item.charge
  if (!c) return { order: 2, label: "Waiting for the clinician to approve charges" }
  if (c.status === "uncertain") return { order: 0, label: "Confirm with the biller whether the slip arrived before resending" }
  if (c.status === "failed") return { order: 0, label: "The biller rejected the slip. Fix and resend" }
  if (c.status === "pending") return { order: 1, label: "Send the approved slip to the biller" }
  if (c.status === "exported") return { order: 1, label: "Record the biller's response" }
  return { order: 3, label: "Close the visit" }
}

export function CheckoutWorkspace({ actor }: { actor: Actor }) {
  const loaded = useLoad(() => api.checkout(), [])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const items = [...(loaded.data?.items ?? [])].sort((a, b) => stage(a).order - stage(b).order || a.appointment.updatedAt.localeCompare(b.appointment.updatedAt))
  const selected = items.find((i) => i.appointment.id === selectedId) ?? items[0] ?? null
  const canAct = actor.roles.includes("billing") || actor.roles.includes("reception")

  // Refresh on focus and every 10 seconds while visible, so a slip approved in the consulting room shows up.
  useEffect(() => {
    const onFocus = () => void loaded.reload()
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void loaded.reload()
    }, 10000)
    window.addEventListener("focus", onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener("focus", onFocus)
    }
  }, [loaded.reload])

  useShortcuts({
    r: () => void loaded.reload(),
    j: () => step(1),
    k: () => step(-1),
  })
  function step(delta: number) {
    if (!items.length) return
    const i = items.findIndex((x) => x.appointment.id === selected?.appointment.id)
    const next = items[Math.min(Math.max(i + delta, 0), items.length - 1)]!
    setSelectedId(next.appointment.id)
    document.getElementById(`co-${next.appointment.id}`)?.focus()
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Checkout</h1>
          <p className="muted">Approved charge slips go to the practice's biller. Close each visit once the biller has accepted it.</p>
        </div>
        <Button size="sm" onClick={() => void loaded.reload()} pending={loaded.loading} shortcut="r">
          Refresh
        </Button>
      </header>
      {!loaded.data ? (
        loaded.error ? (
          <ErrorNote error={loaded.error} />
        ) : (
          <Loading label="Loading checkout" />
        )
      ) : items.length === 0 ? (
        <Empty title="Nothing waiting for checkout">Visits appear here when the clinician ends the consultation.</Empty>
      ) : (
        <div className="split">
          <ul className="worklist" aria-label="Visits awaiting checkout">
            {items.map((item) => {
              const s = stage(item)
              const a = item.appointment
              const hs = item.charge ? handoverStatus[item.charge.status] : null
              return (
                <li key={a.id}>
                  <button
                    id={`co-${a.id}`}
                    type="button"
                    className={`work-row ${selected?.appointment.id === a.id ? "is-selected" : ""}`}
                    aria-current={selected?.appointment.id === a.id ? "true" : undefined}
                    onClick={() => setSelectedId(a.id)}
                  >
                    <span className="work-main">
                      <strong>{patientFileName(a.patient)}</strong>
                      <span className="muted small">
                        Booked {practiceTime(a.startsAt)}, {appointmentStatus[a.status].label.toLowerCase()}
                      </span>
                      <span className="work-next">{s.label}</span>
                    </span>
                    {hs ? <Badge tone={hs.tone}>{hs.label}</Badge> : <Badge tone="neutral">No slip yet</Badge>}
                  </button>
                </li>
              )
            })}
          </ul>
          {selected ? <CheckoutDetail key={selected.appointment.id} item={selected} canAct={canAct} onChanged={loaded.reload} /> : null}
        </div>
      )}
    </div>
  )
}

function CheckoutDetail({ item, canAct, onChanged }: { item: Item; canAct: boolean; onChanged: () => Promise<void> }) {
  const { appointment: a, charge } = item
  const action = useAction()
  const toast = useToast()
  const [status, setStatus] = useState<"exported" | "accepted" | "failed" | "uncertain">(
    charge?.status === "exported" || charge?.status === "uncertain" ? "accepted" : "exported",
  )
  const [invoiceReference, setInvoiceReference] = useState("")
  const encounterId = a.encounterId

  const record = async (e: FormEvent) => {
    e.preventDefault()
    if (!charge || !encounterId) return
    const done = await action.run("handover", () =>
      api.recordHandover(encounterId, {
        revision: charge.revision,
        status,
        ...(invoiceReference.trim() ? { invoiceReference: invoiceReference.trim() } : {}),
      }),
    )
    if (done) {
      toast(`Recorded: ${handoverStatus[done.status].label.toLowerCase()}`)
      setInvoiceReference("")
      await onChanged()
    }
  }

  const close = async () => {
    const done = await action.run("close", () => api.closeVisit(a.id))
    if (done) {
      toast(`Visit closed for ${patientName(done.patient)}`)
      await onChanged()
    }
  }

  const unresolved = charge?.status === "uncertain" || charge?.status === "exported"
  return (
    <section className="detail" aria-labelledby="co-title">
      <header className="detail-head">
        <div>
          <h2 id="co-title">{patientName(a.patient)}</h2>
          <p className="muted">
            Visit {a.encounterId?.slice(0, 8) ?? "not started"}, last change by {a.updatedByName} at {practiceDateTime(a.updatedAt)}
          </p>
        </div>
      </header>
      {!charge ? (
        <InfoNote tone="warn">
          <p>The clinician has not approved charges for this visit yet. It will update here once they do.</p>
        </InfoNote>
      ) : (
        <>
          <ChargeSummary charge={charge} />
          {charge.status === "uncertain" ? (
            <InfoNote tone="warn">
              <p>
                We do not know whether the biller received revision {charge.revision}. Ask the biller, then record whether it was accepted or
                failed. Do not resend until this is resolved.
              </p>
            </InfoNote>
          ) : null}
          {charge.status === "failed" ? (
            <InfoNote tone="warn">
              <p>The biller rejected this slip. Ask the clinician to correct the charges if needed, then download and send it again.</p>
            </InfoNote>
          ) : null}
          {canAct && encounterId ? (
            <div className="action-block">
              <h3>Biller handover</h3>
              <div className="row-actions">
                <a
                  className={`btn btn-secondary btn-sm ${unresolved ? "is-disabled" : ""}`}
                  href={unresolved ? undefined : api.handoverFileUrl(encounterId)}
                  aria-disabled={unresolved || undefined}
                  download
                >
                  <span>Download slip revision {charge.revision}</span>
                </a>
                {unresolved ? <span className="muted small">Resolve the current handover before sending again.</span> : null}
              </div>
              {charge.status !== "accepted" ? (
                <form className="stack" onSubmit={record}>
                  <Field label="Biller response">
                    {(id) => (
                      <select id={id} value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
                        <option value="exported">Sent to the biller</option>
                        <option value="accepted">Accepted by the biller</option>
                        <option value="failed">Rejected by the biller</option>
                        <option value="uncertain">Not sure it arrived</option>
                      </select>
                    )}
                  </Field>
                  {status === "accepted" ? (
                    <Field label="Biller invoice reference">
                      {(id) => <input id={id} required value={invoiceReference} onChange={(e) => setInvoiceReference(e.target.value)} />}
                    </Field>
                  ) : null}
                  <Button type="submit" variant="primary" pending={action.pending === "handover"}>
                    Record response
                  </Button>
                </form>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {canAct ? (
        <div className="action-block">
          <h3>Close visit</h3>
          <p className="muted small">
            {charge?.status === "accepted"
              ? "The biller accepted the slip. Closing ends the visit operationally. The note can still be signed afterwards."
              : "Available once the biller accepts the slip."}
          </p>
          <Button variant="primary" onClick={close} pending={action.pending === "close"} disabled={charge?.status !== "accepted"}>
            Close visit
          </Button>
        </div>
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
    </section>
  )
}
