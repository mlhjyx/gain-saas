-- Optional second gate. Apply only after review grants and trusted service clearance are ready.
BEGIN;
GRANT EXECUTE ON FUNCTION public.admin_execution_candidate(uuid,text,text),
  public.admin_execution_state(uuid),public.admin_execute_enterprise(uuid,integer,text,text,text,text,text,text[],boolean)
  TO gain_saas_admin;
COMMIT;
