import { consultationFields, dentalSurfaces, observationLabels, toothArches, type Consultation, type DentalFinding, type DentalSurface, type Observation } from "../../shared/consultation"
import { HttpError } from "../platform"
import { parseCivilDate, parseNonEmptyString, parseOptionalString, sha256Hex } from "./common"

const toothNumbers = new Set<string>([...toothArches.permanent.flat(), ...toothArches.primary.flat()])
const observations = Object.keys(observationLabels) as Observation[]

function record(value: unknown, field: string, keys: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new HttpError(400, "invalid_input", `Check the fields in ${field}.`)
  }
  return value as Record<string, unknown>
}

function dentalFinding(input: unknown): DentalFinding {
  const row = record(input, "a dental finding", ["tooth", "site", "surfaces", "finding"])
  const tooth = parseOptionalString(row.tooth, "tooth", 2)
  const site = parseOptionalString(row.site, "oral site", 150) ?? ""
  if (tooth ? !toothNumbers.has(tooth) || Boolean(site) : !site) {
    throw new HttpError(422, "invalid_tooth", "Select a tooth from the chart or enter an oral site.")
  }
  if (!Array.isArray(row.surfaces) || row.surfaces.some((surface) => !dentalSurfaces.includes(surface)) ||
    new Set(row.surfaces).size !== row.surfaces.length || (!tooth && row.surfaces.length)) {
    throw new HttpError(422, "invalid_surface", "Choose valid surfaces for the selected tooth.")
  }
  return { tooth, site, surfaces: row.surfaces as DentalSurface[], finding: parseNonEmptyString(row.finding, "finding", 1000) }
}

export function parseConsultation(input: unknown): Consultation {
  const draft = record(input, "the consultation", ["kind", ...consultationFields, "observations", "dentalFindings", "reviewBy"])
  const kind = draft.kind
  if (kind !== "medical" && kind !== "dental") {
    throw new HttpError(422, "invalid_input", "Choose a medical or dental consultation.")
  }
  const fields = Object.fromEntries(consultationFields.map((field) =>
    [field, parseOptionalString(draft[field], field, 8_000) ?? ""])) as Pick<Consultation, typeof consultationFields[number]>
  const observationInput = draft.observations === undefined ? {} : record(draft.observations, "observations", observations)
  const measures: Consultation["observations"] = {}
  for (const observation of observations) {
    const text = parseOptionalString(observationInput[observation], observationLabels[observation], 12)
    if (!text) continue
    const pattern = observation === "bloodPressure" ? /^\d{1,3}\s*\/\s*\d{1,3}$/ : /^\d{1,4}(?:[.,]\d{1,2})?$/
    if (!pattern.test(text) || (observation === "oxygenSaturation" && Number(text.replace(",", ".")) > 100)) {
      throw new HttpError(422, "invalid_observation", `Check the value entered for ${observationLabels[observation]}.`)
    }
    measures[observation] = text.replace(/\s/g, "").replace(",", ".")
  }
  const findings = draft.dentalFindings ?? []
  if (!Array.isArray(findings) || findings.length > 32 || (kind === "medical" && findings.length)) {
    throw new HttpError(422, "invalid_input", "A dental consultation can include up to 32 findings.")
  }
  const reviewDate = parseOptionalString(draft.reviewBy, "review date", 10)
  const reviewBy = reviewDate ? parseCivilDate(reviewDate, "review date") : ""
  if (reviewBy && !fields.followUp) {
    throw new HttpError(422, "invalid_input", "Enter the follow-up instructions for the review date.")
  }
  return { kind, ...fields, observations: measures, dentalFindings: findings.map(dentalFinding), reviewBy }
}

// Include the structured fields in the signed digest as well as their readable projection.
// PostgreSQL JSONB can reorder keys. Use ordered keys for a portable digest.
export function noteContentHash(text: string, consultation?: Consultation | null) {
  if (!consultation) return sha256Hex(text)
  const canonical = JSON.stringify({ text, consultation }, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)
  return sha256Hex(canonical)
}
