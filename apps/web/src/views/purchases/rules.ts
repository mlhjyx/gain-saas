import type { Project, PurchaseData } from '#/api/purchases';

export function canEdit(data: PurchaseData, project: Project) {
  return (
    data.mode === 'active' &&
    !project.needsHandover &&
    !!project.ownerMembershipId &&
    (data.canManage || project.ownerMembershipId === data.membershipId)
  );
}

export function canReport(project: Project) {
  return !!project.buyerId && (project.state === 'accepted' || project.state === 'quoted');
}

export function splitList(text: string) {
  return [
    ...new Set(
      text
        .split(/[,，\n]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export function sourceRef(value: string) {
  return value.startsWith('delivery:') ? { deliveryId: value.slice(9) } : { sourceId: value.slice(7) };
}

// One attempt per dialog. A failed write can be replayed verbatim with the same id.
export function commandAttempt(newId: () => string) {
  let last = '';
  let commandId = '';
  return <T extends { kind: string }>(body: T) => {
    const key = JSON.stringify(body);
    if (last !== key) {
      commandId = newId();
      last = key;
    }
    return { ...body, commandId };
  };
}

// Business timestamps can be backdated. Only project versions define the order
// of acceptance, buyer revocation and removal of a previously linked source.
export function purchaseHistory(project: Project) {
  const events = [...project.events].sort((a, b) => a.version - b.version);
  const eligible = new Set<string>();
  let accepted: Project['events'][number] | undefined;
  let revokedAt = -1;
  for (const event of events) {
    if (event.kind === 'revoke') {
      revokedAt = event.version;
      accepted = undefined;
      eligible.clear();
    } else if (event.kind === 'accepted') {
      eligible.clear();
      const { buyerId, inquiryIds, sourceIds } = event.detail;
      const ids = Array.isArray(inquiryIds) ? inquiryIds : sourceIds;
      accepted = project.buyerId && (!buyerId || buyerId === project.buyerId) ? event : undefined;
      if (accepted && Array.isArray(ids)) {
        for (const id of ids) if (typeof id === 'string') eligible.add(id);
      }
    } else if (event.kind === 'unlink') {
      eligible.delete(String(event.detail.sourceId));
    }
  }
  // The server also retires handoffs after removing decisive inquiry evidence.
  if (project.state === 'review' || project.state === 'pending') {
    accepted = undefined;
    eligible.clear();
  }
  const currentVersion = accepted?.version;
  const outcome =
    currentVersion === undefined
      ? undefined
      : events.find((event) => event.id === project.currentOutcomeId && event.version > currentVersion);
  return { events, accepted, eligible, revokedAt, outcome };
}

export function nextStep(project: Project) {
  const lastRevoke = project.events?.reduce((v, e) => (e.kind === 'revoke' ? Math.max(v, e.version) : v), -1) ?? -1;
  if (
    lastRevoke >= 0 &&
    !project.events.some((e) => e.version > lastRevoke && (e.kind === 'edit' || e.kind === 'accepted'))
  )
    return '';
  return project.nextStep;
}
