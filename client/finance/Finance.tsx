import { useRef, useState, type FormEvent } from "react"
import type { FinanceAccount, FinanceEntry, FinanceEntryInput, PaymentMethod } from "../../shared/api"
import { Badge, Button, Empty, ErrorNote, Field, InfoNote, Loading, Section, useToast } from "../components/ui"
import { api } from "../lib/api"
import { handoverStatus, money, parseRand, professionLabel } from "../lib/format"
import { useAction, useLoad } from "../lib/hooks"
import { formatCivilDate, practiceDateTime, practiceToday } from "../lib/time"

const methods: Record<PaymentMethod, string> = { cash: "Cash", card: "Card", eft: "EFT", biller: "Via biller" }
const paymentMethods = Object.keys(methods) as PaymentMethod[]
const entryLabels = { payment: "Payment", refund: "Refund", reversal: "Reversal" }

function accountBalance(account: FinanceAccount) {
  const amount = account.balanceCents
  if (amount === null) return "Awaiting invoice"
  if (amount === 0) return "Settled"
  return amount > 0 ? `${money(amount)} due` : `${money(-amount)} credit`
}

export function FinanceWorkspace() {
  const [date, setDate] = useState(practiceToday)
  const [view, setView] = useState<"open" | "service">("open")
  const [selected, setSelected] = useState<string | null>(null)
  const day = useLoad(() => api.financeDay(date, view), [date, view])
  const totals = day.data?.totals
  const selectedAccount = useLoad(() => selected ? api.financeAccount(selected) : Promise.resolve(null), [selected])

  const refresh = async () => {
    await Promise.all([day.reload(), selectedAccount.reload()])
  }

  return (
    <div className="page stack">
      <header className="page-head">
        <div><h1>Finance</h1><p>Reconcile biller invoices and record collections.</p></div>
        <Button onClick={() => void refresh()} pending={day.loading}>Refresh</Button>
      </header>
      <Section title="Net collections" className="card">
        <Field label="Reporting date">{(id) => (
          <input id={id} type="date" value={date} onChange={(event) => event.target.value && setDate(event.target.value)} />
        )}</Field>
        <ErrorNote error={day.error} />
        {totals ? (
          <dl className="finance-totals">
            {paymentMethods.map((method) => (
              <div key={method}><dt>{methods[method]}</dt><dd>{money(totals[method])}</dd></div>
            ))}
          </dl>
        ) : day.loading ? <Loading label="Loading collections" /> : null}
      </Section>
      <div className="finance-layout">
        <Section title="Patient accounts" className="card">
          <Field label="Show accounts">{(id) => (
            <select id={id} value={view} onChange={(event) => setView(event.target.value === "service" ? "service" : "open")}>
              <option value="open">All open accounts</option>
              <option value="service">Visits on {formatCivilDate(date)}</option>
            </select>
          )}</Field>
          {day.data?.accounts.length ? (
            <ul className="myday-list">
              {day.data.accounts.map((account) => (
                <li key={account.encounterId}>
                  <button
                    type="button" className={`finance-row ${selected === account.encounterId ? "is-selected" : ""}`}
                    onClick={() => setSelected(account.encounterId)}
                    aria-current={selected === account.encounterId ? "true" : undefined}
                  >
                    <strong>{account.patientName}</strong><strong>{accountBalance(account)}</strong>
                    <span>{formatCivilDate(account.serviceDate)} · {account.providerName}</span>
                    {account.invoiceReference && <span>{account.invoiceReference}</span>}
                  </button>
                </li>
              ))}
            </ul>
          ) : day.data ? <Empty title="No accounts in this view" /> : null}
        </Section>
        {selected ? (
          <div className="stack">
            <ErrorNote error={selectedAccount.error} />
            {selectedAccount.data?.account.encounterId === selected
              ? <Account key={selected} {...selectedAccount.data} reload={refresh} />
              : selectedAccount.loading ? <Loading label="Loading the account" /> : null}
          </div>
        ) : <Section title="Account detail" className="card"><Empty title="Choose a patient account" /></Section>}
      </div>
    </div>
  )
}

