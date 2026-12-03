import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import type { Patient } from "../../shared/api"
import { api, ApiError } from "../lib/api"
import { patientFileName } from "../lib/format"
import { useDebounced } from "../lib/hooks"
import { formatCivilDate } from "../lib/time"
import { Button, ErrorNote, Field } from "./ui"

/**
 * Search before creating. Arrow keys move through matches and Enter selects. When nobody matches, the person
 * registers the patient here. A potential duplicate returns the candidates so staff pick the existing record or
 * explicitly confirm a separate person.
 */
export function PatientPicker({
  value,
  onChange,
  allowRegister = true,
  autoFocus,
  label = "Patient",
  inputRef,
}: {
  value: Patient | null
  onChange: (patient: Patient | null) => void
  allowRegister?: boolean
  autoFocus?: boolean
  label?: string
  inputRef?: React.RefObject<HTMLInputElement | null>
}) {
  const [query, setQuery] = useState("")
  const debounced = useDebounced(query.trim(), 250)
  const [results, setResults] = useState<Patient[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const [registering, setRegistering] = useState(false)
  const listId = useId()
  const localRef = useRef<HTMLInputElement>(null)
  const ref = inputRef ?? localRef

  useEffect(() => {
    if (debounced.length < 2) {
      setResults([])
      setSearchError(null)
      return
    }
    let cancelled = false
    setSearching(true)
    api
      .searchPatients(debounced)
      .then((r) => {
        if (cancelled) return
        setResults(r.patients)
        setActive(0)
        setSearchError(null)
      })
      .catch((e) => !cancelled && setSearchError(e instanceof ApiError ? e.message : "Search failed."))
      .finally(() => !cancelled && setSearching(false))
    return () => {
      cancelled = true
    }
  }, [debounced])

  if (value) {
    return (
      <div className="picked">
        <div>
          <span className="picked-label">{label}</span>
          <strong className="picked-name">{patientFileName(value)}</strong>
          <span className="picked-meta">Born {formatCivilDate(value.birthDate)}</span>
        </div>
        <Button size="sm" variant="quiet" onClick={() => onChange(null)}>
          Change
        </Button>
      </div>
    )
  }

  if (registering) {
    return (
      <RegisterPatient
        initialName={query}
        onCancel={() => setRegistering(false)}
        onDone={(patient) => {
          setRegistering(false)
          onChange(patient)
        }}
      />
    )
  }

  const showList = debounced.length >= 2
  return (
    <div className="picker">
      <Field label={label} hint="Search by surname, first name or date of birth (YYYY-MM-DD).">
        {(id, describedBy) => (
          <input
            id={id}
            ref={ref}
            autoFocus={autoFocus}
            type="search"
            autoComplete="off"
            role="combobox"
            aria-expanded={showList}
            aria-controls={listId}
            aria-activedescendant={showList && results[active] ? `${listId}-${active}` : undefined}
            aria-describedby={describedBy}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault()
                setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)))
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setActive((i) => Math.max(i - 1, 0))
              } else if (e.key === "Enter" && results[active]) {
                e.preventDefault()
                onChange(results[active]!)
              }
            }}
          />
        )}
      </Field>
      {showList ? (
        <ul className="picker-list" id={listId} role="listbox" aria-label="Matching patients" aria-busy={searching}>
          {results.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className="picker-option"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onChange(p)}
            >
              <strong>{patientFileName(p)}</strong>
              <span>Born {formatCivilDate(p.birthDate)}</span>
            </li>
          ))}
          {!searching && results.length === 0 && !searchError ? (
            <li className="picker-none" role="presentation">
              No patient matches “{debounced}”.
            </li>
          ) : null}
        </ul>
      ) : null}
      <ErrorNote error={searchError} />
      {allowRegister && debounced.length >= 2 && !searching ? (
        <Button size="sm" variant="quiet" onClick={() => setRegistering(true)}>
          Register a new patient
        </Button>
      ) : null}
    </div>
  )
}

