import { useMemo, useRef, useState, type FormEvent } from "react"
import type { Appointment, Day, Patient } from "../../shared/api"
import { PatientPicker } from "../components/PatientPicker"
import { Badge, Button, ConfirmDialog, DefinitionList, ErrorNote, Field, InfoNote, useToast } from "../components/ui"
import { api } from "../lib/api"
import { appointmentStatus, patientFileName, patientName } from "../lib/format"
import { useAction } from "../lib/hooks"
import {
  ageOn,
  formatCivilDate,
  minutesToClock,
  practiceDateOf,
  practiceInstant,
  practiceMinutes,
  practiceTime,
  practiceDateTime,
  practiceToday,
} from "../lib/time"
import { nextAction, waitText } from "./queue"

const DURATIONS = [10, 15, 20, 30, 45, 60]

function ClinicianSelect({ day, value, onChange }: { day: Day; value: string; onChange: (id: string) => void }) {
  return (
    <Field label="Clinician">
      {(id) => (
        <select id={id} required value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="" disabled>
            Choose a clinician
          </option>
          {day.clinicians.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      )}
    </Field>
  )
}

function TimeFields({
  date,
  time,
  duration,
  onDate,
  onTime,
  onDuration,
  allowDate = true,
}: {
  date: string
  time: string
  duration: number
  onDate: (v: string) => void
  onTime: (v: string) => void
  onDuration: (v: number) => void
  allowDate?: boolean
}) {
  return (
    <div className="grid-3">
      {allowDate ? (
        <Field label="Date">{(id) => <input id={id} type="date" required value={date} onChange={(e) => onDate(e.target.value)} />}</Field>
      ) : null}
      <Field label="Start">
        {(id) => <input id={id} type="time" required step={300} value={time} onChange={(e) => onTime(e.target.value)} />}
      </Field>
      <Field label="Length">
        {(id) => (
          <select id={id} value={duration} onChange={(e) => onDuration(Number(e.target.value))}>
            {DURATIONS.map((d) => (
              <option key={d} value={d}>
                {d} min
              </option>
            ))}
          </select>
        )}
      </Field>
    </div>
  )
}

function range(date: string, time: string, duration: number) {
  const startsAt = practiceInstant(date, time)
  return { startsAt, endsAt: new Date(new Date(startsAt).getTime() + duration * 60000).toISOString() }
}

function roundedNow(): string {
  const m = practiceMinutes(new Date())
  return minutesToClock(Math.ceil(m / 5) * 5)
}

export function BookForm({
  day,
  initial,
  onDone,
  onCancel,
}: {
  day: Day
  initial: { clinicianId?: string; time?: string; patient?: Patient | null }
  onDone: (appointment: Appointment) => void
  onCancel: () => void
}) {
  const [patient, setPatient] = useState<Patient | null>(initial.patient ?? null)
  const [clinicianId, setClinicianId] = useState(initial.clinicianId ?? day.clinicians[0]?.id ?? "")
  const [date, setDate] = useState(day.date)
  const [time, setTime] = useState(initial.time ?? "08:00")
  const [duration, setDuration] = useState(15)
  const action = useAction()
  const toast = useToast()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!patient) return
    const booked = await action.run("book", () => api.book({ patientId: patient.id, clinicianId, ...range(date, time, duration) }))
    if (booked) {
      toast(`Booked ${patientName(booked.patient)} at ${practiceTime(booked.startsAt)}`)
      onDone(booked)
    }
  }

  return (
    <form className="stack" onSubmit={submit} aria-labelledby="book-title">
      <h2 id="book-title" className="panel-title">
        Book an appointment
      </h2>
      <PatientPicker value={patient} onChange={setPatient} autoFocus={!patient} />
      <ClinicianSelect day={day} value={clinicianId} onChange={setClinicianId} />
      <TimeFields date={date} time={time} duration={duration} onDate={setDate} onTime={setTime} onDuration={setDuration} />
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" pending={action.pending === "book"} disabled={!patient || !clinicianId}>
          Book appointment
        </Button>
      </div>
    </form>
  )
}

