CREATE UNIQUE INDEX appointment_one_current_consultation
  ON appointment (practice_id, clinician_id)
  WHERE status = 'in_consultation';