function splitName(input: string): { firstName: string; lastName: string } {
  const parts = input.trim().split(/\s+/).filter((p) => !/^\d/.test(p))
  if (parts.length < 2) return { firstName: "", lastName: parts[0] ?? "" }
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1]! }
}

export function RegisterPatient({
  initialName = "",
  onDone,
  onCancel,
}: {
  initialName?: string
  onDone: (patient: Patient) => void
  onCancel: () => void
}) {
  const initial = splitName(initialName)
  const [firstName, setFirstName] = useState(initial.firstName)
  const [lastName, setLastName] = useState(initial.lastName)
  const [birthDate, setBirthDate] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [candidates, setCandidates] = useState<Patient[] | null>(null)

  const submit = async (confirmDistinct: boolean) => {
    setPending(true)
    setError(null)
    try {
      const patient = await api.registerPatient({
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        birthDate,
        ...(confirmDistinct ? { confirmDistinct: true } : {}),
      })
      onDone(patient)
    } catch (e) {
      if (e instanceof ApiError && e.code === "potential_duplicate") {
        setCandidates(await duplicateCandidates(e, lastName.trim(), birthDate))
      } else {
        setError(e instanceof Error ? e : new Error("Registration failed."))
      }
    } finally {
      setPending(false)
    }
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    void submit(false)
  }

  if (candidates) {
    return (
      <div className="duplicate" role="group" aria-labelledby="dup-title">
        <h3 id="dup-title">This may be an existing patient</h3>
        <p>
          Compare with the patient before continuing. Use the existing record if it is the same person.
        </p>
        <ul className="dup-list">
          {candidates.map((p) => (
            <li key={p.id}>
              <span>
                <strong>{patientFileName(p)}</strong> born {formatCivilDate(p.birthDate)}
              </span>
              <Button size="sm" variant="primary" onClick={() => onDone(p)}>
                Use this record
              </Button>
            </li>
          ))}
          {candidates.length === 0 ? <li>The server reported a likely match but returned no details.</li> : null}
        </ul>
        <div className="row-actions">
          <Button onClick={() => setCandidates(null)}>Edit details</Button>
          <Button variant="danger" pending={pending} onClick={() => void submit(true)}>
            Register {firstName} {lastName} as a separate person
          </Button>
        </div>
        <ErrorNote error={error} />
      </div>
    )
  }

  return (
    <form className="stack" onSubmit={onSubmit}>
      <h3 className="form-title">Register a new patient</h3>
      <div className="grid-2">
        <Field label="First name">
          {(id) => <input id={id} required value={firstName} onChange={(e) => setFirstName(e.target.value)} autoFocus />}
        </Field>
        <Field label="Surname">
          {(id) => <input id={id} required value={lastName} onChange={(e) => setLastName(e.target.value)} />}
        </Field>
      </div>
      <Field label="Date of birth">
        {(id) => (
          <input id={id} type="date" required value={birthDate} onChange={(e) => setBirthDate(e.target.value)} />
        )}
      </Field>
      <ErrorNote error={error} />
      <div className="row-actions">
        <Button onClick={onCancel}>Back to search</Button>
        <Button type="submit" variant="primary" pending={pending}>
          Register patient
        </Button>
      </div>
    </form>
  )
}

/** Prefer candidates in the 409 body. Otherwise search by surname and date of birth so staff can compare. */
async function duplicateCandidates(error: ApiError, lastName: string, birthDate: string): Promise<Patient[]> {
  const body = error.body as Record<string, unknown> | null
  const listed = body && (body.candidates ?? body.patients ?? body.matches)
  if (Array.isArray(listed)) return listed as Patient[]
  try {
    const [byName, byDate] = await Promise.all([api.searchPatients(lastName), api.searchPatients(birthDate)])
    const seen = new Map<string, Patient>()
    for (const p of [...byName.patients, ...byDate.patients]) {
      if (p.lastName.toLowerCase() === lastName.toLowerCase() || p.birthDate === birthDate) seen.set(p.id, p)
    }
    return [...seen.values()]
  } catch {
    return []
  }
}
