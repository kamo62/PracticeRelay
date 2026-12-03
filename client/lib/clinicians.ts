import { api } from "./api"
import { useLoad } from "./hooks"

export function useClinicians() {
  return useLoad(async () => (await api.clinicians()).clinicians, [])
}
