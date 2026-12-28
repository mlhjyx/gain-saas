import type { ErrorCopy } from './errors.js';

type CopyLines = readonly [title: string, why: string, next: string];

function bilingual([title, why, next]: CopyLines, [enTitle, enWhy, enNext]: CopyLines): ErrorCopy {
  return { title, why, next, en: { title: enTitle, why: enWhy, next: enNext } };
}

/** SaaS 租户端和运营台使用的业务错误文案。 */
export const SAAS_ERROR_COPY = {
  COOPERATION_INTENT_ERASED: bilingual(
    ['这条合作意向已擦除，无法更新', '这条意向的个人内容已经擦除。', '刷新列表查看最新状态。'],
    ['This inquiry was erased and cannot be updated', 'The personal details in this inquiry have already been erased.', 'Refresh the list to see its current status.'],
  ),
  COOPERATION_ERASE_INVALID_EMAIL: bilingual(
    ['请输入有效的联系人邮箱', '系统需要完整的邮箱地址才能查找匹配意向。', '核对邮箱地址后重新预览。'],
    ['Enter a valid contact email', 'A complete email address is required to find matching inquiries.', 'Check the address and preview again.'],
  ),
  COOPERATION_ERASE_PREVIEW_REQUIRED: bilingual(
    ['请重新预览合作意向', '确认凭据无效、已过期，或匹配记录已经变化。', '重新预览匹配结果，再确认擦除。'],
    ['Preview matching inquiries again', 'The confirmation is invalid or expired, or the matching records changed.', 'Preview the current matches before confirming the erasure.'],
  ),
  COOPERATION_ERASURE_UNAVAILABLE: bilingual(
    ['暂时无法处理合作意向擦除', '系统未能完成这次请求。', '请重试。问题持续时，联系平台运维。'],
    ['Inquiry erasure is temporarily unavailable', 'The system could not complete the request.', 'Try again. If the issue persists, contact platform support.'],
  ),
  AUTH_DISABLED: bilingual(
    ['账号已停用', '当前账号不能登录此工作空间。', '请联系工作空间管理员核对账号状态。'],
    ['Account disabled', 'This account cannot sign in to the workspace.', 'Ask your workspace admin to review the account status.'],
  ),
  ENTERPRISE_OWNER_PROTECTED: bilingual(
    ['请先完成企业管理权移交', '当前企业负责人不能直接降权、移除或退出。', '请联系平台核实管理权移交或恢复手续。'],
    ['Transfer company ownership first', 'The current owner cannot be demoted, removed or leave directly.', 'Contact support to verify the transfer or recovery of ownership.'],
  ),
  EMPLOYMENT_REVIEW_REQUIRED: bilingual(
    ['账号归属需要核实', '当前无法确定有效任职。', '请联系企业管理员核实账号归属。'],
    ['Account review needed', 'Your current employment could not be confirmed.', 'Ask your company administrator to review your account.'],
  ),
  EMPLOYMENT_CONFLICT: bilingual(
    ['无法建立任职', '账号状态需要核实。', '请联系企业管理员核实账号状态。'],
    ['Unable to add this employee', 'The account needs review.', 'Contact your company administrator.'],
  ),
  JOIN_REQUEST_PENDING: bilingual(
    ['加入申请等待企业管理员确认', '管理员正在审核你的加入申请。', '请稍后再登录查看。'],
    ['Your join request is awaiting administrator approval', 'A workspace administrator needs to review your request.', 'Sign in again later to check.'],
  ),
  JOIN_REQUEST_CLOSED: bilingual(
    ['加入申请已关闭', '这次申请已结束。', '如仍需加入，请联系企业管理员获取邀请。'],
    ['Your join request is closed', 'This request is no longer pending.', 'Contact a workspace administrator for an invitation if you still need access.'],
  ),
  JOIN_REQUEST_UNAVAILABLE: bilingual(
    ['没有可处理的加入申请', '该申请已关闭或不存在。', '刷新成员管理页查看待处理的申请。'],
    ['Join request unavailable', 'The request is closed or could not be found.', 'Refresh Members to see pending requests.'],
  ),
  INVITE_CODE_INVALID: bilingual(
    ['内测资格码无效', '当前注册需要有效的内测资格码。', '请核对资格码后重新提交。'],
    ['Invalid beta access code', 'Registration requires a valid beta access code.', 'Check the code and try again.'],
  ),
  SEATS_UNCONFIRMED: bilingual(
    ['席位上限待核实', '企业尚未确认员工席位。', '请联系平台核实服务合同。'],
    ['Seat allowance pending', 'Your company has no confirmed seat allowance.', 'Contact support to confirm the service agreement.'],
  ),
  SEAT_LIMIT_REACHED: bilingual(
    ['员工席位不足', '已用和预留席位已达到上限。', '请刷新列表，核对预留席位或联系平台增加席位。'],
    ['No seats available', 'Used and reserved seats have reached the allowance.', 'Review reserved seats or contact support.'],
  ),
  EMPLOYEE_RESOURCE_DENIED: bilingual(
    ['尚未获准访问这项资料', '当前操作需要单独的有效审批。', '请联系企业负责人核对具体项目、用途和审批时限。'],
    ['Resource access restricted', 'This action requires a separate, current approval.', 'Ask the company owner to check the project, purpose and expiry.'],
  ),
  RESOURCE_CHANGED: bilingual(
    ['资料或授权已变化', '本次读取未完成。', '请刷新授权列表，核对最新版本后重新打开。'],
    ['Resource or approval changed', 'The read could not be completed.', 'Refresh your approvals and open the current version.'],
  ),
  EMPLOYEE_RESOURCE_UNAVAILABLE: bilingual(
    ['暂时无法核对资料', '当前无法确认资料内容或审批状态。', '请稍后重试，若问题持续请联系企业负责人。'],
    ['Resource temporarily unavailable', 'The content or approval could not be verified.', 'Try again later or contact the company owner.'],
  ),
  EMPLOYEE_SHARING_DENIED: bilingual(
    ['业务授权范围受限', '当前没有这项业务操作的有效授权。', '请联系企业负责人核对具体对象和操作。'],
    ['Business access restricted', 'You do not have a current grant for this action.', 'Ask the company owner to check the resource and action.'],
  ),
  SHARING_CHANGED: bilingual(
    ['业务授权已变化', '授权依据、责任或可见范围已变化。', '请刷新列表，核对最新范围后再操作。'],
    ['Business access changed', 'The approval, assignment or visible scope has changed.', 'Refresh and check the current scope before continuing.'],
  ),
  EMPLOYEE_SHARING_UNAVAILABLE: bilingual(
    ['暂时无法核实业务授权', '当前无法确认这项业务授权。', '请稍后再试，若仍有问题请联系企业负责人。'],
    ['Business access unavailable', 'The current approval could not be verified.', 'Try again later or contact the company owner.'],
  ),
  EMPLOYEE_MANAGEMENT_DENIED: bilingual(
    ['员工管理范围受限', '这项操作超出你目前获准的管理范围。', '请联系企业负责人核对你的管理范围。'],
    ['Employee management restricted', 'This action is outside your current management scope.', 'Ask the company owner to review your access.'],
  ),
  DEPARTMENT_NOT_EMPTY: bilingual(
    ['部门还有员工', '仍有员工归属这个部门。', '请先将员工调离，再停用部门。'],
    ['Department still has employees', 'Employees are still assigned to this department.', 'Move them to another department before disabling it.'],
  ),
  DEPARTMENT_EXISTS: bilingual(
    ['部门名称已使用', '企业中已有同名部门。', '请核对部门列表或换一个名称。'],
    ['Department name in use', 'A department already has this name.', 'Check the department list or choose another name.'],
  ),
  ORGANIZATION_CHANGED: bilingual(
    ['组织信息已变化', '当前员工、部门或管理范围与提交时不一致。', '请刷新组织信息，核对后再操作。'],
    ['Organization details changed', 'The employee, department or management scope has changed.', 'Refresh and review the current details before continuing.'],
  ),
  EMPLOYEE_ORGANIZATION_UNAVAILABLE: bilingual(
    ['组织管理暂不可用', '当前无法核实员工和部门信息。', '请稍后重试，若仍有问题请联系企业负责人。'],
    ['Organization management unavailable', 'Employee and department details could not be verified.', 'Try again later or contact the company owner.'],
  ),
  EMPLOYEE_CHANGED: bilingual(
    ['无法处理该员工', '当前没有可操作的待激活记录。', '请刷新员工列表。'],
    ['Employee action unavailable', 'No eligible pending record is available.', 'Refresh the employee list.'],
  ),
  REQUEST_CONFLICT: bilingual(
    ['操作编号已使用', '本次操作与原记录不一致。', '请先刷新列表并核对原操作结果。'],
    ['Request ID already used', 'The request differs from the original operation.', 'Refresh the list and check the original result.'],
  ),
  COMPANY_ACCESS_PENDING: bilingual(
    ['企业业务尚未开通', '当前只能管理登录身份。', '请返回企业首页，联系平台核实开通进度。'],
    ['Company services are pending', 'Only account access is available.', 'Return to the company page and contact support for an update.'],
  ),
  TASK_ACTION_DENIED: bilingual(
    ['你没有查看这项内容的权限', '查看任务和查看运行记录需要分别授权。', '请联系企业负责人核实你需要的查看权限。'],
    ['You do not have access to this information', 'Viewing tasks and viewing run history require separate permissions.', 'Ask your company owner to check which viewing permissions you need.'],
  ),
  TASK_VIEW_CHANGED: bilingual(
    ['任务信息需要刷新', '可见内容已变化，或本次翻页已过期。', '请刷新当前内容。查看列表时，请从第一页重新查询。'],
    ['Task information needs a refresh', 'The information you can see has changed, or your page has expired.', 'Refresh the current view. For a list, start again from the first page.'],
  ),
  TASK_READ_UNAVAILABLE: bilingual(
    ['暂时无法查看任务或运行记录', '系统暂时无法核实你的权限或完成读取。', '请稍后重试。如果问题持续，请联系平台支持。'],
    ['Task or run information is temporarily unavailable', 'The service could not verify your access or finish loading the information.', 'Try again later. If the problem persists, contact support.'],
  ),
  EMPLOYEE_VERIFICATION_FAILED: bilingual(
    ['员工验证未通过', '工作邮箱或本次凭证未能通过验证。', '请核对工作邮箱，重新获取验证码。仍无法激活时请联系企业管理员。'],
    ['Employee verification failed', 'We could not verify your work email or activation details.', 'Check your email and request a new code. If necessary, contact your company administrator.'],
  ),
  EMPLOYEE_VERIFICATION_UNAVAILABLE: bilingual(
    ['员工验证暂不可用', '暂时无法完成员工账号激活。', '请稍后再试，或联系企业管理员。'],
    ['Employee verification unavailable', 'Employee activation is currently unavailable.', 'Try again later or contact your company administrator.'],
  ),
  OWNER_VERIFICATION_FAILED: bilingual(
    ['负责人验证未通过', '工作邮箱或本次激活凭证未能通过验证。', '请核对工作邮箱，重新获取激活验证码。'],
    ['Owner verification failed', 'The work email or activation details could not be verified.', 'Check your work email and request a new code.'],
  ),
  OWNER_VERIFICATION_UNAVAILABLE: bilingual(
    ['负责人验证暂不可用', '暂时无法完成首次激活。', '请稍后重试，或联系平台。'],
    ['Owner verification unavailable', 'First-time activation is currently unavailable.', 'Try again later or contact support.'],
  ),
  VERIFICATION_FAILED: bilingual(
    ['申请验证未通过', '申请信息或本次验证码未能通过验证。', '请核对受理编号和原申请邮箱，并为本次操作重新取码。'],
    ['Application verification failed', 'The details or code could not be verified.', 'Check the reference and original email address, then request a new code for this action.'],
  ),
  VERIFICATION_UNAVAILABLE: bilingual(
    ['申请验证暂不可用', '暂时无法验证身份以查询进度或补件。', '请保留受理编号，稍后重试。'],
    ['Application verification unavailable', 'We cannot verify your identity for status checks or updates right now.', 'Keep your application reference and try again later.'],
  ),
  APPLICATION_CLOSED: bilingual(
    ['申请已结束', '该申请已停止接收补充资料。', '如需了解进度，请用原申请邮箱重新验证并查询。'],
    ['Application closed', 'This application no longer accepts additional information.', 'Verify your original email address to check the status.'],
  ),
  ADMISSION_RETIRED: bilingual(
    ['邀请和加入申请已停用', '旧邀请链接和加入申请不再用于开通账号。', '请联系企业管理员。'],
    ['Invitations and join requests are no longer available', 'The previous process for joining a company has ended.', 'Contact your company administrator.'],
  ),
  WORKSPACE_NOT_FOUND: bilingual(
    ['工作空间不存在', '当前链接指向的空间不存在或不可访问。', '返回空间列表后重新选择。'],
    ['Workspace unavailable', 'The requested workspace cannot be found or accessed.', 'Return to the workspace list and select it again.'],
  ),
  WORKSPACE_CONTEXT_UNAVAILABLE: bilingual(
    ['暂时无法读取工作空间', '当前空间或用户信息不可用。', '刷新页面。若仍失败，请重新登录或联系管理员。'],
    ['Workspace information unavailable', 'The workspace or user information could not be retrieved.', 'Refresh the page. If it still fails, sign in again or contact your admin.'],
  ),
  WORKSPACE_CREATE_RETIRED: bilingual(
    ['此处已停止创建工作空间', '新企业空间随企业注册创建，同事通过邀请加入。', '前往企业注册，或请管理员发出邀请。'],
    ['Workspace creation has moved', 'New workspaces are created by company registration and colleagues join by invitation.', 'Register your company or ask an admin for an invitation.'],
  ),
  WORKSPACE_REQUIRED: bilingual(
    ['请先选择工作空间', '此查询需要指定工作空间以限制数据范围。', '从运营工作空间列表选中目标空间后再查询。'],
    ['Select a workspace', 'This query needs a workspace to scope the data.', 'Select the workspace in the operations console and run the query again.'],
  ),
  WORKSPACE_PURGE_ALREADY_STARTED: bilingual(
    ['清理已开始', '此空间已进入物理清理流程。', '查看清理回执。如须重试，请使用原幂等键。'],
    ['Purge already started', 'The workspace has already entered the purge process.', 'Check its purge receipt and use the original idempotency key if a retry is needed.'],
  ),
  WORKSPACE_PURGE_APPROVAL_INVALID: bilingual(
    ['提前清理批准不可用', '批准无效、已过期或已使用。', '检查已有清理回执，或重新申请有效批准。'],
    ['Early purge approval unavailable', 'The approval is invalid, expired, or used.', 'Check for a purge receipt or request a current approval.'],
  ),
  WORKSPACE_PURGE_APPROVAL_PENDING: bilingual(
    ['已有提前清理申请', '此空间已有一份有效的申请。', '查看现有申请并等待有权限的其他运营人员处理。'],
    ['An early purge request already exists', 'The workspace already has a current request.', 'Review that request and wait for another authorized operator to handle it.'],
  ),
  WORKSPACE_PURGE_APPROVER_REQUIRED: bilingual(
    ['需要提前清理审批权限', '当前运营账号不能批准提前清理。', '请由具备审批权限的负责人处理申请。'],
    ['Early purge approval permission required', 'This operator account cannot approve an early purge.', 'Ask an authorized approver to review the request.'],
  ),
  WORKSPACE_PURGE_COOLDOWN: bilingual(
    ['工作空间仍在清理冷却期', '连续停用时长尚未达到要求，或缺少可靠停用时间。', '等待冷却期结束，或申请提前清理并由其他有权限的运营人员批准。'],
    ['Workspace purge cooldown is active', 'The required continuous inactivity has not elapsed or could not be established.', 'Wait for the cooldown to end or request approval from another authorized operator.'],
  ),
  WORKSPACE_PURGE_EXCEPTION_UNAVAILABLE: bilingual(
    ['当前不能申请提前清理', '此空间当前状态不支持提前清理批准。', '刷新空间状态，查看可执行时间及已有清理回执。'],
    ['Early purge request unavailable', 'The current workspace state does not allow an early purge request.', 'Refresh the workspace and check its eligibility date and existing receipt.'],
  ),
  WORKSPACE_PURGE_FORBIDDEN: bilingual(
    ['需要整空间清理权限', '当前运营账号不能执行物理清理。', '请由具备清理执行权限的运营人员处理。'],
    ['Workspace purge permission required', 'This operator account cannot execute physical purges.', 'Ask an authorized operator to handle the purge.'],
  ),
  WORKSPACE_PURGE_IN_PROGRESS: bilingual(
    ['工作空间正在清理', '已有清理操作运行中。', '等待当前操作完成，再查看回执。'],
    ['Workspace purge in progress', 'A purge operation is already running.', 'Wait for it to finish and check the existing receipt.'],
  ),
  WORKSPACE_PURGE_REASON_PRIVATE: bilingual(
    ['请移除申请理由中的个人资料', '提前清理理由不能包含邮箱或控制字符。', '使用工单号或不含客户资料的简要说明。'],
    ['Remove personal data from the reason', 'An early purge reason cannot include email addresses or control characters.', 'Use a ticket reference or a short explanation without customer data.'],
  ),
  WORKSPACE_PURGE_REASON_REQUIRED: bilingual(
    ['请填写提前清理理由', '申请理由不能为空且最长 500 字。', '填写 1 至 500 字后重新提交。'],
    ['Enter an early purge reason', 'The request requires a reason of at most 500 characters.', 'Enter a reason between 1 and 500 characters and submit it again.'],
  ),
  WORKSPACE_PURGE_REQUIRES_INACTIVE: bilingual(
    ['请先停用或归档工作空间', '工作空间的当前状态不允许物理清理。', '核对空间状态及停用时间后再操作。'],
    ['Suspend or archive the workspace first', 'The current workspace state does not allow a physical purge.', 'Check the workspace state and inactivity date before continuing.'],
  ),
  WORKSPACE_PURGE_SELF_APPROVAL: bilingual(
    ['申请人不能自行批准清理', '提前清理需要另一位有权限的运营人员批准。', '请由其他有权限的负责人处理申请。'],
    ['You cannot approve your own purge request', 'An early purge requires approval from another authorized operator.', 'Ask another authorized approver to handle the request.'],
  ),
  WORKSPACE_PURGE_STATE_MISMATCH: bilingual(
    ['清理回执与空间状态不一致', '空间名称、停用状态或清理回执已变化。', '刷新工作空间并核对已有回执，确认状态后再操作。'],
    ['Workspace purge state changed', 'The workspace name, inactivity state, or purge receipt has changed.', 'Refresh the workspace and inspect the existing receipt before continuing.'],
  ),
  EXPORT_RATE_LIMITED: bilingual(
    ['暂时无法继续导出', '当前运营账号已达到本小时的导出上限。', '等待额度恢复，再导出所需的数据。'],
    ['Export limit reached', 'This operator account reached its hourly export limit.', 'Wait for the limit to reset before exporting again.'],
  ),
  IDEMPOTENCY_KEY_INVALID: bilingual(
    ['请求的幂等键格式无效', '幂等键需要 8 至 128 位字母、数字或 ._:- 字符。', '用符合格式的幂等键提交同一请求。'],
    ['Invalid idempotency key', 'The key must contain 8 to 128 letters, digits, or ._:- characters.', 'Submit the request with a key in the required format.'],
  ),
  IDEMPOTENCY_KEY_REUSED: bilingual(
    ['该幂等键已用于另一份请求', '已有操作使用同一个键提交了不同内容。', '先检查此前操作结果。提交不同内容时生成新键。'],
    ['Idempotency key already used', 'An operation with different content already used this key.', 'Check the earlier operation and use a new key for different content.'],
  ),
  IDEMPOTENCY_IN_PROGRESS: bilingual(
    ['该请求正在处理', '使用同一个幂等键提交的请求尚未完成。', '稍等片刻，再用同一个键和相同内容重试。'],
    ['This request is in progress', 'The request submitted with this idempotency key is still being processed.', 'Wait a moment, then retry with the same key and content.'],
  ),
  SSE_CONNECTION_LIMIT: bilingual(
    ['实时连接数已达上限', '当前工作空间或实时推送服务没有空余连接。', '关闭多余的 GainOS 标签页，稍后重试。'],
    ['Live connection limit reached', 'The workspace or live update service has no free connections.', 'Close extra GainOS tabs and try again.'],
  ),
  DISPATCH_ARCHIVE_BLOCKED: bilingual(
    ['任务仍有待核请求', '归档会中断原单的处置。', '请等核对或运营处置完成后再归档。'],
    ['This task has an unresolved request', 'Archiving would interrupt its review.', 'Archive the task after the request is resolved.'],
  ),
  DISCOVERY_DISPATCH_PENDING: bilingual(
    ['已有请求待确认', '平台正在核对这个方案的原请求。', '打开任务查看待核进度。'],
    ['A request is awaiting confirmation', 'The original request for this plan is being checked.', 'Open the task to view its status.'],
  ),
  DISPATCH_EXPLICIT_KEY_REQUIRED: bilingual(
    ['请明确是否重新寻源', '已有历史请求，平台无法确认这次是否为重传。', '查看历史后，使用新的操作编号明确发起新一轮。'],
    ['Confirm a new discovery run', 'An earlier request could be a retransmission.', 'Review the history and use a new attempt ID to start another run.'],
  ),
  DISPATCH_RESUME_DISABLED: bilingual(
    ['暂时不能恢复执行', '当前工作空间尚未启用执行核对。', '保留原任务，稍后查看进度。'],
    ['Resume is unavailable', 'Execution checks are unavailable in this workspace.', 'Keep the original task and check its status later.'],
  ),
  BINDING_CONFLICT: bilingual(
    ['执行结果需要核对', '回执与原任务的绑定信息不一致。', '请联系管理员核对，暂勿重复执行。'],
    ['Execution needs review', 'The receipt does not match the original task.', 'Ask an administrator to review it before retrying.'],
  ),
  SEND_LEASE_EXPIRED: bilingual(
    ['原请求等待人工核对', '发送期限已过，且尚无可用的受理回执。', '请等待运营确认原发送已停止后重新核对。'],
    ['The original request needs manual review', 'The send lease expired without a usable acceptance receipt.', 'Wait for an operator to confirm that the original sender has stopped and check the request again.'],
  ),
  DISPATCH_RESUME_UNAVAILABLE: bilingual(
    ['当前无法续发原请求', '原单状态、版本或运营核对条件已经变化。', '刷新原单的状态后查看可用操作。'],
    ['The original request cannot be resumed', 'Its status, version, or review conditions changed.', 'Refresh the original request to see available actions.'],
  ),
  TASK_ATTEMPT_REQUEST_CONFLICT: bilingual(
    ['本次执行已绑定其他搜索配置', '相同的操作编号不能用于不同搜索条件。', '刷新任务，检查已有结果后再发起新执行。'],
    ['Run already uses different search settings', 'The same run reference cannot be reused for different search criteria.', 'Refresh the task and check the original run before starting another one.'],
  ),
  ONBOARDING_ALREADY_COMPLETED: bilingual(
    ['企业建档引导已经完成', '此工作空间已提交过引导建档。', '打开企业档案查看或编辑已有档案。'],
    ['Company setup is complete', 'The workspace has already completed company setup.', 'Open Company Profile to review or edit the existing profile.'],
  ),
  ONBOARDING_ENGINE_RESPONSE_INVALID: bilingual(
    ['暂时无法确认企业档案', '引擎未返回可识别的档案编号。', '先检查企业档案是否已创建。持续失败时联系平台支持。'],
    ['Company profile could not be confirmed', 'The engine did not return a usable profile ID.', 'Check whether the profile exists and contact support if the problem persists.'],
  ),
  ONBOARDING_PREVIEW_INVALID: bilingual(
    ['企业理解预览不可用', '引擎未返回可用的预览。', '刷新预览并检查当前理解状态，持续失败时联系平台支持。'],
    ['Company preview unavailable', 'The engine did not return a usable preview.', 'Refresh the preview and check the analysis status. Contact support if it persists.'],
  ),
  CAMPAIGN_NOT_FOUND: bilingual(
    ['未找到 Campaign', '该 Campaign 已变更、删除或不属于当前工作空间。', '返回 Campaign 列表后重新选择。'],
    ['Campaign not found', 'The campaign has changed, been removed, or is outside this workspace.', 'Return to the campaign list and select it again.'],
  ),
  CAMPAIGN_APPROVAL_ALREADY_DECIDED: bilingual(
    ['这次审批已经处理', '当前审批已有最终决定。', '刷新 Campaign 查看审批结论。'],
    ['Approval already decided', 'This approval already has a final decision.', 'Refresh the campaign to see the approval outcome.'],
  ),
  CAMPAIGN_APPROVAL_EXPIRED: bilingual(
    ['Campaign 审批已过期', '在审批期限内未完成审批。', '核对计划内容后重新提交审批。'],
    ['Campaign approval expired', 'The approval was not completed before its deadline.', 'Review the plan and submit it for approval again.'],
  ),
  CAMPAIGN_REVISION_STATE_CONFLICT: bilingual(
    ['当前计划版本无法提交', '此计划版本的状态或审批进度已变化。', '刷新 Campaign，选择仍可编辑的计划后再提交。'],
    ['This plan revision cannot be submitted', 'The revision or its approval state has changed.', 'Refresh the campaign and submit an editable revision.'],
  ),
  CAMPAIGN_PLAN_ENGINE_CONFLICT: bilingual(
    ['现有规划与本次请求冲突', '引擎中的规划状态或参数与本次提交不一致。', '刷新 Campaign，先查看已有规划结果。'],
    ['Planning request conflicts with an existing run', 'The engine has a different planning state or parameters for the request.', 'Refresh the campaign and check the existing plan first.'],
  ),
  CAMPAIGN_PLAN_ENGINE_NOT_CONFIGURED: bilingual(
    ['Campaign 规划接入尚未配置', '平台未完成规划服务接入。', '请联系平台运营核对规划配置。'],
    ['Campaign planning is not configured', 'The platform has not configured the planning service.', 'Ask platform operations to check the planning configuration.'],
  ),
  CAMPAIGN_PLAN_ENGINE_UNAVAILABLE: bilingual(
    ['Campaign 规划服务暂不可用', '平台暂时无法从规划服务获得结果。', '先查看是否已有运行中的规划，再重试或联系平台运营。'],
    ['Campaign planning service unavailable', 'The platform could not get a result from the planning service.', 'Check for an existing run before retrying or contacting operations.'],
  ),
  CAMPAIGN_PLAN_JOB_ACTIVE: bilingual(
    ['已有规划正在运行', '同一个 Campaign 只能同时运行一项规划。', '等待此规划完成，再发起新的规划。'],
    ['A planning job is already running', 'The campaign can run only one planning job at a time.', 'Wait for the current job to finish before starting another.'],
  ),
  CAMPAIGN_PLAN_JOB_CONFLICT: bilingual(
    ['规划任务状态已变化', '任务可能已结束或被其他操作更新。', '刷新 Campaign 查看当前规划结果。'],
    ['Planning job state changed', 'The job may have finished or been updated elsewhere.', 'Refresh the campaign and check the current planning result.'],
  ),
  CAMPAIGN_PLAN_JOB_DISABLED: bilingual(
    ['Campaign 自动规划已停用', '当前平台配置未启用自动规划。', '查看已有计划，或联系运营确认启用安排。'],
    ['Automatic campaign planning is disabled', 'Automatic planning is disabled in the platform configuration.', 'Use an existing plan or ask operations about enabling planning.'],
  ),
  CAMPAIGN_PLAN_JOB_NOT_FOUND: bilingual(
    ['规划任务不存在', '无法在当前 Campaign 找到指定规划任务。', '刷新 Campaign，从已有任务列表重新选择。'],
    ['Planning job not found', 'The requested job cannot be found for the current campaign.', 'Refresh the campaign and select a job from the current list.'],
  ),
  FOLLOWUP_CLASS_CONFLICT: bilingual(
    ['跟进分类已变化', '该工作空间已归档，或分类版本已经更新。', '刷新运营工作空间信息后再提交分类。'],
    ['Follow-up classification changed', 'The workspace was archived or its classification was updated.', 'Refresh the workspace before updating its classification.'],
  ),
  FOLLOWUP_SOURCE_REQUIRED: bilingual(
    ['未关联买家线索', '触达草稿须绑定已采纳的线索和收件人。', '编辑草稿选择线索和收件人，或移除未关联的草稿。'],
    ['Buyer lead required', 'Each outreach draft needs a delivery and recipient from an accepted lead.', 'Link the draft to a lead and recipient or remove it from the batch.'],
  ),
  FOLLOWUP_DELIVERY_NOT_VERIFIED: bilingual(
    ['暂时无法验证跟进关联', '交付归属、收件地址或有效期无法确认。', '返回跟进记录，选择有效交付与对应收件人后再操作。'],
    ['Follow-up link could not be verified', 'The delivery owner, recipient, or validity could not be confirmed.', 'Return to the follow-up record and select a valid delivery and its recipient.'],
  ),
  FOLLOWUP_DELIVERY_CHANGED: bilingual(
    ['关联的跟进交付已变化', '草稿关联的交付或收件人发生了变化。', '刷新跟进记录并核对收件人，必要时新建草稿。'],
    ['Linked follow-up delivery changed', 'The delivery or recipient linked to this draft has changed.', 'Refresh the follow-up record, verify the recipient, and create a new draft if needed.'],
  ),
  FOLLOWUP_DRAFT_RECIPIENT_CHANGED: bilingual(
    ['已关联草稿不能更换收件人', '原草稿的交付与收件人已绑定。', '为新的交付或收件人新建草稿。'],
    ['The recipient of a linked draft cannot be changed', 'The draft is already bound to a delivery and recipient.', 'Create a new draft for the new delivery or recipient.'],
  ),
  FOLLOWUP_DRAFT_ALREADY_ATTEMPTED: bilingual(
    ['这封草稿已有发送尝试', '已尝试发送的草稿不能补挂新的交付。', '查看原发送记录，必要时为有效交付新建草稿。'],
    ['This draft already has a send attempt', 'A draft with a recorded attempt cannot be linked to another delivery.', 'Check the original send record and create another draft if needed.'],
  ),
  OUTCOME_ERASED: bilingual(
    ['跟进结果已经擦除', '相关联系人或公司资料已按数据请求移除。', '刷新跟进列表并使用仍可访问的记录。'],
    ['Follow-up outcome was erased', 'The related contact or company data was removed following a data request.', 'Refresh the follow-up list and use an available record.'],
  ),
  OPS_ALERTS_UNAVAILABLE: bilingual(
    ['运营告警暂不可用', '告警服务当前无法返回检查结果。', '检查告警服务状态后刷新。'],
    ['Operations alerts unavailable', 'The alert service cannot return its checks right now.', 'Inspect the alert service status and refresh.'],
  ),
  OPS_NOT_CONFIGURED: bilingual(
    ['运营数据库尚未配置', '运营库连接未启用。', '请平台运维配置运营应用连接后再试。'],
    ['Operations database not configured', 'The operations database connection is not enabled.', 'Ask platform operations to configure the application connection.'],
  ),
  OPS_SCHEMA_DRIFT: bilingual(
    ['运营数据库结构不匹配', '当前数据库缺少此版本所需的结构。', '请运维核对目标库与迁移版本。'],
    ['Operations database schema mismatch', 'The database is missing schema elements required by this version.', 'Ask operations to verify the target database and applied migrations.'],
  ),
  OWNER_REQUIRED: bilingual(
    ['需要运营维护连接', '此管理动作需要已配置的维护连接。', '请平台运维在授权的维护连接上执行。'],
    ['An operations maintenance connection is required', 'This action needs a configured maintenance connection.', 'Ask platform operations to perform it through an authorized maintenance connection.'],
  ),
  TEMPORAL_UNAVAILABLE: bilingual(
    ['工作流服务暂不可用', '运营台未能完成与 Temporal 的请求。', '检查 Temporal 可达性、命名空间和现有工作流状态后重试。'],
    ['Workflow service unavailable', 'The operations console could not complete the Temporal request.', 'Check Temporal connectivity, the namespace, and the existing workflow before retrying.'],
  ),
  SCHEDULE_WORKFLOW_RETIRED: bilingual(
    ['调度绑定的工作流已退役', '此调度无法恢复或触发。', '如需清理，请暂停或删除此调度。'],
    ['This schedule is bound to a retired workflow', 'This schedule cannot be resumed or triggered.', 'Pause or delete this schedule to clean it up.'],
  ),
  SCHEDULE_WORKFLOW_TYPE_UNAVAILABLE: bilingual(
    ['无法确认调度绑定的工作流', '缺少有效的工作流类型，无法恢复或触发此调度。', '请核对 Temporal 中的调度配置。如需清理，请暂停或删除此调度。'],
    ['The schedule workflow could not be identified', 'A valid workflow type is required to resume or trigger this schedule.', 'Check the schedule configuration in Temporal. Pause or delete this schedule to clean it up.'],
  ),
  DUPLICATE: bilingual(
    ['该登记项已存在', '提交的来源标识已被使用。', '查找并更新已有记录，或使用不同的来源标识。'],
    ['This entry already exists', 'The submitted source identifier is already in use.', 'Find and update the existing entry or choose another source identifier.'],
  ),
  HAS_DATA: bilingual(
    ['该来源已有记录，不能直接删除', '已采集的数据、实体或变更记录仍关联此来源。', '如果不再使用该来源，请将其归档。'],
    ['This source has records and cannot be deleted directly', 'Collected data or history still refers to it.', 'Archive the source if you no longer need it.'],
  ),
  VALIDATION: bilingual(
    ['运营请求参数有误', '提交字段或筛选条件不符合要求。', '核对必填字段和输入格式后再提交。'],
    ['Invalid operations request', 'Some submitted fields or filters are invalid.', 'Check the required fields and their formats before submitting again.'],
  ),
  VALIDATION_FAILED: bilingual(
    ['提交内容格式不正确', '请求格式或字段取值不符合表单要求。', '修正表单字段后重新提交。'],
    ['Invalid submission format', 'The request format or field values do not meet the form requirements.', 'Correct the form fields and submit again.'],
  ),
  WEBSITE_WATCH_RETIRED: bilingual(
    ['官网监测登记已停用', '官网监测不再接受新登记。', '从运营台查看已有来源，选择仍可使用的来源类型。'],
    ['Website monitoring registration has retired', 'Website monitoring no longer accepts new registrations.', 'Review existing sources and choose a supported source type in the operations console.'],
  ),
  OUTREACH_APPROVAL_CHANGED: bilingual(
    ['触达批准已变更', '现有批准与当前批次、草稿或发送尝试不匹配。', '刷新批次，核对最新内容后重新提交审批。'],
    ['Outreach approval changed', 'The approval no longer matches the batch, drafts, or send attempt.', 'Refresh the batch and submit the current content for approval.'],
  ),
  OUTREACH_APPROVAL_EXPIRED: bilingual(
    ['触达批准已过期', '当前批次的发送批准超过了有效期。', '核对当前批次并重新提交审批。'],
    ['Outreach approval expired', 'The batch approval has passed its expiry.', 'Review the batch and submit it for approval again.'],
  ),
  OUTREACH_APPROVAL_MISSING: bilingual(
    ['触达批次缺少有效批准', '当前内容尚未获得执行批准。', '完成审批后再签发发送授权。'],
    ['Outreach approval required', 'The current batch content has not been approved for sending.', 'Complete approval before issuing send authorization.'],
  ),
  OUTREACH_APPROVAL_NOT_FOUND: bilingual(
    ['未找到触达审批', '该审批已无法在当前批次中找到。', '刷新批次并查看最新审批记录。'],
    ['Outreach approval not found', 'The approval is no longer available for this batch.', 'Refresh the batch and inspect its current approvals.'],
  ),
  OUTREACH_APPROVAL_NOT_PENDING: bilingual(
    ['触达审批已结束', '此审批已处理或已关闭。', '刷新批次核对审批结果。'],
    ['Outreach approval is no longer pending', 'This approval has been decided or closed.', 'Refresh the batch to verify the decision.'],
  ),
  OUTREACH_ATTEMPT_CHANGED: bilingual(
    ['发送尝试已变化', '当前草稿的发送尝试编号或状态已更新。', '刷新发送记录，确认原操作结果后再决定是否重试。'],
    ['Send attempt changed', 'The draft’s send attempt reference or state changed.', 'Refresh the send history before deciding whether to retry.'],
  ),
  OUTREACH_BATCH_EMPTY: bilingual(
    ['触达批次里没有草稿', '至少需要一封可供审批的草稿。', '添加草稿后再提交审批。'],
    ['The outreach batch is empty', 'At least one draft is required for approval.', 'Add a draft and submit the batch again.'],
  ),
  OUTREACH_BATCH_NOT_DRAFT: bilingual(
    ['该触达批次已不可编辑', '当前批次已离开草稿状态。', '检查审批状态，可重新打开时先重新打开批次。'],
    ['The outreach batch is no longer editable', 'The batch has left draft status.', 'Check its approval state and reopen the batch if permitted.'],
  ),
  OUTREACH_BATCH_NOT_FOUND: bilingual(
    ['未找到触达批次', '此批次已删除或不属于当前空间。', '返回触达批次列表并重新选择。'],
    ['Outreach batch not found', 'The batch was removed or is outside this workspace.', 'Return to the outreach batch list and select it again.'],
  ),
  OUTREACH_BATCH_NOT_QUEUED: bilingual(
    ['触达批次尚未进入待发队列', '只有已批准并进入队列的批次可以获得发送授权。', '先完成批次审批，确认待发状态后再继续。'],
    ['Outreach batch is not queued', 'Only an approved, queued batch can receive send authorization.', 'Complete approval and check that the batch is queued.'],
  ),
  OUTREACH_BATCH_NOT_REOPENABLE: bilingual(
    ['该批次暂不能重新编辑', '只有被拒绝或已过期的批次可重新打开。', '查看当前状态并在允许时重新打开。'],
    ['The batch cannot be reopened', 'Only declined or expired batches can be reopened.', 'Check the current state and reopen it when permitted.'],
  ),
  OUTREACH_BATCH_SEND_IN_PROGRESS: bilingual(
    ['该批次正在发送', '发送作业仍在进行中。', '等待作业完成后刷新发送记录。'],
    ['Batch sending is in progress', 'A send job is already running for the batch.', 'Wait for it to finish and refresh the send history.'],
  ),
  OUTREACH_CALL_ATTEMPT_CONFLICT: bilingual(
    ['已存在不同的通话登记', '该操作编号已关联另一份通话登记。', '刷新通话记录并检查原登记。'],
    ['Call attempt conflicts with an existing entry', 'The attempt reference already belongs to a different call entry.', 'Refresh the call history and inspect the original entry.'],
  ),
  OUTREACH_CONSENT_NOT_FOUND: bilingual(
    ['未找到联系人同意记录', '当前联系人没有可用的同意证明。', '先核对并登记适用的同意或处理依据。'],
    ['Consent record not found', 'No consent evidence is available for the contact.', 'Verify and record the applicable consent or lawful basis first.'],
  ),
  OUTREACH_CONTENT_CHANGED: bilingual(
    ['触达批次内容已变化', '现有内容与批准时的内容不同。', '核对草稿和收件人，重新提交审批。'],
    ['Outreach content changed', 'The content differs from what was approved.', 'Review the drafts and recipients and submit for approval again.'],
  ),
  OUTREACH_DNC_BLOCKED: bilingual(
    ['该联系人在禁联名单中', '当前禁联检查不允许向该联系人发送。', '移除该收件人，有疑问时请运营核查禁联记录。'],
    ['The contact is on a do-not-contact list', 'The current check blocks sends to this contact.', 'Remove the recipient or ask operations to review the suppression record.'],
  ),
  OUTREACH_DNC_EMAIL_REQUIRED: bilingual(
    ['禁联检查需要收件邮箱', '当前记录缺少执行邮箱禁联检查所需的地址。', '填入可核验的收件邮箱后再检查。'],
    ['Recipient email required for suppression check', 'The current record lacks the address needed for the check.', 'Enter a verifiable recipient address before running the check.'],
  ),
  OUTREACH_DNC_SERVICE_AUTH_REQUIRED: bilingual(
    ['发送任务等待禁联检查权限', '后台任务暂时无法执行必需的禁联校验。', '请平台运营检查专用服务权限后再查看发送状态。'],
    ['Sending is waiting for suppression-check permission', 'The send job cannot run its required suppression check.', 'Ask operations to verify service permissions, then check the send status.'],
  ),
  OUTREACH_DNC_UNAVAILABLE: bilingual(
    ['禁联检查暂不可用', '当前无法确认收件人是否可以联系。', '等待禁联服务恢复并重新检查后再发送。'],
    ['Suppression check unavailable', 'The recipient’s contact eligibility could not be verified.', 'Wait for the suppression check to recover and verify the recipient again.'],
  ),
  OUTREACH_DRAFT_DUPLICATE_CONTACT: bilingual(
    ['批次内已有该联系人的草稿', '同一批次不能重复添加同一联系人。', '打开已有草稿编辑，或为其他联系人创建草稿。'],
    ['This batch already has a draft for the contact', 'A batch cannot contain the same contact twice.', 'Edit the existing draft or choose a different contact.'],
  ),
  OUTREACH_DRAFT_NOT_APPROVED: bilingual(
    ['草稿没有有效发送批准', '草稿内容已变化，或此草稿未获得批准。', '核对当前草稿并补齐审批。'],
    ['Draft approval required', 'The draft changed or does not have current send approval.', 'Review the draft and complete its approval.'],
  ),
  OUTREACH_DRAFT_NOT_FOUND: bilingual(
    ['未找到触达草稿', '指定草稿不在当前批次或已删除。', '刷新批次，从仍可访问的草稿中选择。'],
    ['Outreach draft not found', 'The draft is outside the current batch or was deleted.', 'Refresh the batch and select an available draft.'],
  ),
  OUTREACH_DRAFT_NOT_SENDABLE: bilingual(
    ['所选邮件当前状态不可直接发送', '勾选列表中包含已发送、已跳过、待审批或需要单行重试确认的邮件。', '刷新邮件列表，只勾选处于待发送或可顺延续发状态的邮件。'],
    ['Selected email cannot be sent directly', 'The selection includes an email that is already sent, skipped, pending approval, or requires single-row retry confirmation.', 'Refresh the list and select only pending or retryable deferred emails.'],
  ),
  OUTREACH_DRAFT_STOPPED: bilingual(
    ['该草稿的发送已停止', '发送作业已停止处理此草稿。', '查看发送记录中的停止原因和后续状态。'],
    ['Sending stopped for this draft', 'The send job has stopped processing this draft.', 'Review the send history for the reason and current state.'],
  ),
  OUTREACH_REPLY_STOPPED: bilingual(
    ['收件人已有回复，已停止自动外发', '该联系人已有入站回信，相关外联草稿已自动停发。', '请前往「回复」页查看对方来信后再决定后续沟通。'],
    ['Stopped because recipient replied', 'An inbound reply was recorded for this contact, pausing outbound sends.', 'Check the Replies inbox before deciding the next step.'],
  ),
  OUTREACH_NO_SENDABLE_DRAFTS: bilingual(
    ['所选邮件均不满足发送条件', '发送前检查显示本次勾选的邮件均因禁联、合规、审批或状态限制无法发送，未冻结任何草稿。', '请查看各封邮件状态提示并调整勾选后再试。'],
    ['No selected emails are eligible to send', 'Preflight checks blocked all selected emails (suppression, compliance, approval, or state); no drafts were frozen.', 'Review each row status and adjust your selection.'],
  ),
  OUTREACH_HOLDOUT_UNAVAILABLE: bilingual(
    ['暂时无法核验战役实验留出组', '关联战役的实验留出组检查未能完成，为防止误发给留出组联系人已暂停发送。', '请稍后重试，持续失败请联系平台运营。'],
    ['Campaign experiment holdout check unavailable', 'Holdout status for the linked campaign could not be verified, so sending is paused.', 'Try again shortly or contact operations if this persists.'],
  ),
  OUTREACH_AUDIT_UNAVAILABLE: bilingual(
    ['审计留痕写入失败，已中止覆盖发送', '非工作日强制发送要求先完成持久化审计留痕，当前审计记录写入失败。', '请稍后重试或联系平台运营检查数据库状态。'],
    ['Audit logging unavailable — override aborted', 'Forcing send outside the send window requires durable audit persistence, which failed.', 'Try again later or contact operations.'],
  ),
  OUTREACH_SMTP_REJECTED: bilingual(
    ['邮件服务器拒收', '发件服务器已明确拒绝接收本次投递，确认未发出。', '核对收件地址与发件箱状态后，可对该行点击「再次发送」。'],
    ['Rejected by mail server', 'The mail server explicitly rejected this attempt and confirmed it was not sent.', 'Verify the recipient and sender mailbox, then use Retry Send on this row.'],
  ),
  OUTREACH_SEND_BATCH_LIMIT: bilingual(
    ['超出单次发送上限，已延缓', '本次勾选超过单次允许的最大投递数量，剩余邮件已顺延留待下次发送。', '稍后再次勾选剩余邮件执行发送。'],
    ['Deferred by per-request send limit', 'This selection exceeded the maximum emails allowed per dispatch; remaining emails were deferred.', 'Select the remaining emails and send again shortly.'],
  ),
  OUTREACH_ELIGIBILITY_UNAVAILABLE: bilingual(
    ['暂时无法检查发送资格', '必要的发信资格和合规检查未能完成。', '刷新检查结果，持续失败时联系平台运营。'],
    ['Sending eligibility could not be checked', 'Required sending eligibility or compliance checks did not complete.', 'Refresh the checks and contact operations if they keep failing.'],
  ),
  OUTREACH_ENTERPRISE_APPROVAL_REQUIRED: bilingual(
    ['该批次需要企业审批', '此工作空间或批次须先取得企业级批准。', '提交审批，待批准后再发送。'],
    ['Enterprise approval required', 'This workspace or batch requires enterprise-level approval.', 'Submit the batch for approval before sending.'],
  ),
  OUTREACH_JOB_NOT_AVAILABLE: bilingual(
    ['发送作业目前不可执行', '对应作业状态可能已变化或作业已不可用。', '刷新批次并检查当前发送作业和历史记录。'],
    ['Send job unavailable', 'The job state has changed or the job is no longer available.', 'Refresh the batch and check its current job and send history.'],
  ),
  OUTREACH_LEGACY_HANDOFF_UNCONFIRMED: bilingual(
    ['历史发送结果待确认', '旧版授权记录缺少对应的逐封发送台账。', '先核对旧发送记录，确认未发送的邮件后再安排重试。'],
    ['Previous send handoff needs review', 'An older authorization record lacks individual send entries.', 'Reconcile the history and retry only messages verified as unsent.'],
  ),
  OUTREACH_OAUTH_DENIED: bilingual(
    ['邮箱授权未获同意', '邮箱供应商未授予平台所需权限。', '确认选用正确账号和所需权限，再重新发起授权。'],
    ['Mailbox authorization denied', 'The email provider did not grant the required permission.', 'Check the selected account and permissions and start authorization again.'],
  ),
  OUTREACH_OAUTH_EMAIL_MISMATCH: bilingual(
    ['授权邮箱与发件信箱不一致', '本次授权的邮箱账号不同于配置的发件地址。', '切换到对应发件邮箱后重新授权。'],
    ['Authorized mailbox does not match', 'The authorized account differs from the configured sender address.', 'Switch to the configured sender mailbox and authorize again.'],
  ),
  OUTREACH_OAUTH_EMAIL_UNVERIFIED: bilingual(
    ['邮箱账号尚无法验证', '邮箱供应商未提供已验证的邮箱地址。', '在邮箱供应商处完成账号验证，再重新授权。'],
    ['Mailbox address could not be verified', 'The provider did not return a verified email address.', 'Verify the account with the provider and authorize again.'],
  ),
  OUTREACH_OAUTH_NOT_CONFIGURED: bilingual(
    ['邮箱 OAuth 授权尚未配置', '当前供应商的授权接入尚未启用。', '请联系平台运营核对 Google Workspace 或 Microsoft 365 授权配置。'],
    ['Mailbox OAuth is not configured', 'Authorization for this provider has not been configured.', 'Ask operations to verify the Google Workspace or Microsoft 365 OAuth setup.'],
  ),
  OUTREACH_OAUTH_SESSION_MISMATCH: bilingual(
    ['邮箱授权与当前会话不匹配', '授权链接由其他会话或工作空间发起。', '在当前工作空间重新发起授权并完成整个流程。'],
    ['Mailbox authorization session mismatch', 'The link was initiated from another session or workspace.', 'Start and finish a new authorization in the current workspace.'],
  ),
  OUTREACH_OAUTH_STATE_EXPIRED: bilingual(
    ['邮箱授权链接已过期', '授权请求超过了可用时间。', '返回发件信箱重新发起授权。'],
    ['Mailbox authorization link expired', 'The authorization request is past its validity window.', 'Return to the mailbox and start authorization again.'],
  ),
  OUTREACH_OAUTH_STATE_INVALID: bilingual(
    ['邮箱授权请求无法校验', '授权链接缺少有效回调参数或状态已经变化。', '从发件信箱重新发起授权，使用新打开的完整链接。'],
    ['Mailbox authorization request could not be verified', 'The callback is missing valid parameters or its state changed.', 'Start authorization from the mailbox and use the new link.'],
  ),
  OUTREACH_OAUTH_STATE_REPLAYED: bilingual(
    ['此邮箱授权链接已使用', '每个授权链接只能完成一次授权。', '如需再次授权，请返回发件信箱生成新链接。'],
    ['Mailbox authorization link already used', 'Each link can complete authorization only once.', 'Generate a new authorization link from the mailbox if needed.'],
  ),
  OUTREACH_OAUTH_TOKEN_EXCHANGE_FAILED: bilingual(
    ['邮箱授权未能完成', '邮箱供应商未向平台签发可用的授权凭据。', '重新发起授权，持续失败时请平台运营核对供应商配置。'],
    ['Mailbox authorization could not be completed', 'The provider did not issue usable authorization credentials.', 'Start authorization again and ask operations to check the provider setup if it persists.'],
  ),
  OUTREACH_OPTED_OUT: bilingual(
    ['收件人已退订', '该联系人已撤回接收此类邮件的同意。', '将该联系人移出发送批次。'],
    ['Recipient opted out', 'The contact withdrew consent to receive these emails.', 'Remove the contact from the send batch.'],
  ),
  OUTREACH_PREFLIGHT_NO_SENDABLE_DRAFTS: bilingual(
    ['当前没有可发送的草稿', '此批次无草稿通过发信前检查。', '查看草稿的审批及合规状态，完成修正后重新检查。'],
    ['No drafts are eligible to send', 'No drafts in this batch passed pre-send checks.', 'Review draft approval and compliance, then run the checks again.'],
  ),
  OUTREACH_RETRY_ALREADY_APPROVED: bilingual(
    ['这次发送重试已获得批准', '已有一份新的批准对应这条未发送记录。', '刷新批次并使用现有批准。'],
    ['This retry already has approval', 'A new approval already exists for the unsent record.', 'Refresh the batch and use the existing approval.'],
  ),
  OUTREACH_SEND_DISABLED: bilingual(
    ['平台暂未启用外联发送', '发送开关关闭，当前只可准备或检查草稿。', '保留草稿，请平台运营确认启用安排。'],
    ['Outreach sending is disabled', 'The send switch is off and drafts can only be prepared or checked.', 'Keep the drafts and ask operations about enabling sending.'],
  ),
  OUTREACH_SEND_NOT_FOUND: bilingual(
    ['未找到发送记录', '当前批次中无法找到这次发送。', '刷新批次，从发送记录重新选择。'],
    ['Send record not found', 'The requested send could not be found in this batch.', 'Refresh the batch and select a send from its history.'],
  ),
  OUTREACH_SEND_RETRY_NOT_CONFIRMED: bilingual(
    ['暂不能重试这次发送', '只有确认未发送的记录可以申请重试。', '先核对原始发送结果，避免重复发信。'],
    ['This send is not confirmed unsent', 'Only a send confirmed as unsent can be retried.', 'Verify the previous outcome before requesting a retry to avoid duplicate mail.'],
  ),
  OUTREACH_SEND_RETRY_STALE: bilingual(
    ['重试所依据的发送记录已变化', '批次、草稿或此前发送尝试已发生变化。', '刷新批次，按当前记录重新申请审批。'],
    ['The retry request is stale', 'The batch, draft, or previous send attempts have changed.', 'Refresh the batch and apply for approval using the current record.'],
  ),
  OUTREACH_SMTP_HARD_REJECT: bilingual(
    ['邮件服务器拒绝了这次投递', 'SMTP 返回了明确的拒绝结果。', '核对收发地址和信箱设置，确认原因后再决定是否重试。'],
    ['The mail server rejected the delivery', 'SMTP returned a definitive rejection.', 'Check sender and recipient addresses and mailbox settings before deciding whether to retry.'],
  ),
  OUTREACH_SMTP_CREDENTIALS_REQUIRED: bilingual(
    ['请先配置 SMTP 凭据', '信箱缺少可用的 SMTP 主机或凭据。', '打开信箱设置，保存 SMTP 主机、端口和凭据后再测试。'],
    ['SMTP settings and credentials required', 'The mailbox does not have a usable SMTP host or credentials.', 'Save the SMTP host, port, and credentials in mailbox settings before retesting.'],
  ),
  OUTREACH_SMTP_CREDENTIALS_UNREADABLE: bilingual(
    ['暂时无法读取 SMTP 凭据', '已保存的凭据无法使用。', '重新保存发件信箱凭据，再测试连接。'],
    ['SMTP credentials could not be read', 'The saved mailbox credentials are unusable.', 'Save the sender credentials again and retest the connection.'],
  ),
  OUTREACH_UNSUBSCRIBE_TOKEN_INVALID: bilingual(
    ['退订链接无效', '退订凭据缺失、过期或无法验证。', '使用最近收到的邮件中的完整退订链接。'],
    ['Invalid unsubscribe link', 'The unsubscribe reference is missing, expired, or unverifiable.', 'Use the complete unsubscribe link in the most recent email.'],
  ),
  OUTREACH_USER_REQUIRED: bilingual(
    ['此操作需要租户登录', '当前请求没有有效的租户用户身份。', '登录并确认已进入正确工作空间后重试。'],
    ['Tenant sign-in required', 'The request does not have a valid tenant user session.', 'Sign in to the correct workspace and try again.'],
  ),
  OUTREACH_WORKSPACE_CLASS_CHANGED: bilingual(
    ['工作空间的发送分类已变化', '批次依赖的工作空间分类与当前值不同。', '刷新批次，核对当前分类及发送审批后再继续。'],
    ['Workspace sending classification changed', 'The batch uses an earlier workspace classification.', 'Refresh the batch and check the current classification and send approval.'],
  ),
  PII_CRYPTO_NOT_CONFIGURED: bilingual(
    ['暂时无法安全保存凭据', '平台尚未配置敏感数据加密。', '请联系平台运营完成加密配置后再保存或授权。'],
    ['Secure credential storage is not configured', 'The platform has not configured encryption for sensitive data.', 'Ask operations to configure encryption before saving credentials or authorizing.'],
  ),
  COMMAND_ID_CONFLICT: bilingual(
    ['该操作编号已用于另一项变更', '当前操作内容与同一编号的既有操作不一致。', '查看此前记录，或用新编号提交不同的操作。'],
    ['Command ID is already used', 'This command differs from the one that used the same identifier.', 'Inspect the earlier operation or use a new ID for different work.'],
  ),
  COMMAND_ID_INVALID: bilingual(
    ['操作编号格式不正确', '请求须携带有效的 UUID 操作编号。', '刷新页面后重试，持续失败时联系支持。'],
    ['Invalid command ID', 'The request must use a valid UUID for the command.', 'Refresh and retry, or contact support if it persists.'],
  ),
  AUTHORIZATION_ISSUE_FAILED: bilingual(
    ['暂时无法签发发送授权', '当前批次未取得可用的发送授权。', '检查批次审批状态，持续失败时联系平台运营。'],
    ['Send authorization could not be issued', 'The batch did not receive usable send authorization.', 'Check the batch approval and contact operations if the problem persists.'],
  ),
  DNC_CHECK_FAILED: bilingual(
    ['禁联校验未完成', '平台暂时无法确认是否可以联系目标对象。', '等待检查服务恢复，再重新确认禁联状态。'],
    ['Do-not-contact check did not complete', 'Contact eligibility could not be confirmed.', 'Wait for the check service to recover and verify eligibility again.'],
  ),
  ENGINE_ERROR: bilingual(
    ['引擎未能完成请求', '运营操作依赖的引擎接口返回了错误。', '用请求编号和运营诊断核对引擎状态后重试。'],
    ['The engine could not complete the request', 'The engine endpoint used by this operation returned an error.', 'Check the request ID and diagnostics before retrying.'],
  ),
  CAMPAIGN_PLAN_ENGINE_REJECTED: bilingual(
    ['引擎拒绝了 Campaign 规划请求', '当前规划参数未通过引擎校验。', '检查 Campaign 配置和已有规划状态后再提交。'],
    ['The engine rejected the campaign plan request', 'Planning parameters did not pass engine validation.', 'Review campaign settings and the existing plan before resubmitting.'],
  ),
  CAMPAIGN_PLAN_JOB_FAILED: bilingual(
    ['Campaign 规划任务失败', '规划任务已结束，未生成可用结果。', '查看任务状态，核对计划输入后发起新规划。'],
    ['Campaign planning job failed', 'The planning job ended without a usable result.', 'Review the job and plan inputs before starting a new run.'],
  ),
  CAMPAIGN_PLAN_NEEDS_HUMAN: bilingual(
    ['Campaign 计划需要人工处理', '自动规划未能为当前修改生成可用方案。', '打开 Campaign 检查现有计划，并手动完成调整。'],
    ['Campaign plan needs manual review', 'Automatic planning could not produce a usable revision.', 'Open the campaign and revise the current plan manually.'],
  ),
  CAMPAIGN_PLAN_TRIGGER_FAILED: bilingual(
    ['Campaign 规划未能启动', '平台未能启动规划作业。', '先查看是否已有作业。确认没有后重新发起。'],
    ['Campaign planning could not start', 'The platform was unable to launch the planning job.', 'Check whether a job already exists before starting another.'],
  ),
  OUTREACH_BATCH_ALREADY_COMPLETED: bilingual(
    ['触达批次已经处理完毕', '当前批次没有可继续执行的发送操作。', '查看发送记录，需要新的触达时新建批次。'],
    ['The outreach batch is already complete', 'There are no remaining sends for this batch.', 'Review the history and create a new batch if more outreach is needed.'],
  ),
  OUTREACH_BATCH_ALREADY_SENT: bilingual(
    ['该批次已完成发送', '已有发送结果，重复执行可能再次联系同一收件人。', '查看发送记录并核对收件人。'],
    ['This batch has already been sent', 'Repeating it could contact the same recipients again.', 'Review the send history and verify the recipients.'],
  ),
  OUTREACH_DISPATCH_UNAVAILABLE: bilingual(
    ['发送调度暂不可用', '当前发送作业无法交给执行服务。', '查看批次作业状态，持续失败时联系平台运营。'],
    ['Send dispatch unavailable', 'The job could not be handed to the sending service.', 'Check the batch job and contact operations if this continues.'],
  ),
  OUTREACH_HANDOFF_UNCONFIRMED: bilingual(
    ['邮件交付结果未确认', '平台无法确认发件服务器是否已接收邮件。', '核对发件日志和已有发送记录后再决定是否重试。'],
    ['Mail handoff is unconfirmed', 'The platform could not verify whether the mail server accepted the message.', 'Check provider logs and the existing send history before retrying.'],
  ),
  OUTREACH_JURISDICTION_CONSENT_REQUIRED: bilingual(
    ['该地区需要收件人同意', '当前收件人缺少这一地区要求的同意记录。', '补充并核对有效同意，或移除该收件人。'],
    ['Recipient consent is required in this jurisdiction', 'The required consent is missing for this recipient.', 'Verify and record valid consent or remove the recipient.'],
  ),
  OUTREACH_MAILBOX_BACKOFF: bilingual(
    ['发件信箱暂缓发送', '信箱近期连接失败，系统正在等待下次可用时段。', '检查凭据和连接，恢复后查看发送状态。'],
    ['Sending is temporarily delayed for this mailbox', 'Recent connection failures triggered a waiting period.', 'Check credentials and connectivity, then review the send status.'],
  ),
  OUTREACH_MAILBOX_TIMEOUT: bilingual(
    ['发件信箱连接超时', '发件服务器未在时限内完成请求。', '检查信箱连接，并核对本次投递状态后再重试。'],
    ['Mailbox connection timed out', 'The mail server did not complete the request in time.', 'Check connectivity and verify this delivery’s status before retrying.'],
  ),
  OUTREACH_REAPPROVAL_REQUIRED: bilingual(
    ['本次发送需要重新批准', '原发送批准已失效或不再匹配当前操作。', '核对批次和原发送结果，再重新提交审批。'],
    ['This send needs a new approval', 'The earlier approval expired or no longer matches the operation.', 'Verify the batch and earlier send outcome before requesting approval again.'],
  ),
  OUTREACH_REFERRED_SUPPRESSED: bilingual(
    ['转交联系人不可联系', '转交地址命中了禁联限制。', '移除此收件人，有疑问时请运营核查。'],
    ['The referred contact is suppressed', 'The referred address matched a do-not-contact restriction.', 'Remove the recipient or ask operations to review the restriction.'],
  ),
  OUTREACH_SEND_FAILED: bilingual(
    ['邮件发送未完成', '发送任务记录了失败结果。', '先核对单封邮件的发送记录和发件信箱状态，再决定是否重试。'],
    ['Mail send did not complete', 'The send job recorded a failure.', 'Check the message history and mailbox state before deciding whether to retry.'],
  ),
  OUTREACH_ELIGIBILITY_DISABLED: bilingual(
    ['联系人可触达性检查未开启', '当前服务未开启引擎联系资格查询，无法核实联系点状态与送达风险，已暂停发送。', '请联系平台运营开启 OUTREACH_ENGINE_ELIGIBILITY_ENABLED 后重试。'],
    ['Contact eligibility check is disabled', 'Engine contact eligibility verification is turned off, so this send was deferred before delivery.', 'Ask operations to enable OUTREACH_ENGINE_ELIGIBILITY_ENABLED and try again.'],
  ),
  OUTREACH_SANCTIONS_HOLD: bilingual(
    ['买家命中制裁名单，已拦截发送', '该买家公司命中或疑似命中制裁清单（OFAC / EU FSF），严禁绕过发送。', '请前往线索页核查制裁复核结论后再决定是否继续。'],
    ['Blocked by sanctions screening hit', 'This buyer matched or potentially matched an active sanctions list (OFAC / EU FSF) and cannot be sent.', 'Review the sanctions screening result on the lead page before taking any action.'],
  ),
  OUTREACH_SANCTIONS_NOT_SCREENED: bilingual(
    ['买家制裁筛查尚未完成，暂不发送', '系统尚未对照最新一期制裁名单完成核验，暂不允许外发。', '请稍后重试，或联系平台运营触发制裁重筛。'],
    ['Sanctions screening is not current', 'This buyer has not yet been screened against the latest sanctions list snapshot.', 'Retry shortly or ask operations to run a sanctions rescreen.'],
  ),
  OUTREACH_SANDBOX_SMTP_NOT_CONFIGURED: bilingual(
    ['测试空间未启用本地沙盒收件箱', '当前工作空间属于测试或演示分类，发送走本地沙盒路径（不会使用租户自配 SMTP），但服务未启用本地测试收件箱。', '请平台运营启用本地测试收件箱，或将该工作空间核准为正式空间后再发送。'],
    ['Sandbox test inbox is not enabled', 'This workspace is classified as test or demo, so sends route to the local sandbox instead of a tenant SMTP mailbox, but no local test inbox is configured.', 'Ask operations to enable the local sandbox inbox or reclassify this workspace as live before sending.'],
  ),
  OUTREACH_SMTP_NOT_CONFIGURED: bilingual(
    ['发信 SMTP 尚未配置', '当前路径缺少可用的 SMTP 服务或发件地址。', '检查所选发件信箱，或请平台运营核对 SMTP 配置。'],
    ['Outbound SMTP is not configured', 'The send path lacks a usable SMTP service or sender address.', 'Check the selected mailbox or ask operations to review SMTP settings.'],
  ),
  OUTREACH_WORKSPACE_UNCLASSIFIED: bilingual(
    ['工作空间发送分类未确认', '当前空间缺少有效的跟进和发送分类。', '请平台运营核对工作空间分类后再提交发送。'],
    ['Workspace sending classification is missing', 'This workspace has no current classification for follow-up sending.', 'Ask operations to confirm its classification before submitting the send.'],
  ),
} as const satisfies Record<string, ErrorCopy>;
