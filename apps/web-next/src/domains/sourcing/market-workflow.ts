import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { z } from 'zod';
import { ApiError } from '@/api/http';
import { marketCandidatesApi as api, type Feedback, type Generation, type Preview, type Revision, type Summary } from '@/api/domains/market-candidates';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';

// Same tab and scope as the previous workspace. Never persist model input, feedback or the intent digest.
const storageKey = 'gainos-market-candidate-pending-v1';
const reference = z.object({
  context: z.string().max(1024), intentId: z.uuid(), generationId: z.uuid().optional(),
  attempted: z.boolean(), rejectedBeforeDispatch: z.literal(true).optional(),
});
type Reference = z.infer<typeof reference>;
type FeedbackRequest = { setId: string; candidateId: string; key: string; body: Feedback };
type Operation = 'latest' | 'history' | 'version' | 'current' | 'prepare' | 'query' | 'execute' | 'recover' | 'preview' | 'feedback';

function references() {
  const raw = sessionStorage.getItem(storageKey) ?? '[]';
  if (raw.length > 16000) throw new Error('Unexpected reference size');
  return z.array(reference).parse(JSON.parse(raw));
}

export function useMarketWorkflow(company: string) {
  const session = useSessionStore();
  const epoch = session.sessionGeneration;
  const context = JSON.stringify([JSON.stringify([session.workspaceId, session.snapshot?.userId]), company]);
  const { t } = useI18n();
  const controller = new AbortController();
  const { signal } = controller;
  onBeforeUnmount(() => controller.abort());
  const active = () => !signal.aborted && epoch === session.sessionGeneration && company === session.companyId;
  const memory = session.sessionResource('markets:' + context, () => ({
    pending: shallowRef<Reference>(), volatile: ref(false), retry: shallowRef<FeedbackRequest>(), previewUnknown: ref(false),
  }));
  const { pending, volatile, retry, previewUnknown } = memory;
  const busy = ref<Operation>();
  const error = ref('');
  const readDenied = ref(false);
  const writeDenied = ref(false);
  const reviewDenied = ref(false);
  const selected = shallowRef<Revision | null>();
  const preview = shallowRef<Preview>();
  const generation = shallowRef<Generation>();
  const saved = shallowRef<Awaited<ReturnType<typeof api.feedback>>>();
  const showCatalog = ref(false);
  const stalePreparation = ref(false);
  const history = shallowRef<Summary[]>([]);
  const cursor = ref<string | null>(null);
  const historical = ref(false);
  const prepared = computed(() => generation.value?.phase === 'PREPARED' && !pending.value?.attempted && !stalePreparation.value);
  const finished = computed(() => !!generation.value && (['FAILED', 'PERSISTED', 'NOT_APPLIED'].includes(generation.value.phase)
    || (stalePreparation.value && generation.value.phase === 'PREPARED' && !pending.value?.attempted)));
  const canWrite = computed(() => !busy.value && !readDenied.value && !writeDenied.value && !retry.value);
  const canReview = computed(() => !busy.value && !readDenied.value && !reviewDenied.value && !historical.value
    && !!selected.value && !selected.value.historical && !retry.value);

  function remember(value: Reference | undefined) {
    pending.value = value;
    try {
      const others = references().filter(r => r.context !== context);
      if (value) others.push(value);
      sessionStorage.setItem(storageKey, JSON.stringify(others.slice(-8)));
      volatile.value = false;
    } catch { volatile.value = true; }
  }

  function clearDocument() {
    selected.value = undefined;
    history.value = [];
    cursor.value = null;
    historical.value = false;
  }

  async function run(operation: Operation, work: () => Promise<void>) {
    if (!active() || busy.value || (readDenied.value && operation !== 'latest')) return;
    busy.value = operation;
    error.value = '';
    try {
      await work();
    } catch (err) {
      if (!active()) return;
      const failure = err instanceof ApiError ? err : undefined;
      const code = failure?.engineCode ?? failure?.code;
      const denied = failure?.status === 401 || failure?.status === 403;
      if (denied) {
        if (failure.status === 403 && code === 'SCOPE_REQUIRED' && operation === 'feedback') reviewDenied.value = true;
        else if (failure.status === 403 && code === 'SCOPE_REQUIRED'
          && ['preview', 'execute', 'prepare', 'recover'].includes(operation)) writeDenied.value = true;
        else {
          readDenied.value = true;
          clearDocument();
          preview.value = generation.value = undefined;
          saved.value = undefined;
        }
      }
      if (operation === 'prepare' && ['VALIDATION_ERROR', 'NO_APPROVED_CLAIMS'].includes(code ?? '')) showCatalog.value = true;
      const key = denied ? 'denied'
        : code === 'NO_APPROVED_CLAIMS' ? 'approval'
        : code === 'VERSION_CONFLICT' ? 'conflict'
        : code === 'IDEMPOTENCY_CONFLICT' ? 'duplicate'
        : code === 'VALIDATION_ERROR' && operation === 'prepare' ? 'materials'
        : code === 'MARKET_GENERATION_EXECUTION_UNAVAILABLE' ? 'unavailable'
        : undefined;
      error.value = key ? t('markets.' + key)
        : [failure?.userCopy?.title, failure?.userCopy?.why, failure?.userCopy?.next].filter(Boolean).join(' ') || t('markets.failed');
    } finally { busy.value = undefined; }
  }

  async function latest() {
    clearDocument();
    const result = await api.latest(company, signal);
    if (!active()) return;
    selected.value = result;
    readDenied.value = false;
  }
  function refresh() { return run('latest', latest); }

  async function accept(result: Generation) {
    if (!active()) return;
    const prior = pending.value;
    if (!prior || result.companyId !== company || result.intentId !== prior.intentId
      || (prior.generationId && prior.generationId !== result.generationId)
      || (generation.value && generation.value.intentDigest !== result.intentDigest)) throw new Error('Generation mismatch');
    remember({ context, intentId: prior.intentId, generationId: result.generationId,
      attempted: result.phase !== 'PREPARED' || (prior.attempted && !prior.rejectedBeforeDispatch) });
    if (result.set) {
      await api.revision(company, result.set.setId, result.set, signal);
      if (!active()) return;
      await latest();
    }
    if (active()) generation.value = result;
  }
  function lookup(recover = false) {
    const id = pending.value?.generationId;
    if (!id || (recover && (!canWrite.value || finished.value))) return;
    return run(recover ? 'recover' : 'query', async () => {
      const result = await (recover ? api.recover(id, signal) : api.generation(id, signal));
      await accept(result);
    });
  }
  onMounted(async () => {
    if (!pending.value) {
      try { pending.value = references().find(r => r.context === context); }
      catch { volatile.value = true; }
    }
    await refresh();
    if (active() && !error.value && pending.value?.generationId) await lookup();
  });

  function prepare() {
    if (!canWrite.value || (pending.value?.generationId && !finished.value)) return;
    return run('prepare', async () => {
      const intentId = pending.value && !pending.value.generationId ? pending.value.intentId : createUuidV4();
      generation.value = undefined;
      stalePreparation.value = showCatalog.value = false;
      remember({ context, intentId, attempted: false });
      await accept(await api.prepare(company, intentId, signal));
    });
  }
  function execute() {
    const g = generation.value;
    const prior = pending.value;
    if (!canWrite.value || !prepared.value || !g || prior?.generationId !== g.generationId) return;
    return run('execute', async () => {
      remember({ ...prior, attempted: true });
      let result: Generation;
      try {
        result = await api.execute(g, signal);
      } catch (err) {
        // A version conflict alone is not proof of non-dispatch. Read the same intent before allowing replacement.
        if (active() && err instanceof ApiError && err.status === 409 && (err.engineCode ?? err.code) === 'VERSION_CONFLICT') {
          const checked = await api.generation(g.generationId, signal);
          await accept(checked);
          if (active() && checked.phase === 'PREPARED') {
            stalePreparation.value = true;
            remember({ ...prior, attempted: false });
          }
        }
        throw err;
      }
      await accept(result);
    });
  }
  function runPreview() {
    if (!canWrite.value) return;
    return run('preview', async () => {
      preview.value = undefined;
      previewUnknown.value = true;
      try {
        const result = await api.preview(company, signal);
        if (active()) { preview.value = result; previewUnknown.value = false; }
      } catch (err) {
        if (active() && !isUnknownOutcomeError(err)) previewUnknown.value = false;
        throw err;
      }
    });
  }
  function loadHistory(more = false) {
    const setId = selected.value?.document.setId;
    if (!setId || (more && !cursor.value)) return;
    return run('history', async () => {
      const page = await api.revisions(setId, more ? cursor.value : null, signal);
      history.value = more ? [...history.value, ...page.revisions] : page.revisions;
      cursor.value = page.nextCursor;
    });
  }
  function inspect(row: Summary) {
    const setId = selected.value?.document.setId;
    if (!setId) return;
    return run('version', async () => {
      selected.value = await api.revision(company, setId, row, signal);
      historical.value = true;
    });
  }
  function current() {
    const setId = retry.value?.setId ?? generation.value?.set?.setId;
    if (!setId) return;
    return run('current', async () => {
      const result = await api.current(setId, signal);
      if (result.document.companyId !== company || result.document.setId !== setId) throw new Error('Set mismatch');
      clearDocument();
      selected.value = result;
      historical.value = true;
    });
  }
  function feedback(candidateId?: string, body?: Feedback) {
    if (reviewDenied.value || (candidateId && !canReview.value)) return;
    return run('feedback', async () => {
      const doc = selected.value?.document;
      if (body && candidateId && doc && doc.revision === body.expectedRevision
        && doc.candidates.some(c => c.candidateId === candidateId)) {
        retry.value = { setId: doc.setId, candidateId, body: structuredClone(body), key: createUuidV4() };
      }
      const request = retry.value;
      if (!request) return;
      saved.value = undefined;
      try {
        const result = await api.feedback(request.setId, request.candidateId, request.body, request.key, signal);
        if (!active()) return;
        saved.value = result;
        retry.value = undefined;
      } catch (err) {
        if (active() && !isUnknownOutcomeError(err)) {
          retry.value = undefined;
          if (err instanceof ApiError && err.status === 409) historical.value = true;
        }
        throw err;
      }
      await latest();
    });
  }
  return { busy, error, showCatalog, readDenied, writeDenied, reviewDenied, volatile, selected, preview, generation,
    pending, prepared, finished, canWrite, canReview, saved, retry, previewUnknown, history, cursor, historical,
    prepare, execute, lookup, runPreview, refresh, loadHistory, inspect, current, feedback };
}
