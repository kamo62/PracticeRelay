import type { Clinician } from "../../shared/api"
import { api } from "./api"
import { useLoad } from "./hooks"
import { practiceToday } from "./time"

/**
 * Clinicians for assignment pickers. The contract has no clinician directory, so this reads today's diary
 * (any role that can see the day) and falls back to the team list for managers. Roles that can do neither get
 * an empty list and the picker says so.
 */
export function useClinicians() {
  return useLoad<Clinician[]>(async () => {
    try {
      const day = await fetch(`/api/day?date=${practiceToday()}`, { credentials: "same-origin", cache: "no-store" })
      if (day.ok) return ((await day.json()) as { clinicians: Clinician[] }).clinicians
    } catch {
      /* fall through */
    }
    try {
      const { members } = await api.members()
      return members.filter((m) => m.roles.includes("clinician") && !m.revoked).map((m) => ({ id: m.userId, name: m.name }))
    } catch {
      return []
    }
  }, [])
}
