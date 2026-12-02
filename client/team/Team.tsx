import { useState, type FormEvent } from "react"
import type { Actor, Profession, Role } from "../../shared/api"
import { Badge, Button, ConfirmDialog, CopyButton, Empty, ErrorNote, Field, InfoNote, Loading, Section, useToast } from "../components/ui"
import { api } from "../lib/api"
import { ALL_ROLES, professionLabel, roleLabel, staffRoles } from "../lib/format"
import { useAction, useLoad } from "../lib/hooks"
import { practiceInstant, practiceToday } from "../lib/time"

type Member = { userId: string; name: string; roles: Role[]; profession?: Profession | null; revoked: boolean }

export function TeamWorkspace({ actor }: { actor: Actor }) {
  const loaded = useLoad(() => api.members(), [])
  const [revoking, setRevoking] = useState<Member | null>(null)
  const action = useAction()
  const toast = useToast()
  const members = [...(loaded.data?.members ?? [])].sort((a, b) => Number(a.revoked) - Number(b.revoked) || a.name.localeCompare(b.name))

  const revoke = async () => {
    if (!revoking) return
    const done = await action.run("revoke", () => api.revoke(revoking.userId))
    if (done) {
      toast(`Access revoked for ${revoking.name}`)
      setRevoking(null)
      await loaded.reload()
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Team</h1>
          <p className="muted">Named accounts for {actor.practiceName}. Each person signs in with a password and an authenticator app.</p>
        </div>
      </header>
      <div className="split split-wide">
        <Section title="Staff" id="staff">
          {!loaded.data ? (
            loaded.error ? (
              <ErrorNote error={loaded.error} />
            ) : (
              <Loading label="Loading staff" />
            )
          ) : members.length === 0 ? (
            <Empty title="No staff yet">Invite the first person using the form.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">Practice staff and their roles</caption>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Roles</th>
                    <th scope="col">Access</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.userId} className={m.revoked ? "is-muted" : undefined}>
                      <td>
                        {m.name}
                        {m.userId === actor.userId ? <span className="tag">You</span> : null}
                      </td>
                      <td>{staffRoles(m)}</td>
                      <td>{m.revoked ? <Badge tone="muted">Revoked</Badge> : <Badge tone="done">Active</Badge>}</td>
                      <td className="num">
                        {!m.revoked && m.userId !== actor.userId ? (
                          <Button size="sm" variant="danger" onClick={() => setRevoking(m)}>
                            Revoke access
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <ErrorNote error={action.error} onDismiss={action.clear} />
        </Section>
        <div className="stack">
          <Invite onInvited={loaded.reload} />
          <DiaryHours members={members} />
        </div>
      </div>
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke access for ${revoking?.name}?`}
        confirmLabel="Revoke access"
        danger
        pending={action.pending === "revoke"}
        onConfirm={() => void revoke()}
        onCancel={() => setRevoking(null)}
      >
        <p>Their active sessions end and they can no longer sign in. Records they created stay attributed to them.</p>
      </ConfirmDialog>
    </div>
  )
}

function Invite({ onInvited }: { onInvited: () => Promise<void> }) {
  const [email, setEmail] = useState("")
  const [name, setName] = useState("")
  const [roles, setRoles] = useState<Role[]>([])
  const [profession, setProfession] = useState<Profession>("doctor")
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null)
  const action = useAction()
  const toast = useToast()

  const toggle = (role: Role) => setRoles((rs) => (rs.includes(role) ? rs.filter((r) => r !== role) : [...rs, role]))
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const done = await action.run("invite", () => api.invite({
      email: email.trim(), name: name.trim(), roles, profession: roles.includes("clinician") ? profession : undefined,
    }))
    if (done) {
      setIssued({ name: name.trim(), token: done.token })
      toast(`Invitation created for ${name.trim()}`)
      setEmail("")
      setName("")
      setRoles([])
      setProfession("doctor")
      await onInvited()
    }
  }
  const link = issued ? `${window.location.origin}/#/accept?token=${encodeURIComponent(issued.token)}` : ""

  return (
    <Section title="Invite a staff member" headingLevel={2}>
      {issued ? (
        <InfoNote tone="ok">
          <p>
            Give this invitation link to {issued.name} in person or over a channel the practice trusts. It is shown once.
          </p>
          <code className="token">{link}</code>
          <div className="row-actions">
            <CopyButton text={link} label="Copy link" />
            <CopyButton text={issued.token} label="Copy token only" />
            <Button size="sm" variant="quiet" onClick={() => setIssued(null)}>
              Done
            </Button>
          </div>
        </InfoNote>
      ) : null}
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <Field label="Full name">{(id) => <input id={id} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
          <Field label="Work email">{(id) => <input id={id} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
        </div>
        <fieldset className="radios">
          <legend>Roles</legend>
          {ALL_ROLES.map((r) => (
            <label key={r} className="check check-inline">
              <input type="checkbox" checked={roles.includes(r)} onChange={() => toggle(r)} />
              <span>{roleLabel[r]}</span>
            </label>
          ))}
        </fieldset>
        {roles.includes("clinician") && (
          <Field label="Clinical profession">{(id) => (
            <select id={id} value={profession} onChange={(event) => setProfession(event.target.value as Profession)}>
              <option value="doctor">Doctor</option>
              <option value="dentist">Dentist</option>
            </select>
          )}</Field>
        )}
        <ErrorNote error={action.error} onDismiss={action.clear} />
        <Button type="submit" variant="primary" pending={action.pending === "invite"} disabled={roles.length === 0}>
          Create invitation
        </Button>
      </form>
    </Section>
  )
}

function DiaryHours({ members }: { members: Member[] }) {
  const clinicians = members.filter((m) => m.roles.includes("clinician") && !m.revoked)
  const [clinicianId, setClinicianId] = useState("")
  const [date, setDate] = useState(practiceToday)
  const [begins, setBegins] = useState("08:00")
  const [ends, setEnds] = useState("17:00")
  const action = useAction()
  const toast = useToast()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const done = await action.run("hours", () =>
      api.setAvailability({ date, clinicianId, beginsAt: practiceInstant(date, begins), endsAt: practiceInstant(date, ends) }),
    )
    if (done) toast(`Hours saved for ${clinicians.find((c) => c.userId === clinicianId)?.name ?? "clinician"} on ${date}`)
  }
  return (
    <Section title="Diary hours for one day" headingLevel={2}>
      <p className="muted small">Overrides the weekly schedule for one clinician on one date.</p>
      <form className="stack" onSubmit={submit}>
        <Field label="Clinician">
          {(id) => (
            <select id={id} required value={clinicianId} onChange={(e) => setClinicianId(e.target.value)}>
              <option value="">Choose a clinician</option>
              {clinicians.map((c) => (
                <option key={c.userId} value={c.userId}>
                  {c.name} ({professionLabel[c.profession ?? "doctor"]})
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="grid-3">
          <Field label="Date">{(id) => <input id={id} type="date" required value={date} onChange={(e) => setDate(e.target.value)} />}</Field>
          <Field label="From">{(id) => <input id={id} type="time" required step={900} value={begins} onChange={(e) => setBegins(e.target.value)} />}</Field>
          <Field label="To">{(id) => <input id={id} type="time" required step={900} value={ends} onChange={(e) => setEnds(e.target.value)} />}</Field>
        </div>
        <ErrorNote error={action.error ?? (ends <= begins ? "The end time must be after the start time." : null)} onDismiss={action.clear} />
        <Button type="submit" variant="primary" pending={action.pending === "hours"} disabled={!clinicianId || ends <= begins}>
          Save hours
        </Button>
      </form>
    </Section>
  )
}
