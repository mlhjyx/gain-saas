/**
 * GainOS Executive Analytics (/analytics) English dictionary (Admin-only).
 *
 * Strictly aligned 100% in key paths and placeholders with analytics-zh.ts.
 */
export const analyticsEn = {
  analytics: {
    pageTitle: 'Executive Analytics',
    pageSubtitle: 'Review outreach unit economics, sourcing conversion trends, channel yield, compliance health intervals, and daily ledger reconciliation.',
    adminOnlyBadge: 'Admin Only',
    definitionVersion: 'Definition: {version}',

    // ── Non-Admin read-only defense guard ──
    guard: {
      title: 'Executive Analytics is restricted to Workspace Admins',
      description: 'To protect cost economics, compliance telemetry, and outreach reconciliation ledgers, your current role does not have access to this page. Zero protected API requests were issued.',
      backToToday: 'Return to Today',
    },

    // ── Top header filters & actions ──
    controls: {
      windowLabel: 'Window',
      window28: 'Last 28d',
      window30: 'Last 30d',
      granularityLabel: 'Granularity',
      granularityDaily: 'Daily',
      granularityWeekly: 'Weekly',
      dateFromLabel: 'From',
      dateToLabel: 'To',
      clearDates: 'Reset Window',
      refreshAll: 'Refresh All',
      refreshing: 'Refreshing…',
      freezeSnapshot: 'Freeze Metric Snapshot',
      exportBattleCsv: 'Export Battle CSV',
      activeRangeTag: 'Filtered range: {from} to {to}',
      defaultRangeTag: 'Rolling window: last {days} days',
    },

    // ── Freeze metric snapshot dialog ──
    snapshot: {
      dialogTitle: 'Freeze Window Metric Snapshot',
      dialogDesc: 'Persist a read-only set of outreach metric snapshots for the last {days} days into the audit ledger for weekly archiving and period-over-period comparisons.',
      windowSummaryLabel: 'Snapshot Window',
      windowSummaryValue: 'Last {days} days (Primary Email Channel)',
      versionLabel: 'Definition Version',
      note: 'Snapshots are read-only audit records and do not affect live outreach, compliance gates, or ongoing telemetry.',
      cancelBtn: 'Cancel',
      confirmBtn: 'Confirm Snapshot',
      submitting: 'Freezing…',
      successToast: 'Frozen {count} metric snapshot rows into the audit ledger',
      failedToast: 'Failed to freeze metric snapshot: {message}',
    },

    // ── Common states & per-bucket degradation ──
    common: {
      dash: '—',
      loading: 'Loading analytics…',
      retry: 'Retry',
      bucketFailedTitle: 'This data bucket is temporarily unavailable',
      bucketFailedDesc: 'Failure is isolated to this card and does not affect the rest of the page.',
      refreshedToast: 'Refreshed all analytics panels',
    },

    // ── Layer 1: Warm apricot executive KPI tray ──
    overview: {
      sectionTitle: 'Executive Pulse',
      sectionHint: 'Each telemetry bucket degrades independently; unobserved values remain "—" and are never zero-filled.',

      deliveryTitle: 'Outreach Delivery & Engagement',
      deliveryEligible: 'Eligible Sent',
      deliverySentRaw: 'Raw sent {count}',
      deliveryReplies: 'Raw reply events {count}',
      deliveryMeetings: 'Meetings booked {count}',

      costTitle: 'Unit Cost Economics',
      costPerMeetingLabel: 'Cost / Meeting',
      costPerSentLabel: 'Cost / Eligible Send',
      costTotalLabel: 'Window total {amount}',
      costNoMeetingHint: 'No booked meetings yet; unit cost withheld',

      usageTitle: 'Workspace Scale & Quota',
      usageSentWindow: 'Window Sends',
      usageMembers: 'Active members {count}',
      usageCampaigns: 'Campaigns {count}',
      usageDocs: 'Catalog docs {used} / {max}',
      usageDocsNoLimit: 'Catalog docs {used}',
      alertOk: 'Healthy',
      alertWarning: 'Near Limit',
      alertCritical: 'Quota Critical',

      judgmentTitle: 'AI Judgment Quality',
      judgmentAccuracyLabel: 'Acceptance / Accuracy',
      judgmentAccepted: 'Accepted {count}',
      judgmentRejected: 'Rejected {count}',
      judgmentPending: 'Pending {count}',
      judgmentTotal: '{count} judgments evaluated',

      weeklyMiniTitle: 'Weekly Funnel Snapshot',
      weeklyMiniDiscovered: 'Discovered',
      weeklyMiniQualified: 'Qualified',
      weeklyMiniWon: 'Won Deals',
    },

    // ── Layer 2: Lazy ECharts 6 dual charts ──
    charts: {
      vricTitle: 'VRIC Sourcing & Conversion Trend',
      vricSubtitle: 'Tracks discovery, verification, reachability, inquiries, and conversions with strict null-gap breaks.',
      vricNullGapNotice: 'Some buckets contain missing observations; line paths intentionally break on null gaps instead of zero-filling.',
      vricEmptyTitle: 'No VRIC trend samples in this range',
      vricEmptyDesc: 'No valid observations exist for the selected period or granularity. Try switching granularity, widening dates, or check back after sourcing runs sync.',
      vricAllNullTitle: 'All observations in this window are currently unmeasured',
      vricAllNullDesc: 'Time buckets were returned without numeric values. To avoid misleading curves, no synthetic zeros are plotted.',
      vricSeries: {
        discovered: 'Discovered',
        verified: 'Verified',
        reachable: 'Reachable',
        inquired: 'Inquired',
        converted: 'Converted',
      },
      vricBucketsCount: '{count} buckets',

      sourceYieldTitle: 'Sourcing Channel Yield Comparison',
      sourceYieldSubtitle: 'Compares discovered leads vs qualified leads by channel; hover for qualification yield rate.',
      sourceYieldEmptyTitle: 'No channel yield data yet',
      sourceYieldEmptyDesc: 'No attributed sourcing channel samples were found for the current filter. Complete a buyer sourcing run to compare yields here.',
      channel: 'Channel',
      sourceYieldSeries: {
        discovered: 'Discovered Leads',
        qualified: 'Qualified Leads',
        yieldRate: 'Yield Rate',
      },
      sourceYieldCount: '{count} channels',
      sourceUnknownLabel: 'Unnamed Channel',

      loadingEngine: 'Loading chart engine on demand…',
      engineErrorTitle: 'Chart engine failed to initialize',
      engineErrorDesc: 'Click retry to reload the visualization module.',
    },

    // ── Layer 3: Outreach compliance health rates (Wilson 95% CI) ──
    compliance: {
      sectionTitle: 'Outreach Compliance Health (Wilson 95% CI)',
      sectionSubtitle: 'Wilson 95% intervals quantify small-sample uncertainty; unavailable cohorts never default to 0%.',
      measuredBadge: 'Measured',
      unavailableBadge: 'Metric Unavailable',
      wilsonRange: 'Wilson 95%: [{low} – {high}]',
      sampleRatio: 'Sample: {numerator} / {denominator}',
      primaryRatesTitle: 'Core Compliance & Engagement Rates',
      extendedRatesTitle: 'Stratified Reply Telemetry (RR1 / RR3)',
      rates: {
        hardBounceRate: {
          label: 'Hard Bounce Rate',
          desc: 'Share of eligible sends resulting in SMTP hard rejects or attributed hard bounces (target < 2%).',
        },
        complaintRate: {
          label: 'Spam Complaint Rate',
          desc: 'Share of observed delivered sends receiving recipient complaints (target < 0.1%).',
        },
        replyRate: {
          label: 'Verified Human Reply Rate',
          desc: 'Deduplicated human buyer replies excluding auto-responders and bounce notices.',
        },
        optOutRate: {
          label: 'Opt-Out / Unsubscribe Rate',
          desc: 'Share of eligible sends triggering one-click unsubscribes or explicit opt-out replies.',
        },
        rr1: {
          label: 'First-Touch Reply Rate (RR1)',
          desc: 'Deduplicated human reply rate after the initial touch; requires stratified delivery and attribution evidence.',
        },
        rr3: {
          label: '3-Touch Cumulative Reply Rate (RR3)',
          desc: 'Cumulative deduplicated human reply rate across 3 touches; requires full attribution linkage.',
        },
      },
      reasons: {
        MISSING_SEND_EVIDENCE: 'Unconfirmed handoff sends exist in this window, so the exact denominator cannot be certified.',
        MISSING_EVENT_ATTRIBUTION: 'Some bounce, complaint, or opt-out events lack attribution to a window send; rate withheld to prevent distortion.',
        NO_ELIGIBLE_SENDS: 'No eligible production sends recorded in this window (sandbox, test, and manual-reply batches excluded).',
        INVALID_COUNTS: 'Numerator/denominator consistency checks failed; rate withheld under conservative reporting.',
        MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE: 'Raw reply events lack deduplicated human attribution and stratified delivery evidence; rate intentionally withheld.',
        UNKNOWN: 'Statistical evidence is incomplete for this cohort; rate is conservatively withheld.',
      },
      limitationsTitle: 'Methodology & Limitations ({count})',
      limitationsToggleShow: 'Show Disclosures',
      limitationsToggleHide: 'Hide Disclosures',
    },

    // ── Layer 4: Weekly summary + Daily reconciliation + Metrics catalog ──
    weekly: {
      sectionTitle: 'Weekly Acquisition & Conversion Summary',
      sectionSubtitle: 'End-to-end funnel overview from buyer discovery and verified contacts to won deals.',
      periodLabel: 'Period: {start} to {end}',
      stageLabels: {
        discovered: 'Discovered Leads',
        qualified: 'Qualified Buyers',
        verifiedContacts: 'Verified Contacts',
        outreachSent: 'Outreach Sent',
        replied: 'Buyer Replies',
        opportunities: 'Opportunities',
        won: 'Won Deals',
      },
      highlightsTitle: 'Period Highlights',
      highlightsEmpty: 'No narrative highlights were generated for this period; funnel counts remain displayed above.',
      emptyTitle: 'No weekly summary available',
      emptyDesc: 'No weekly rollup was found for the selected filter. Reset the date filter to view the default period.',
    },

    reconciliation: {
      sectionTitle: 'Daily Outreach Ledger Reconciliation',
      sectionSubtitle: 'Audits consistency across send ledgers, draft states, authorization usage, and message IDs.',
      dateLabel: 'Reconciliation Date',
      queryBtn: 'Reconcile',
      statusMatched: 'Ledger Matched',
      statusMismatch: '{count} Discrepancies Found',
      sendsCountLabel: 'Daily Sends',
      draftsCountLabel: 'Drafts in Scope',
      diffCountLabel: 'Discrepancies',
      emptyMatchedTitle: 'Ledger fully reconciled for {day}',
      emptyMatchedDesc: 'All send records, draft statuses, authorization consumption, and message identifiers align with zero gaps.',
      colCode: 'Discrepancy Type',
      colBatch: 'Batch ID',
      colDraft: 'Draft ID',
      colSend: 'Send / Message ID',
      limitationsTitle: 'Reconciliation Scope Notes',
      codes: {
        HANDOFF_UNCONFIRMED: 'Handoff unconfirmed: send attempt has no confirmed delivery receipt.',
        SENT_WITHOUT_MESSAGE_ID: 'Sent without message ID: ledger marked sent but lacks a provider message identifier.',
        SEND_WITHOUT_AUTHORIZATION_USE: 'Missing authorization use: send row is not linked to a consumed dispatch authorization.',
        DRAFT_MISSING: 'Draft missing: send ledger references a draft record that no longer exists.',
        LEDGER_SENT_DRAFT_NOT_SENT: 'Ledger/draft mismatch: ledger shows sent while the draft status is not marked sent.',
        DRAFT_SENT_WITHOUT_LEDGER: 'Draft sent without ledger: draft is marked sent with no matching send row.',
        DUPLICATE_SENT_ATTEMPTS: 'Duplicate sent attempts: multiple sent ledger rows exist for the same draft.',
        SKIPPED_WITHOUT_REASON: 'Skipped without reason: send row was skipped without a recorded explanation.',
        UNKNOWN: 'Ledger consistency gap detected; inspect the referenced batch and draft identifiers.',
      },
    },

    catalog: {
      sectionTitle: 'Metrics Catalog & Statistical Definitions',
      sectionSubtitle: 'Inspect registered metric codes, tiers, units, and canonical calculation definitions on demand.',
      expandBtn: 'Inspect Metrics Catalog',
      collapseBtn: 'Collapse Catalog',
      searchPlaceholder: 'Filter by metric code, name, or tier…',
      countBadge: '{count} metrics',
      colCode: 'Metric Code',
      colName: 'Name & Definition',
      colTier: 'Tier',
      colUnit: 'Unit',
      colStatus: 'Status',
      emptyTitle: 'Metrics catalog is not synced yet',
      emptyDesc: 'Registered metric definitions will appear here by tier once the engine dictionary sync completes.',
      emptyFilteredTitle: 'No matching metric definitions',
      emptyFilteredDesc: 'Adjust your search keyword or clear the filter to view all registered metrics.',
    },
  },
} as const;
