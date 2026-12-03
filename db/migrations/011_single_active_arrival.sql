CREATE UNIQUE INDEX appointment_one_active_arrival
  ON appointment (practice_id, patient_id)
  WHERE status IN ('arrived', 'in_consultation', 'ready_for_checkout');