function Account({ account, entries, reload }: { account: FinanceAccount; entries: FinanceEntry[]; reload: () => Promise<void> }) {
  const status = handoverStatus[account.status]
  const reversed = new Set(entries.map((entry) => entry.reversesEntryId))
  const [reversing, setReversing] = useState<FinanceEntry | null>(null)
  const balance = account.balanceCents
  const available = account.status === "accepted" && balance !== null && balance !== 0
  return (
    <Section title={account.patientName} className="card" actions={<Badge tone={status.tone}>{status.label}</Badge>}>
      <p className="muted">{formatCivilDate(account.serviceDate)} · {account.providerName} ({professionLabel[account.profession]})</p>
      <dl className="finance-totals">
        <div><dt>Invoice</dt><dd>{account.invoiceReference ?? "Awaiting acceptance"}</dd></div>
        <div><dt>Invoiced</dt><dd>{account.invoicedCents === null ? "Pending" : money(account.invoicedCents)}</dd></div>
        <div><dt>Net received</dt><dd>{money(account.receivedCents)}</dd></div>
        <div><dt>Balance</dt><dd>{accountBalance(account)}</dd></div>
      </dl>
      {account.revision !== account.acceptedRevision && (
        <InfoNote tone="warn">Awaiting acceptance of the current charge revision for {money(account.approvedCents)}. Record payments or refunds once it is accepted in Checkout.</InfoNote>
      )}
      {reversing ? (
        <EntryForm key={reversing.id} account={account} kind="reversal" original={reversing} cancel={() => setReversing(null)} onRecorded={async () => {
          setReversing(null)
          await reload()
        }} />
      ) : available ? (
        <EntryForm key={balance > 0 ? "payment" : "refund"} account={account} kind={balance > 0 ? "payment" : "refund"} onRecorded={reload} />
      ) : null}
      <h3>Transaction history</h3>
      {entries.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th scope="col">Transaction</th><th scope="col">Amount</th><th scope="col">Actions</th></tr></thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td>
                    <strong>{entryLabels[entry.kind]} · {methods[entry.method]}</strong>
                    {reversed.has(entry.id) && <span className="muted"> (reversed)</span>}
                    <div className="muted small">{practiceDateTime(entry.recordedAt)} · {entry.recordedBy}</div>
                    {(entry.reference || entry.reason) && <div className="small">{[entry.reference, entry.reason].filter(Boolean).join(" · ")}</div>}
                  </td>
                  <td>{money(entry.amountCents)}</td>
                  <td><div className="row-actions">
                    {entry.kind === "payment" && (
                      <a className="btn btn-secondary btn-sm" href={api.receiptUrl(entry.id)} download>{reversed.has(entry.id) ? "Void receipt" : "Receipt"}</a>
                    )}
                    {entry.kind !== "reversal" && !reversed.has(entry.id) && (
                      <Button size="sm" variant="quiet" onClick={() => setReversing(entry)}>Reverse</Button>
                    )}
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <Empty title="No transactions recorded" />}
    </Section>
  )
}

function EntryForm({ account, kind, original, cancel, onRecorded }: {
  account: FinanceAccount
  kind: FinanceEntryInput["kind"]
  original?: FinanceEntry
  cancel?: () => void
  onRecorded: () => Promise<void>
}) {
  const [method, setMethod] = useState<PaymentMethod>(original?.method ?? "cash")
  const [amount, setAmount] = useState("")
  const [reference, setReference] = useState("")
  const [reason, setReason] = useState("")
  const action = useAction()
  const toast = useToast()
  const previous = useRef<{ fingerprint: string; id: string } | null>(null)
  const amountCents = parseRand(amount)
  const maximum = Math.abs(account.balanceCents ?? 0)
  const canSubmit = kind === "reversal" ? Boolean(original && reason.trim())
    : amountCents !== null && Number.isSafeInteger(amountCents) && amountCents > 0 && amountCents <= maximum
      && (method === "cash" || Boolean(reference.trim())) && (kind !== "refund" || Boolean(reason.trim()))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit || action.pending) return
    const reasonText = reason.trim() || undefined
    const input = kind === "reversal"
      ? { kind, reversesEntryId: original!.id, reason: reasonText! }
      : { kind, method, amountCents: amountCents!, reference: reference.trim() || undefined, reason: reasonText }
    const fingerprint = JSON.stringify(input)
    if (previous.current?.fingerprint !== fingerprint) previous.current = { fingerprint, id: crypto.randomUUID() }
    const requestId = previous.current.id
    const entry = await action.run(kind, () => api.recordFinanceEntry(account.encounterId, { ...input, requestId }))
    if (entry) {
      previous.current = null
      setAmount("")
      setReference("")
      setReason("")
      toast(`${entryLabels[entry.kind]} recorded`)
      await onRecorded()
    }
  }
  const title = kind === "reversal" ? "Reverse transaction" : kind === "refund" ? "Record refund" : "Record payment"
  return (
    <form className="finance-form stack" onSubmit={submit}>
      <h3>{title}</h3>
      {original ? (
        <p>Reverse the {entryLabels[original.kind].toLowerCase()} of {money(Math.abs(original.amountCents))} recorded on {practiceDateTime(original.recordedAt)}.</p>
      ) : (
        <div className="grid-2">
          <Field label="Amount in rand" hint={`Up to ${money(maximum)}`}>{(id, hint) => (
            <input id={id} aria-describedby={hint} required inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
          )}</Field>
          <Field label="Method">{(id) => (
            <select id={id} value={method} onChange={(event) => setMethod(event.target.value as PaymentMethod)}>
              {paymentMethods.map((item) => <option key={item} value={item}>{methods[item]}</option>)}
            </select>
          )}</Field>
          <Field label="Transaction reference" hint={method === "cash" ? "Optional for cash" : undefined}>{(id, hint) => (
            <input id={id} aria-describedby={hint} required={method !== "cash"} maxLength={160} value={reference} onChange={(event) => setReference(event.target.value)} />
          )}</Field>
        </div>
      )}
      {kind !== "payment" && (
        <Field label="Reason">{(id) => (
          <input id={id} required maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
        )}</Field>
      )}
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button type="submit" variant="primary" disabled={!canSubmit} pending={Boolean(action.pending)}>{title}</Button>
        {cancel && <Button onClick={cancel} disabled={Boolean(action.pending)}>Cancel</Button>}
      </div>
    </form>
  )
}
