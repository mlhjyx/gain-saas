/**
 * GainOS 经营复盘（/analytics）中文文案字典（仅 Admin）。
 *
 * 与 analytics-en.ts 保持 100% 键路径与占位符对齐。
 */
export const analyticsZh = {
  analytics: {
    pageTitle: '经营复盘',
    pageSubtitle: '聚合外联成本效益、寻源转化趋势、渠道产出率、合规健康区间与发送台账日对账。',
    adminOnlyBadge: '管理员专属',
    definitionVersion: '口径版本：{version}',

    // ── 非管理员只读兜底守卫 ──
    guard: {
      title: '经营复盘仅面向企业管理员开放',
      description: '为保障财务成本、合规健康统计与发送台账对账数据安全，当前账号无权查看本页。系统未发起任何受保护数据请求。',
      backToToday: '返回今日工作台',
    },

    // ── 顶栏筛选与操作 ──
    controls: {
      windowLabel: '统计窗口',
      window28: '近 28 天',
      window30: '近 30 天',
      granularityLabel: '趋势粒度',
      granularityDaily: '按日',
      granularityWeekly: '按周',
      dateFromLabel: '开始日期',
      dateToLabel: '结束日期',
      clearDates: '恢复默认窗口',
      refreshAll: '刷新全部',
      refreshing: '刷新中…',
      freezeSnapshot: '冻结指标快照',
      exportBattleCsv: '导出多通道作战 CSV',
      activeRangeTag: '已筛选区间：{from} 至 {to}',
      defaultRangeTag: '默认滑动窗口：近 {days} 天',
    },

    // ── 冻结指标快照弹窗 ──
    snapshot: {
      dialogTitle: '冻结当前窗口指标快照',
      dialogDesc: '将基于近 {days} 天统计窗口即时固化一组只读外联指标快照并写入审计台账，便于周报归档与跨周期复盘对比。',
      windowSummaryLabel: '固化统计窗口',
      windowSummaryValue: '近 {days} 天（邮件主通道）',
      versionLabel: '当前统计口径',
      note: '快照生成后仅作只读留档，不影响实时发信、合规校验或后续数据累计。',
      cancelBtn: '取消',
      confirmBtn: '确认冻结快照',
      submitting: '正在冻结…',
      successToast: '已冻结 {count} 项经营指标快照并写入台账',
      failedToast: '指标快照冻结失败：{message}',
    },

    // ── 通用状态与桶级降级 ──
    common: {
      dash: '—',
      loading: '正在加载数据…',
      retry: '重试加载',
      bucketFailedTitle: '该模块数据暂时不可用',
      bucketFailedDesc: '单模块异常已隔离，不影响页面其余经营指标展示。',
      refreshedToast: '已刷新全部经营复盘数据',
    },

    // ── 第一层：暖杏经营态势托盘 ──
    overview: {
      sectionTitle: '核心经营态势',
      sectionHint: '各指标桶独立容错加载，缺侧值严格保留「—」，绝不补零伪造。',

      deliveryTitle: '外联触达与互动',
      deliveryEligible: '合格发送',
      deliverySentRaw: '原始发送 {count}',
      deliveryReplies: '原始回复事件 {count}',
      deliveryMeetings: '已预约会面 {count}',

      costTitle: '单位触达成本',
      costPerMeetingLabel: '单次会面成本',
      costPerSentLabel: '单封合格成本',
      costTotalLabel: '窗口总摊销 {amount}',
      costNoMeetingHint: '暂无会面样本，成本按口径留空',

      usageTitle: '空间实体与配额水位',
      usageSentWindow: '窗口发信量',
      usageMembers: '活跃成员 {count}',
      usageCampaigns: '活动 {count}',
      usageDocs: '企业画册文档 {used} / {max}',
      usageDocsNoLimit: '企业画册文档 {used}',
      alertOk: '水位正常',
      alertWarning: '接近配额上限',
      alertCritical: '配额告急',

      judgmentTitle: 'AI 判定复核质量',
      judgmentAccuracyLabel: '判定通过 / 准确率',
      judgmentAccepted: '已采纳 {count}',
      judgmentRejected: '已驳回 {count}',
      judgmentPending: '待复核 {count}',
      judgmentTotal: '累计判定 {count} 条',

      weeklyMiniTitle: '周报转化概览',
      weeklyMiniDiscovered: '发现线索',
      weeklyMiniQualified: '合格线索',
      weeklyMiniWon: '赢单成交',
    },

    // ── 第二层：惰性 ECharts 6 双图表区 ──
    charts: {
      vricTitle: 'VRIC 寻源与转化趋势',
      vricSubtitle: '追踪发现、核验、可触达、询盘与转化阶段走势；缺测分桶严格断线保留。',
      vricNullGapNotice: '当前区间存在未观测分桶，折线已在缺失处自动断开（不作补零处理）。',
      vricEmptyTitle: '当前区间暂无 VRIC 趋势样本',
      vricEmptyDesc: '所选时间范围或粒度下尚未产生有效观测值，可切换统计粒度、放宽日期范围，或待寻源任务完成同步后查看。',
      vricAllNullTitle: '当前区间观测值均未就绪',
      vricAllNullDesc: '系统已返回分桶框架，但各阶段指标均为缺测状态；为避免误导决策，图表未进行补零绘制。',
      vricSeries: {
        discovered: '发现线索',
        verified: '核验通过',
        reachable: '可触达',
        inquired: '产生询盘',
        converted: '转化成交',
      },
      vricBucketsCount: '共 {count} 个观测分桶',

      sourceYieldTitle: '寻源渠道产出对比',
      sourceYieldSubtitle: '横向对比各寻源渠道发现量与合格线索数，悬停查看渠道产出率。',
      sourceYieldEmptyTitle: '暂无渠道产出对比数据',
      sourceYieldEmptyDesc: '当前筛选条件下尚无已归因的寻源渠道样本，完成一轮买家寻源后将在此呈现各渠道产出对比。',
      channel: '渠道',
      sourceYieldSeries: {
        discovered: '发现线索数',
        qualified: '合格线索数',
        yieldRate: '合格产出率',
      },
      sourceYieldCount: '共 {count} 个渠道',
      sourceUnknownLabel: '未命名渠道',

      loadingEngine: '正在按需载入图表引擎…',
      engineErrorTitle: '图表引擎加载受阻',
      engineErrorDesc: '请点击重试重新初始化可视化组件。',
    },

    // ── 第三层：外联合规健康率（Wilson 95% 置信区间） ──
    compliance: {
      sectionTitle: '外联合规健康率（Wilson 95% 置信区间）',
      sectionSubtitle: '小样本与低发生率场景采用 Wilson 95% 区间精准表达不确定性；口径不完整时绝不伪造 0%。',
      measuredBadge: '已实测',
      unavailableBadge: '口径未就绪',
      wilsonRange: 'Wilson 95%：[{low} – {high}]',
      sampleRatio: '样本：{numerator} / {denominator}',
      primaryRatesTitle: '核心合规与互动健康指标',
      extendedRatesTitle: '分层回复口径监测（RR1 / RR3）',
      rates: {
        hardBounceRate: {
          label: '硬退信率',
          desc: '同窗合格发送中发生硬拒或已归因硬退信的比例（建议严控在 2% 以内）。',
        },
        complaintRate: {
          label: '垃圾投诉率',
          desc: '已交接且无硬退信发送中的收件方投诉占比（建议严控在 0.1% 以内）。',
        },
        replyRate: {
          label: '去重有效回复率',
          desc: '排除自动回复与退信后的真实买方人工回复占比。',
        },
        optOutRate: {
          label: '退订 / 拒联率',
          desc: '同窗合格发送触发一键退订或明确退订回复的比例。',
        },
        rr1: {
          label: '首轮有效回复率（RR1）',
          desc: '首封触达后的去重人工有效回复率，需具备分层投递与回复归因证据。',
        },
        rr3: {
          label: '三轮累计有效回复率（RR3）',
          desc: '三轮触达序列内的累计去重人工回复率，需完整归因链支持。',
        },
      },
      reasons: {
        MISSING_SEND_EVIDENCE: '窗口内存在交接未确认的发送记录，暂无法确认准确分母。',
        MISSING_EVENT_ATTRIBUTION: '部分退信、投诉或退订事件尚未归因至对应发送批次，为防失真暂不出率。',
        NO_ELIGIBLE_SENDS: '当前统计窗口内尚无合格的正式发送样本（已排除测试与沙箱流量）。',
        INVALID_COUNTS: '分子与分母计数校验未通过，系统已按审慎原则隐藏比率。',
        MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE: '当前原始回复事件尚未完成去重人工归因与分层投递校验，暂不披露该比率。',
        UNKNOWN: '当前统计证据尚不完整，系统已按真值原则暂缓计算该比率。',
      },
      limitationsTitle: '统计口径与局限说明（{count}）',
      limitationsToggleShow: '展开口径披露',
      limitationsToggleHide: '收起口径披露',
    },

    // ── 第四层：周报摘要 + 每日发信对账 + 指标目录 ──
    weekly: {
      sectionTitle: '获客与转化周报摘要',
      sectionSubtitle: '涵盖寻源、联系人核验、外联触达至商机赢单的全链路漏斗汇总。',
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
      sectionTitle: '每日发送台账对账',
      sectionSubtitle: '核验外联发送流水与草稿状态、授权消耗及消息标识的勾稽一致性。',
      dateLabel: '对账日期',
      queryBtn: '核对账目',
      statusMatched: '账目勾稽一致',
      statusMismatch: '发现 {count} 项对账缺口',
      sendsCountLabel: '当日发送流水',
      draftsCountLabel: '范围内草稿数',
      diffCountLabel: '差异异常条数',
      emptyMatchedTitle: '{day} 台账核对完全一致',
      emptyMatchedDesc: '当日发送流水、草稿状态、外发授权消耗与消息编号均已勾稽闭环，未发现异常缺口。',
      colCode: '异常类型',
      colBatch: '批次编号',
      colDraft: '草稿编号',
      colSend: '发送 / 消息编号',
      limitationsTitle: '对账边界说明',
      codes: {
        HANDOFF_UNCONFIRMED: '交接状态未确认：发送记录尚未收到明确受理回执。',
        SENT_WITHOUT_MESSAGE_ID: '已发送缺少消息号：流水标记已发但未记录邮件消息标识。',
        SEND_WITHOUT_AUTHORIZATION_USE: '发送缺少授权消耗记录：流水未关联外发授权凭据。',
        DRAFT_MISSING: '关联草稿缺失：发送流水指向的草稿记录不存在。',
        LEDGER_SENT_DRAFT_NOT_SENT: '流水与草稿状态不一致：台账已发送但草稿未同步为已发。',
        DRAFT_SENT_WITHOUT_LEDGER: '草稿已发缺少流水：草稿标记已发但台账无对应发送记录。',
        DUPLICATE_SENT_ATTEMPTS: '重复发送尝试：同一草稿存在多条已发送流水。',
        SKIPPED_WITHOUT_REASON: '无原因跳过：发送任务被跳过但未留存跳过说明。',
        UNKNOWN: '检测到台账勾稽异常，请结合批次与草稿编号进一步核查。',
      },
    },

    catalog: {
      sectionTitle: '指标目录与统计口径字典',
      sectionSubtitle: '按需查阅系统已注册的度量编码、层级、单位与统计定义说明。',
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
      emptyDesc: '完成引擎指标字典同步后，各层级统计口径将自动呈现于此。',
      emptyFilteredTitle: '未找到匹配的指标定义',
      emptyFilteredDesc: '请调整关键词或清空筛选条件后重试。',
    },
  },
} as const;
