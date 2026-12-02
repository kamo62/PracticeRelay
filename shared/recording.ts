export const recordingDisclosure = "The patient agreed to audio recording of this consultation for documentation in PracticeRelay."
export const recordingDisclosureVersion = "local-audio-v1"
export const recordingMimeTypes = ["audio/webm", "audio/mp4", "audio/ogg"] as const
export const recordingMaxBytes = 10 * 1024 * 1024

export type RecordingStatus = {
  consent: { id: string; status: "granted" | "declined" | "withdrawn"; at: string; disclosureVersion: string } | null
  savedAt: string | null
  cleanupPending: boolean
}
