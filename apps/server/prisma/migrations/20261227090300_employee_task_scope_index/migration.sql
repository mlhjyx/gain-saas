-- Standalone. Inspect any unfinished build before retrying, never skip it.
CREATE UNIQUE INDEX CONCURRENTLY acquisition_task_workspace_id_id_key
  ON public.acquisition_task(workspace_id,id);
