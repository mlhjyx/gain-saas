-- Include unnumbered pauses in the history. Only non-NULL ordinals are unique.
CREATE UNIQUE INDEX CONCURRENTLY employee_operation_pause_lookup
  ON public.employee_operation(workspace_id, membership_id, pause_ordinal)
  WHERE action = 'pause';
