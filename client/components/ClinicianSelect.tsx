import type { Clinician } from "../../shared/api"
import { professionLabel } from "../lib/format"
import { Field } from "./ui"

export function ClinicianSelect({
  clinicians,
  value,
  onChange,
  label = "Clinician",
  required = true,
  hint,
}: {
  clinicians: Clinician[] | null
  value: string
  onChange: (id: string) => void
  label?: string
  required?: boolean
  hint?: string
}) {
  const empty = clinicians !== null && clinicians.length === 0
  return (
    <Field label={label} hint={empty ? "No clinicians are visible to your role. Ask a practice manager to check the team setup." : hint}>
      {(id, d) => (
        <select id={id} aria-describedby={d} required={required} value={value} onChange={(e) => onChange(e.target.value)} disabled={!clinicians || empty}>
          <option value="">{clinicians ? "Choose a clinician" : "Loading clinicians"}</option>
          {(clinicians ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({professionLabel[c.profession]})
            </option>
          ))}
        </select>
      )}
    </Field>
  )
}
