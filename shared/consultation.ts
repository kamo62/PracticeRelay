export const consultationFields = [
  "reason", "history", "examination", "assessment", "treatment", "plan", "followUp",
] as const

export const observationLabels = {
  bloodPressure: "Blood pressure (mmHg)",
  pulse: "Pulse (bpm)",
  temperature: "Temperature (°C)",
  respiratoryRate: "Respiratory rate (breaths/min)",
  oxygenSaturation: "Oxygen saturation (%)",
  weight: "Weight (kg)",
} as const

export type Observation = keyof typeof observationLabels

export const dentalSurfaces = ["Mesial", "Distal", "Buccal", "Labial", "Lingual", "Palatal", "Occlusal", "Incisal"] as const
export type DentalSurface = typeof dentalSurfaces[number]

export type DentalFinding = {
  tooth: string | null
  site: string
  surfaces: DentalSurface[]
  finding: string
}

export type Consultation = Record<typeof consultationFields[number], string> & {
  kind: "medical" | "dental"
  observations: Partial<Record<Observation, string>>
  dentalFindings: DentalFinding[]
  reviewBy: string
}

export function consultationLabels(kind: Consultation["kind"]): Record<typeof consultationFields[number], string> {
  const dental = kind === "dental"
  return {
    reason: "Reason for visit",
    history: dental ? "Dental and relevant medical history" : "Symptoms and history",
    examination: dental ? "Oral examination" : "Examination",
    assessment: "Assessment",
    treatment: dental ? "Treatment performed and consent documented" : "Care provided",
    plan: dental ? "Treatment plan" : "Care plan",
    followUp: "Follow-up instructions",
  }
}

export function dentalLocation(finding: DentalFinding) {
  return finding.tooth ? `Tooth ${finding.tooth}` : finding.site
}

export function consultationText(consultation: Consultation) {
  const labels = consultationLabels(consultation.kind)
  const lines = (fields: typeof consultationFields[number][]) =>
    fields.filter((field) => consultation[field].trim()).map((field) => `${labels[field]}\n${consultation[field].trim()}`)
  const measured = (Object.keys(observationLabels) as Observation[]).flatMap((key) =>
    consultation.observations[key]?.trim() ? [`${observationLabels[key]}: ${consultation.observations[key]}`] : [])
  const teeth = consultation.dentalFindings.map((row) =>
    `${dentalLocation(row)}${row.surfaces.length ? ` (${row.surfaces.join(", ")})` : ""}: ${row.finding}`)
  const sections = [
    ...lines(["reason", "history", "examination"]),
    ...(measured.length ? [`Observations\n${measured.join("\n")}`] : []),
    ...(teeth.length ? [`Dental findings\n${teeth.join("\n")}`] : []),
    ...lines(["assessment", "treatment", "plan", "followUp"]),
    ...(consultation.reviewBy ? [`Review by ${consultation.reviewBy}`] : []),
  ]
  return sections.join("\n\n")
}

// ISO 3950 tooth numbers. Each arch is displayed from the patient's right to left.
export const toothArches = {
  permanent: [
    ["18", "17", "16", "15", "14", "13", "12", "11", "21", "22", "23", "24", "25", "26", "27", "28"],
    ["48", "47", "46", "45", "44", "43", "42", "41", "31", "32", "33", "34", "35", "36", "37", "38"],
  ],
  primary: [
    ["55", "54", "53", "52", "51", "61", "62", "63", "64", "65"],
    ["85", "84", "83", "82", "81", "71", "72", "73", "74", "75"],
  ],
} as const
