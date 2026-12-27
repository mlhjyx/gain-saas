/**
 * GainOS Executive Analytics (/analytics) English dictionary (Admin-only).
 *
 * Strictly aligned 100% in key paths and placeholders with analytics-zh.ts.
 */
export const analyticsEn = {
  analytics: {
    pageTitle: 'Executive Analytics',
    pageSubtitle: 'Review acquisition costs, lead conversion, channel results and daily email activity.',
    adminOnlyBadge: 'Admin Only',
    definitionVersion: 'Report version: {version}',

    // ── Non-Admin read-only defense guard ──
    guard: {
      title: 'Executive Analytics is restricted to Workspace Admins',
      description: 'Only administrators can view costs, sends and replies.',
      backToToday: 'Return to Today',
    },

    // ── Top header filters & actions ──
    controls: {
      windowLabel: 'Reporting period',
      window28: 'Last 28d',
      window30: 'Last 30d',
      granularityLabel: 'Group by',
      granularityDaily: 'Daily',
      granularityWeekly: 'Weekly',
      dateFromLabel: 'From',
      dateToLabel: 'To',
      clearDates: 'Reset dates',
      refreshAll: 'Refresh All',
      refreshing: 'Refreshing…',
      freezeSnapshot: 'Archive current data',
      exportBattleCsv: 'Export business report',
      activeRangeTag: 'Filtered range: {from} to {to}',
      defaultRangeTag: 'Last {days} days',
    },

    // ── Freeze metric snapshot dialog ──
    snapshot: {
      dialogTitle: 'Archive this period’s results',
      dialogDesc: 'Save email results for the last {days} days.',
      windowSummaryLabel: 'Reporting period',
      windowSummaryValue: 'Last {days} days (email)',
      versionLabel: 'Report version',
      note: 'Keep a record for comparison without affecting email delivery or reporting.',
      cancelBtn: 'Cancel',
      confirmBtn: 'Archive',
      submitting: 'Archiving…',
      successToast: 'Archived {count} business metrics',
      failedToast: 'Could not archive data: {message}',
    },

    // ── Common states & per-bucket degradation ──
    common: {
      dash: '—',
      loading: 'Loading analytics…',
      retry: 'Retry',
      bucketFailedTitle: 'This section is temporarily unavailable',
      bucketFailedDesc: 'Other results are still available. Try again later.',
      refreshedToast: 'Refreshed all analytics panels',
    },

    // ── Layer 1: Warm apricot executive KPI tray ──
    overview: {
      sectionTitle: 'Business overview',
      sectionHint: 'A dash (—) means no data is available.',

      deliveryTitle: 'Email activity and replies',
      deliveryEligible: 'Eligible sends',
      deliverySentRaw: 'Total sent: {count}',
      deliveryReplies: 'Replies received: {count}',
      deliveryMeetings: 'Meetings booked {count}',

      costTitle: 'Acquisition and email costs',
      costPerMeetingLabel: 'Cost / Meeting',
      costPerSentLabel: 'Cost per eligible email',
      costTotalLabel: 'Allocated costs: {amount}',
      costNoMeetingHint: 'No meetings yet to calculate cost per meeting',

      usageTitle: 'Team usage',
      usageSentWindow: 'Emails sent this period',
      usageMembers: 'Active members {count}',
      usageCampaigns: 'Campaigns {count}',
      usageDocs: 'Catalog docs {used} / {max}',
      usageDocsNoLimit: 'Catalog docs {used}',
      alertOk: 'Quota available',
      alertWarning: 'Near Limit',
      alertCritical: 'Quota Critical',

      judgmentTitle: 'Buyer screening quality',
      judgmentAccuracyLabel: 'Acceptance / Accuracy',
      judgmentAccepted: 'Accepted {count}',
      judgmentRejected: 'Rejected {count}',
      judgmentPending: 'Pending {count}',
      judgmentTotal: '{count} judgments evaluated',

      weeklyMiniTitle: 'Weekly conversions',
      weeklyMiniDiscovered: 'Discovered',
      weeklyMiniQualified: 'Qualified',
      weeklyMiniWon: 'Won Deals',
    },

    // ── Layer 2: Lazy ECharts 6 dual charts ──
    charts: {
      vricTitle: 'From first lead to closed deal',
      vricSubtitle: 'Track leads, verification, reachability, inquiries and deals.',
      vricNullGapNotice: 'Dates without data are left blank.',
      vricEmptyTitle: 'No conversion data for this period',
      vricEmptyDesc: 'Try a wider date range or check again after your lead search.',
      vricAllNullTitle: 'No results yet',
      vricAllNullDesc: 'Check again later for results at each stage.',
      vricSeries: {
        discovered: 'Discovered',
        verified: 'Verified',
        reachable: 'Reachable',
        inquired: 'Inquired',
        converted: 'Converted',
      },
      vricBucketsCount: 'Reporting periods: {count}',

      sourceYieldTitle: 'Lead results by channel',
      sourceYieldSubtitle: 'Compare total and qualified leads. Hover to see the qualification rate.',
      sourceYieldEmptyTitle: 'No channel yield data yet',
      sourceYieldEmptyDesc: 'Compare channels here after your first lead search.',
      channel: 'Channel',
      sourceYieldSeries: {
        discovered: 'Discovered Leads',
        qualified: 'Qualified Leads',
        yieldRate: 'Yield Rate',
      },
      sourceYieldCount: '{count} channels',
      sourceUnknownLabel: 'Unnamed Channel',

      loadingEngine: 'Loading chart…',
      engineErrorTitle: 'Chart unavailable',
      engineErrorDesc: 'Please try again later.',
    },

    // ── Layer 3: Email health and replies ──
    compliance: {
      sectionTitle: 'Email health and replies',
      sectionSubtitle: 'Track bounces, complaints and replies. A dash (—) means there is too little data.',
      measuredBadge: 'Measured',
      unavailableBadge: 'Not measured',
      wilsonRange: 'Reference range: {low} – {high}',
      sampleRatio: 'Sample: {numerator} / {denominator}',
      primaryRatesTitle: 'Delivery and engagement',
      extendedRatesTitle: 'Replies by email round',
      rates: {
        hardBounceRate: {
          label: 'Hard Bounce Rate',
          desc: 'Share of eligible emails permanently rejected or returned. Aim for under 2%.',
        },
        complaintRate: {
          label: 'Spam Complaint Rate',
          desc: 'Complaint rate for emails handed off without a hard bounce. Aim for under 0.1%.',
        },
        replyRate: {
          label: 'Verified Human Reply Rate',
          desc: 'Deduplicated human buyer replies excluding auto-responders and bounce notices.',
        },
        optOutRate: {
          label: 'Opt-Out / Unsubscribe Rate',
          desc: 'Share of eligible emails that led to an unsubscribe click or request.',
        },
        rr1: {
          label: 'First email reply rate',
          desc: 'Personal replies after the first email, counting each person once.',
        },
        rr3: {
          label: 'Reply rate across the first three emails',
          desc: 'Personal replies within three emails, counting each person once.',
        },
      },
      reasons: {
        MISSING_SEND_EVIDENCE: 'Some sends are unconfirmed.',
        MISSING_EVENT_ATTRIBUTION: 'Some bounces, complaints or unsubscribes have yet to be matched to emails.',
        NO_ELIGIBLE_SENDS: 'No eligible emails this period. Test emails are excluded.',
        INVALID_COUNTS: 'The counts do not match yet.',
        MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE: 'Replies are still being checked. This rate is unavailable for now.',
        UNKNOWN: 'There is too little data to show this rate.',
      },
      limitationsTitle: 'Reporting notes ({count})',
      limitationsToggleShow: 'Show notes',
      limitationsToggleHide: 'Hide notes',
    },

    // ── Layer 4: Weekly summary + Daily reconciliation + Metrics catalog ──
    weekly: {
      sectionTitle: 'Weekly Acquisition & Conversion Summary',
      sectionSubtitle: 'Follow progress from finding buyers to closing deals.',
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
      sectionTitle: 'Daily email review',
      sectionSubtitle: 'Check daily email totals, drafts and sending details.',
      dateLabel: 'Review date',
      queryBtn: 'Check records',
      statusMatched: 'All records match',
      statusMismatch: 'Differences found: {count}',
      sendsCountLabel: 'Email records',
      draftsCountLabel: 'Drafts in Scope',
      diffCountLabel: 'Differences',
      emptyMatchedTitle: 'All email records match for {day}',
      emptyMatchedDesc: 'Send records, draft status, permissions and email IDs all match.',
      colCode: 'Discrepancy Type',
      colBatch: 'Batch ID',
      colDraft: 'Draft ID',
      colSend: 'Send / Message ID',
      limitationsTitle: 'Review notes',
      codes: {
        HANDOFF_UNCONFIRMED: 'The email service has not confirmed receipt of this send request.',
        SENT_WITHOUT_MESSAGE_ID: 'This email is marked sent but has no message ID.',
        SEND_WITHOUT_AUTHORIZATION_USE: 'No permission record was found for this email.',
        DRAFT_MISSING: 'The original draft for this email is missing.',
        LEDGER_SENT_DRAFT_NOT_SENT: 'The email is marked sent but the draft is not.',
        DRAFT_SENT_WITHOUT_LEDGER: 'The draft is marked sent but there is no matching email record.',
        DUPLICATE_SENT_ATTEMPTS: 'This draft has several send records. Check for duplicate emails.',
        SKIPPED_WITHOUT_REASON: 'This email was skipped without a recorded reason.',
        UNKNOWN: 'Check the batch and draft numbers for differences.',
      },
    },

    catalog: {
      sectionTitle: 'Metric guide',
      sectionSubtitle: 'Look up metric definitions and units.',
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
      emptyDesc: 'Check back later for metric definitions.',
      emptyFilteredTitle: 'No matching metric definitions',
      emptyFilteredDesc: 'Adjust your search keyword or clear the filter to view all registered metrics.',
    },
  },
} as const;
