import { useState } from "react"
import {
  consultationLabels, dentalLocation, dentalSurfaces, observationLabels, toothArches,
  type Consultation, type DentalFinding, type DentalSurface, type Observation,
} from "../../shared/consultation"
import { Button, Field } from "../components/ui"
import { formatCivilDate } from "../lib/time"

export function ConsultationForm({ value, onChange, disabled }: {
  value: Consultation
  onChange: (value: Consultation) => void
  disabled: boolean
}) {
  const labels = consultationLabels(value.kind)
  const field = (key: keyof typeof labels, rows = 2) => (
    <Field label={labels[key]}>
      {(id) => <textarea id={id} rows={rows} maxLength={8000} value={value[key]} onChange={(event) => onChange({ ...value, [key]: event.target.value })} />}
    </Field>
  )
  return (
    <fieldset className="consultation-form" disabled={disabled}>
      <legend className="sr-only">Consultation record</legend>
      <div className="consultation-step">
        <h4>Presenting concern</h4>
        {field("reason")}
        {field("history", 3)}
      </div>
      <div className="consultation-step">
        <h4>Findings</h4>
        {field("examination", 3)}
        {value.kind === "dental" && <DentalChart findings={value.dentalFindings} onChange={(dentalFindings) => onChange({ ...value, dentalFindings })} />}
        <details className="consultation-observations" open={Object.values(value.observations).some((reading) => reading.trim()) || undefined}>
          <summary>Observations</summary>
          <div className="measurement-grid">
            {(Object.keys(observationLabels) as Observation[]).map((key) => (
              <Field key={key} label={observationLabels[key]}>
                {(id) => <input id={id} inputMode={key === "bloodPressure" ? "text" : "decimal"}
                  placeholder={key === "bloodPressure" ? "Systolic / diastolic" : undefined} maxLength={12}
                  value={value.observations[key] ?? ""}
                  onChange={(event) => onChange({ ...value, observations: { ...value.observations, [key]: event.target.value } })} />}
              </Field>
            ))}
          </div>
        </details>
      </div>
      <div className="consultation-step">
        <h4>Assessment and plan</h4>
        {field("assessment")}
        {field("treatment")}
        {field("plan", 3)}
        {field("followUp")}
        <Field label="Review by" hint="Optional. Recorded with the follow-up instructions.">
          {(id, hint) => <input id={id} type="date" aria-describedby={hint} value={value.reviewBy} onChange={(event) => onChange({ ...value, reviewBy: event.target.value })} />}
        </Field>
      </div>
    </fieldset>
  )
}

function DentalChart({ findings, onChange }: { findings: DentalFinding[]; onChange: (value: DentalFinding[]) => void }) {
  const [dentition, setDentition] = useState<keyof typeof toothArches>("permanent")
  const [selected, setSelected] = useState<number | null>(null)
  const current = selected === null ? undefined : findings[selected]

  function update(values: Partial<DentalFinding>) {
    onChange(findings.map((finding, index) => index === selected ? { ...finding, ...values } : finding))
  }
  function select(tooth: string | null) {
    const existing = tooth ? findings.findIndex((entry) => entry.tooth === tooth) : -1
    if (existing >= 0) {
      setSelected(existing)
    } else if (findings.length < 32) {
      setSelected(findings.length)
      onChange([...findings, { tooth, site: "", surfaces: [], finding: "" }])
    }
  }
  function toggle(surface: DentalSurface) {
    if (!current) return
    const surfaces = current.surfaces.includes(surface)
      ? current.surfaces.filter((item) => item !== surface)
      : [...current.surfaces, surface]
    update({ surfaces })
  }

  return (
    <div className="dental-chart">
      <div className="dental-heading">
        <h5>Tooth chart</h5>
        <Field label="Dentition">
          {(id) => (
            <select id={id} value={dentition} onChange={(event) => setDentition(event.target.value === "primary" ? "primary" : "permanent")}>
              <option value="permanent">Permanent</option>
              <option value="primary">Primary</option>
            </select>
          )}
        </Field>
      </div>
      <div className="tooth-scroll">
        <div className="tooth-orientation"><span>Patient’s right</span><span>Patient’s left</span></div>
        {toothArches[dentition].map((arch, index) => (
          <div className="tooth-arch" role="group" aria-label={index === 0 ? "Upper arch" : "Lower arch"} key={index}>
            {arch.map((tooth) => {
              const recorded = findings.some((entry) => entry.tooth === tooth)
              return <button key={tooth} type="button" className={recorded ? "tooth-recorded" : undefined}
                aria-label={`Tooth ${tooth}${recorded ? ", in findings" : ""}`}
                aria-pressed={current?.tooth === tooth} disabled={!recorded && findings.length >= 32}
                onClick={() => select(tooth)}>{tooth}</button>
            })}
          </div>
        ))}
      </div>
      <div className="row-actions">
        {findings.map((finding, index) => (
          <Button key={index} size="sm" aria-pressed={selected === index} onClick={() => setSelected(index)}>{dentalLocation(finding) || "Unnamed oral site"}</Button>
        ))}
        <Button size="sm" disabled={findings.length >= 32} onClick={() => select(null)}>Add oral site</Button>
      </div>
      {current && (
        <div className="dental-finding">
          {current.tooth ? (
            <>
              <h5>Tooth {current.tooth}</h5>
              <fieldset className="radios">
                <legend>Surfaces</legend>
                {dentalSurfaces.map((surface) => (
                  <label key={surface} className="check check-inline">
                    <input type="checkbox" checked={current.surfaces.includes(surface)} onChange={() => toggle(surface)} />
                    {surface}
                  </label>
                ))}
              </fieldset>
            </>
          ) : (
            <Field label="Oral site">{(id) => <input id={id} maxLength={150} value={current.site} onChange={(event) => update({ site: event.target.value })} />}</Field>
          )}
          <Field label="Finding">{(id) => <textarea id={id} rows={2} maxLength={1000} value={current.finding} onChange={(event) => update({ finding: event.target.value })} />}</Field>
          <Button size="sm" variant="quiet" onClick={() => {
            onChange(findings.filter((_, index) => index !== selected))
            setSelected(null)
          }}>Remove finding</Button>
        </div>
      )}
    </div>
  )
}

export function PriorConsultation({ value }: { value: Consultation }) {
  return (
    <div className="prior-consultation">
      {value.reason && <p><strong>{value.reason}</strong></p>}
      {value.plan && <p>{value.plan}</p>}
      {value.followUp && <p>{value.followUp}</p>}
      {value.reviewBy && <p className="small"><strong>Review by {formatCivilDate(value.reviewBy)}</strong></p>}
    </div>
  )
}
