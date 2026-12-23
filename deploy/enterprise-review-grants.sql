-- Apply separately by an authorized DBA only when enabling the review queue.
BEGIN;
GRANT EXECUTE ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
  public.admin_intake_target(uuid,text,text) TO gain_saas_admin;
GRANT SELECT, UPDATE (stage,kind,version,handler_id,handler_revision,evidence,reason,subject_key,target_workspace_id,target_revision,updated_at)
  ON public.admin_application_review TO gain_saas_admin;
GRANT SELECT, INSERT ON public.admin_application_audit TO gain_saas_admin;
COMMIT;
