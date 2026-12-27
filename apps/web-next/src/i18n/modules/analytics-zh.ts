/**
 * GainOS 经营复盘（/analytics）中文文案字典（仅 Admin）。
 *
 * 与 analytics-en.ts 保持 100% 键路径与占位符对齐。
 */
export const analyticsZh = {
  analytics: {
    pageTitle: '经营复盘',
    pageSubtitle: '一览获客成本、找客转化、各渠道产出与每日发信明细',
    adminOnlyBadge: '管理员专属',
    definitionVersion: '报表版本：{version}',

    // ── 非管理员只读兜底守卫 ──
    guard: {
      title: '经营复盘仅面向企业管理员开放',
      description: '仅企业管理员可查看成本、发信和回复数据。',
      backToToday: '返回今日工作台',
    },

    // ── 顶栏筛选与操作 ──
    controls: {
      windowLabel: '统计周期',
      window28: '近 28 天',
      window30: '近 30 天',
      granularityLabel: '趋势显示',
      granularityDaily: '按日',
      granularityWeekly: '按周',
      dateFromLabel: '开始日期',
      dateToLabel: '结束日期',
      clearDates: '恢复默认周期',
      refreshAll: '刷新全部',
      refreshing: '刷新中…',
      freezeSnapshot: '保存当前数据归档',
      exportBattleCsv: '导出经营报表',
      activeRangeTag: '已筛选区间：{from} 至 {to}',
      defaultRangeTag: '近 {days} 天',
    },

    // ── 经营数据归档 ──
    snapshot: {
      dialogTitle: '归档当前周期经营数据',
      dialogDesc: '保存近 {days} 天的邮件数据，方便日后对比。',
      windowSummaryLabel: '归档周期',
      windowSummaryValue: '近 {days} 天（邮件）',
      versionLabel: '报表版本',
      note: '归档后将作为历史对比记录保存，不影响日常发信与统计',
      cancelBtn: '取消',
      confirmBtn: '确认归档',
      submitting: '正在归档…',
      successToast: '已归档 {count} 项经营指标',
      failedToast: '归档失败：{message}',
    },

    // ── 通用状态与桶级降级 ──
    common: {
      dash: '—',
      loading: '正在加载数据…',
      retry: '重试加载',
      bucketFailedTitle: '这部分数据暂时无法查看',
      bucketFailedDesc: '其他数据仍可查看，请稍后重试。',
      refreshedToast: '已刷新全部经营复盘数据',
    },

    // ── 第一层：暖杏经营态势托盘 ──
    overview: {
      sectionTitle: '经营概览',
      sectionHint: '暂无统计的指标显示「—」',

      deliveryTitle: '有效发信与回复',
      deliveryEligible: '有效发出',
      deliverySentRaw: '总发出 {count}',
      deliveryReplies: '收到回复 {count}',
      deliveryMeetings: '已预约会面 {count}',

      costTitle: '获客与发信成本',
      costPerMeetingLabel: '单次会面成本',
      costPerSentLabel: '单封成本',
      costTotalLabel: '本期分摊成本 {amount}',
      costNoMeetingHint: '暂无会面，无法计算单次成本',

      usageTitle: '团队使用概况',
      usageSentWindow: '本期发信',
      usageMembers: '活跃成员 {count}',
      usageCampaigns: '活动 {count}',
      usageDocs: '企业画册文档 {used} / {max}',
      usageDocsNoLimit: '企业画册文档 {used}',
      alertOk: '配额充足',
      alertWarning: '接近配额上限',
      alertCritical: '配额告急',

      judgmentTitle: '买家筛选质量',
      judgmentAccuracyLabel: '判定通过 / 准确率',
      judgmentAccepted: '已采纳 {count}',
      judgmentRejected: '已驳回 {count}',
      judgmentPending: '待复核 {count}',
      judgmentTotal: '累计判定 {count} 条',

      weeklyMiniTitle: '本周转化概览',
      weeklyMiniDiscovered: '发现线索',
      weeklyMiniQualified: '合格线索',
      weeklyMiniWon: '赢单成交',
    },

    // ── 第二层：惰性 ECharts 6 双图表区 ──
    charts: {
      vricTitle: '找客到成交转化趋势',
      vricSubtitle: '查看从发现线索到收到询盘和成交的变化',
      vricNullGapNotice: '暂无数据的日期自动留白',
      vricEmptyTitle: '本期暂无转化数据',
      vricEmptyDesc: '试试扩大日期范围，或在找客任务完成后再查看。',
      vricAllNullTitle: '本期暂无统计结果',
      vricAllNullDesc: '各阶段暂无数据，请稍后再查看。',
      vricSeries: {
        discovered: '发现线索',
        verified: '核验通过',
        reachable: '可触达',
        inquired: '产生询盘',
        converted: '转化成交',
      },
      vricBucketsCount: '共 {count} 个统计时段',

      sourceYieldTitle: '各渠道找客效果',
      sourceYieldSubtitle: '对比各渠道找到的线索数和合格线索数，悬停查看合格率。',
      sourceYieldEmptyTitle: '暂无渠道产出对比数据',
      sourceYieldEmptyDesc: '完成找客任务后，可在这里比较各渠道的效果。',
      channel: '渠道',
      sourceYieldSeries: {
        discovered: '发现线索数',
        qualified: '合格线索数',
        yieldRate: '合格产出率',
      },
      sourceYieldCount: '共 {count} 个渠道',
      sourceUnknownLabel: '未命名渠道',

      loadingEngine: '正在加载图表…',
      engineErrorTitle: '图表暂时无法显示',
      engineErrorDesc: '请稍后重试。',
    },

    // ── 第三层：发信健康与回复表现 ──
    compliance: {
      sectionTitle: '发信健康与回复表现',
      sectionSubtitle: '监控退信、投诉与回复质量，数据不足时显示「—」供客观判断',
      measuredBadge: '已实测',
      unavailableBadge: '暂无法计算',
      wilsonRange: '参考区间：{low} – {high}',
      sampleRatio: '样本：{numerator} / {denominator}',
      primaryRatesTitle: '发信与互动',
      extendedRatesTitle: '各轮发信回复情况',
      rates: {
        hardBounceRate: {
          label: '硬退信率',
          desc: '本期有效发信中被永久退回或拒收的比例，建议控制在 2% 以内。',
        },
        complaintRate: {
          label: '垃圾投诉率',
          desc: '已交给邮件平台且未被永久退回的邮件中，被投诉的比例，建议控制在 0.1% 以内。',
        },
        replyRate: {
          label: '去重有效回复率',
          desc: '排除自动回复与退信后的真实买方人工回复占比。',
        },
        optOutRate: {
          label: '退订 / 拒联率',
          desc: '本期有效发信中，收件人点击退订或回复要求退订的比例。',
        },
        rr1: {
          label: '首封有效回复率',
          desc: '首封邮件收到人工回复的比例，同一人只计一次。',
        },
        rr3: {
          label: '前三封累计有效回复率',
          desc: '前三封邮件内收到人工回复的比例，同一人只计一次。',
        },
      },
      reasons: {
        MISSING_SEND_EVIDENCE: '部分邮件尚未确认发出，暂不显示该比率。',
        MISSING_EVENT_ATTRIBUTION: '部分退信、投诉或退订还未匹配到对应邮件。',
        NO_ELIGIBLE_SENDS: '本期暂无有效发信，测试邮件不计入统计。',
        INVALID_COUNTS: '统计数量尚未核对一致，暂不显示该比率。',
        MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE: '回复数据仍在统计核对中，暂不显示该比率',
        UNKNOWN: '数据不足，暂不显示该比率。',
      },
      limitationsTitle: '统计说明（{count}）',
      limitationsToggleShow: '展开说明',
      limitationsToggleHide: '收起说明',
    },

    // ── 第四层：周报摘要 + 每日发信对账 + 指标目录 ──
    weekly: {
      sectionTitle: '获客与转化周报摘要',
      sectionSubtitle: '查看从找到买家到成交的每一步进展。',
      periodLabel: '周报周期：{start} 至 {end}',
      stageLabels: {
        discovered: '发现企业 / 线索',
        qualified: '合格买家线索',
        verifiedContacts: '核验有效联系人',
        outreachSent: '外联触达发送',
        replied: '买方互动回复',
        opportunities: '立项采购商机',
        won: '确认赢单成交',
      },
      highlightsTitle: '周期亮点与洞察',
      highlightsEmpty: '当前周报周期暂未生成文字亮点摘要，各项漏斗基数如上所示。',
      emptyTitle: '暂无周报摘要数据',
      emptyDesc: '当前筛选区间尚未汇总出周报记录，可清空日期筛选查看默认周期。',
    },

    reconciliation: {
      sectionTitle: '每日发信对账',
      sectionSubtitle: '按日核对发信量、草稿与发送明细',
      dateLabel: '对账日期',
      queryBtn: '核对记录',
      statusMatched: '核对一致',
      statusMismatch: '发现 {count} 项差异',
      sendsCountLabel: '当日发信记录',
      draftsCountLabel: '范围内草稿数',
      diffCountLabel: '差异条数',
      emptyMatchedTitle: '{day} 发信记录核对一致',
      emptyMatchedDesc: '发信记录、草稿状态、发送授权和邮件编号均核对一致。',
      colCode: '异常类型',
      colBatch: '批次编号',
      colDraft: '草稿编号',
      colSend: '发送 / 消息编号',
      limitationsTitle: '对账说明',
      codes: {
        HANDOFF_UNCONFIRMED: '邮件平台尚未确认收到这次发送请求。',
        SENT_WITHOUT_MESSAGE_ID: '邮件已标为发出，但缺少邮件编号。',
        SEND_WITHOUT_AUTHORIZATION_USE: '未找到这次发信对应的授权记录。',
        DRAFT_MISSING: '找不到这封邮件对应的草稿。',
        LEDGER_SENT_DRAFT_NOT_SENT: '邮件记录显示已发出，草稿仍未标为已发送。',
        DRAFT_SENT_WITHOUT_LEDGER: '草稿标为已发送，但找不到发信记录。',
        DUPLICATE_SENT_ATTEMPTS: '同一份草稿有多条发信记录，请核对是否重复发送。',
        SKIPPED_WITHOUT_REASON: '这次发信已跳过，但没有记录原因。',
        UNKNOWN: '发现差异，请按批次和草稿编号核对。',
      },
    },

    catalog: {
      sectionTitle: '指标说明',
      sectionSubtitle: '查看各项指标的含义和计算单位。',
      expandBtn: '展开查阅指标目录',
      collapseBtn: '收起指标目录',
      searchPlaceholder: '按指标编码、名称或层级筛选…',
      countBadge: '共 {count} 项指标',
      colCode: '指标编码',
      colName: '名称与说明',
      colTier: '层级',
      colUnit: '单位',
      colStatus: '状态',
      emptyTitle: '指标目录暂未同步',
      emptyDesc: '指标说明暂未更新，请稍后再查看。',
      emptyFilteredTitle: '未找到匹配的指标定义',
      emptyFilteredDesc: '请调整关键词或清空筛选条件后重试。',
    },
  },
} as const;