export function WalkInForm({
  day,
  initialPatient,
  onDone,
  onCancel,
}: {
  day: Day
  initialPatient?: Patient | null
  onDone: (appointment: Appointment) => void
  onCancel: () => void
}) {
  const leastBusy = useMemo(() => {
    const waiting = (id: string) => day.appointments.filter((a) => a.clinicianId === id && a.status === "arrived").length
    return [...day.clinicians].sort((a, b) => waiting(a.id) - waiting(b.id))[0]?.id ?? ""
  }, [day])
  const [patient, setPatient] = useState<Patient | null>(initialPatient ?? null)
  const [clinicianId, setClinicianId] = useState(leastBusy)
  const [time, setTime] = useState(roundedNow)
  const [duration, setDuration] = useState(15)
  const [identityConfirmed, setIdentityConfirmed] = useState(false)
  // One request ID per walk-in, reused on retry so a repeated submit cannot create a second arrival.
  const requestId = useRef(crypto.randomUUID())
  const action = useAction()
  const toast = useToast()
  const isToday = day.date === practiceToday()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!patient || !identityConfirmed) return
    const created = await action.run("walkin", () =>
      api.walkIn({
        patientId: patient.id,
        clinicianId,
        ...range(day.date, time, duration),
        identityConfirmed: true,
        requestId: requestId.current,
      }),
    )
    if (created) {
      toast(`${patientName(created.patient)} added as a walk-in and checked in`)
      requestId.current = crypto.randomUUID()
      onDone(created)
    }
  }

  return (
    <form className="stack" onSubmit={submit} aria-labelledby="walkin-title">
      <h2 id="walkin-title" className="panel-title">
        Add a walk-in
      </h2>
      {!isToday ? <InfoNote tone="warn">Walk-ins are added to today. Switch the diary to today first.</InfoNote> : null}
      <PatientPicker value={patient} onChange={setPatient} autoFocus={!patient} />
      <ClinicianSelect day={day} value={clinicianId} onChange={setClinicianId} />
      <TimeFields date={day.date} time={time} duration={duration} onDate={() => {}} onTime={setTime} onDuration={setDuration} allowDate={false} />
      <IdentityCheck checked={identityConfirmed} onChange={setIdentityConfirmed} patient={patient} />
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button
          type="submit"
          variant="primary"
          pending={action.pending === "walkin"}
          disabled={!patient || !clinicianId || !identityConfirmed || !isToday}
        >
          Add walk-in and check in
        </Button>
      </div>
    </form>
  )
}

function IdentityCheck({
  checked,
  onChange,
  patient,
  id,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  patient: Patient | null
  id?: string
}) {
  return (
    <label className="check">
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} required />
      <span>
        I confirmed the patient's full name
        {patient ? ` (${patientName(patient)})` : ""} and date of birth
        {patient ? ` (${formatCivilDate(patient.birthDate)})` : ""} with them in person.
      </span>
    </label>
  )
}

export function MoveForm({
  day,
  appointment,
  onDone,
  onCancel,
}: {
  day: Day
  appointment: Appointment
  onDone: (appointment: Appointment) => void
  onCancel: () => void
}) {
  const [clinicianId, setClinicianId] = useState(appointment.clinicianId)
  const [date, setDate] = useState(practiceDateOf(appointment.startsAt))
  const [time, setTime] = useState(practiceTime(appointment.startsAt))
  const [duration, setDuration] = useState(() => {
    const d = Math.round((new Date(appointment.endsAt).getTime() - new Date(appointment.startsAt).getTime()) / 60000)
    return DURATIONS.includes(d) ? d : 15
  })
  const action = useAction()
  const toast = useToast()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const moved = await action.run("move", () =>
      api.updateAppointment(appointment.id, { revision: appointment.revision, clinicianId, ...range(date, time, duration) }),
    )
    if (moved) {
      toast(`Moved ${patientName(moved.patient)} to ${practiceDateTime(moved.startsAt)}`)
      onDone(moved)
    }
  }

  return (
    <form className="stack" onSubmit={submit} aria-labelledby="move-title">
      <h2 id="move-title" className="panel-title">
        Reschedule {patientName(appointment.patient)}
      </h2>
      <p className="muted">
        Currently {practiceDateTime(appointment.startsAt)}. The original booking stays in the appointment history.
      </p>
      <ClinicianSelect day={day} value={clinicianId} onChange={setClinicianId} />
      <TimeFields date={date} time={time} duration={duration} onDate={setDate} onTime={setTime} onDuration={setDuration} />
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <div className="row-actions">
        <Button onClick={onCancel}>Back</Button>
        <Button type="submit" variant="primary" pending={action.pending === "move"}>
          Save new time
        </Button>
      </div>
    </form>
  )
}

