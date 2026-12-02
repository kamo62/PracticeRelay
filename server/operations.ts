import { checkIn, createAppointment, startOrEndConsultation, updateAppointment } from "./operations/appointments"
import { approveCharge, closeAppointment, downloadHandover, getCharge, getCheckout, recordHandover } from "./operations/billing"
import { createPatient, getClinicians, getDay, getPatients, putAvailability } from "./operations/diary"
import { uuid } from "./operations/input"
import type { Context } from "./platform"

export async function handleOperations(request: Request, context: Context): Promise<Response | undefined> {
  const { pathname, searchParams } = new URL(request.url)
  switch (`${request.method} ${pathname}`) {
    case "GET /api/day": return getDay(request, context, searchParams.get("date"))
    case "PUT /api/day/availability": return Response.json(await putAvailability(request, context))
    case "GET /api/patients": return Response.json(await getPatients(context, searchParams.get("query")))
    case "GET /api/clinicians": return Response.json(await getClinicians(context))
    case "POST /api/patients": return Response.json(await createPatient(request, context))
    case "POST /api/appointments": return Response.json(await createAppointment(request, context))
    case "POST /api/appointments/walk-in": return Response.json(await createAppointment(request, context, true))
    case "GET /api/checkout": return Response.json(await getCheckout(context))
  }

  const appointment = /^\/api\/appointments\/([^/]+)(?:\/(check-in|start|end|close))?$/.exec(pathname)
  if (appointment) {
    const [, rawId, action] = appointment
    if (request.method === "PATCH" && !action) {
      return Response.json(await updateAppointment(request, context, uuid(rawId, "appointment ID")))
    }
    if (request.method === "POST" && action) {
      const id = uuid(rawId, "appointment ID")
      if (action === "check-in") return Response.json(await checkIn(request, context, id))
      if (action === "start" || action === "end") {
        return Response.json(await startOrEndConsultation(request, context, id, action))
      }
      if (action === "close") return Response.json(await closeAppointment(request, context, id))
    }
  }

  const encounter = /^\/api\/encounters\/([^/]+)\/(charge|handover|handover\/file)$/.exec(pathname)
  if (encounter) {
    const [, rawId, action] = encounter
    switch (`${request.method} ${action}`) {
      case "GET charge": return Response.json(await getCharge(context, uuid(rawId, "encounter ID")))
      case "PUT charge": return Response.json(await approveCharge(request, context, uuid(rawId, "encounter ID")))
      case "POST handover": return Response.json(await recordHandover(request, context, uuid(rawId, "encounter ID")))
      case "GET handover/file": return downloadHandover(context, uuid(rawId, "encounter ID"))
    }
  }
}