export function AppointmentDetail({
  day,
  appointment,
  now,
  canBook,
  onChanged,
  onMove,
  onClose,
}: {
  day: Day
  appointment: Appointment
  now: number
  canBook: boolean
  onChanged: () => void
  onMove: () => void
  onClose: () => void
}) {
  const names = new Map(day.clinicians.map((c) => [c.id, c.name]))
  const clinician = names.get(appointment.clinicianId) ?? "Unassigned"
  const status = appointmentStatus[appointment.status]
  const isToday = day.date === practiceToday()
  const [identityConfirmed, setIdentityConfirmed] = useState(false)
  const [confirm, setConfirm] = useState<null | "cancelled" | "no_show">(null)
  const action = useAction()
  const toast = useToast()
  const wait = waitText(appointment, now)

  const checkIn = async () => {
    const done = await action.run("checkin", () => api.checkIn(appointment.id))
    if (done) {
      toast(`Checked in ${patientName(done.patient)}`)
      setIdentityConfirmed(false)
      onChanged()
    }
  }

  const outcome = async (status: "cancelled" | "no_show") => {
    const done = await action.run(status, () => api.updateAppointment(appointment.id, { revision: appointment.revision, status }))
    setConfirm(null)
    if (done) {
      toast(`${patientName(done.patient)} marked ${status === "cancelled" ? "cancelled" : "no-show"}`)
      onChanged()
    }
  }

  const today = practiceToday()
  return (
    <div className="stack" aria-labelledby="detail-title">
      <div className="detail-head">
        <div>
          <h2 id="detail-title" className="panel-title">
            {patientFileName(appointment.patient)}
          </h2>
          <p className="muted">
            Born {formatCivilDate(appointment.patient.birthDate)}, age {ageOn(appointment.patient.birthDate, today)}
          </p>
        </div>
        <Button size="sm" variant="quiet" onClick={onClose} aria-label="Close appointment details">
          Close
        </Button>
      </div>
      <div className="detail-status">
        <Badge tone={status.tone}>{status.label}</Badge>
        {appointment.walkIn ? <span className="tag">Walk-in</span> : null}
      </div>
      <p className="next-action">{nextAction(appointment, now, clinician, isToday)}</p>
      <DefinitionList
        items={[
          ["Time", `${practiceTime(appointment.startsAt)} to ${practiceTime(appointment.endsAt)}`],
          ["Clinician", clinician],
          ["Arrived", appointment.arrivedAt ? `${practiceTime(appointment.arrivedAt)}${wait ? `, waiting ${wait}` : ""}` : "Not yet"],
          ["Last change", `${appointment.updatedByName} at ${practiceDateTime(appointment.updatedAt)}`],
        ]}
      />
      {canBook && appointment.status === "booked" ? (
        <div className="action-block">
          <h3>Check in</h3>
          <IdentityCheck
            id="checkin-identity"
            checked={identityConfirmed}
            onChange={setIdentityConfirmed}
            patient={appointment.patient}
          />
          <Button variant="primary" onClick={checkIn} pending={action.pending === "checkin"} disabled={!identityConfirmed}>
            Check in
          </Button>
        </div>
      ) : null}
      {appointment.status === "ready_for_checkout" ? (
        <InfoNote>
          <p>
            The consultation has ended. <a href="#/checkout">Open checkout</a> to hand the charge slip to the biller.
          </p>
        </InfoNote>
      ) : null}
      {canBook && (appointment.status === "booked" || appointment.status === "arrived") ? (
        <div className="row-actions">
          <Button onClick={onMove}>Reschedule</Button>
          {appointment.status === "booked" ? <Button onClick={() => setConfirm("no_show")}>Mark no-show</Button> : null}
          <Button variant="danger" onClick={() => setConfirm("cancelled")}>
            Cancel appointment
          </Button>
        </div>
      ) : null}
      <ErrorNote error={action.error} onDismiss={action.clear} />
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "no_show" ? "Mark as no-show?" : "Cancel this appointment?"}
        confirmLabel={confirm === "no_show" ? "Mark no-show" : "Cancel appointment"}
        danger
        pending={action.pending === confirm}
        onConfirm={() => confirm && void outcome(confirm)}
        onCancel={() => setConfirm(null)}
      >
        <p>
          {patientName(appointment.patient)} at {practiceTime(appointment.startsAt)} with {clinician}. The slot becomes free and the
          appointment stays in the history.
        </p>
      </ConfirmDialog>
    </div>
  )
}
