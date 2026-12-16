# Upload-Post 四平台发布设置与接口参考

> 文档 ID `DOC-TECHNICAL-UPLOAD-POST-PLATFORM-SETTINGS-001`
>
> 生命周期 `REFERENCE` · 按 Upload-Post 官方文档整理，未实测
>
> 整理日期 2026-12-17，供应商资料版本 2026-12-15

## 一、来源与接口

依据 Upload-Post 官方 [OpenAPI](https://docs.upload-post.com/openapi.json) 和[文档全文](https://docs.upload-post.com/llms-full.txt) 的下载快照。OpenAPI 的 SHA-256 前 16 位为 `c0023ca6fe81511b`。表中 `OAS` 指该快照的请求体或接口说明。使用前核对供应商是否已更新。未列字段仅表示该快照没有说明。以下能力、额度、费用和默认值均未经真实账号验证。

发布入口按内容选择 [文本 `POST /api/upload_text`](https://docs.upload-post.com/api/upload-text)、[图片或轮播 `POST /api/upload_photos`](https://docs.upload-post.com/api/upload-photo)、[视频 `POST /api/upload`](https://docs.upload-post.com/api/upload-video)。

## 二、全部功能类别总览

按平台查第四节，通用字段见第五节，发后操作见第六节。GainOS 选用的范围与验收条件见[内容分发需求](../product/content-distribution-requirements.md)。

- 影响谁能看到、谁能参与的有可见范围与受众、互动控制、草稿与隐藏。
- 影响内容呈现的有平台专用正文、发布形态、封面、音乐、位置、用户与合作者标记、无障碍、特殊帖子。
- 其余选项包括 AI 标识、商业披露、首条评论、链接与行动按钮、发布时间、试播与广告用途。

## 三、可见范围与互动

- TikTok 的 `privacy_level` 有公开 `PUBLIC_TO_EVERYONE`、互关好友 `MUTUAL_FOLLOW_FRIENDS`、粉丝 `FOLLOWER_OF_CREATOR` 和仅自己 `SELF_ONLY`。以[账号可用档位](https://docs.upload-post.com/api/get-tiktok-settings)为准。账号级 `comment_disabled` 生效时，帖子传 `disable_comment=false` 也不能恢复评论。
- Facebook [限定受众](https://docs.upload-post.com/api/upload-text#facebook-audience-targeting)会限制可见人群，优先推送仍允许其他人查看。Instagram [试播 Reels](https://docs.upload-post.com/api/upload-video#instagram)先给非粉丝看，资料未列出普通帖的可见档位或关闭评论字段。
- X 的 [`reply_settings`](https://docs.upload-post.com/api/upload-video#x-twitter) 限定回复者。取值与回复者的对应关系见 4.4。仅超级关注者可见和不推给粉丝另有字段。

查询账号能力还可参考[账号客户端](../../apps/server/src/channels/accounts/upload-post-account-client.ts)。资料另列 TikTok 曲库与地点搜索、Instagram 发帖剩余额度和 Facebook 可发布 Page 列表。

## 四、按平台逐项清单

### 4.1 TikTok（图片帖、视频）

| 功能 | 字段 | 适用 | 取值与限制 | 证据 |
|---|---|---|---|---|
| 正文 | `tiktok_title` | 图片、视频 | 视频最多 2,200 字符；图片帖标题最多 90 字符 | [官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok)；字数见[官网](https://docs.upload-post.com/resources/character-limits) |
| 图片帖描述 | `tiktok_description` | 图片 | 最多 4,000 字符。有标题时，通用 `description` 不会传给 TikTok | `OAS /upload_photos tiktok_description` |
| 发布方式 | `post_mode` | 图片、视频 | `DIRECT_POST` 直接发布；`MEDIA_UPLOAD` 进草稿箱。视频草稿不带正文 | [官网](https://docs.upload-post.com/api/upload-video#tiktok) |
| 可见范围 | `privacy_level` | 图片、视频 | 档位见第三节。视频默认值见 C2，图片不传时据接口页为公开。私密账号没有「公开」，选了会报 `tiktok_privacy_unavailable` | [官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok) |
| 可用档位查询 | `GET /api/uploadposts/tiktok/settings` | 账号 | 返回 `privacy_level_options`、最长视频秒数，以及评论、合拍、拼接是否已在账号层关闭 | [官网](https://docs.upload-post.com/api/get-tiktok-settings) |
| 关闭评论 | `disable_comment` | 图片、视频 | 布尔 | `OAS /upload_photos`、`/upload` |
| 关闭合拍、拼接 | `disable_duet`、`disable_stitch` | 仅视频 | 布尔 | `OAS /upload` |
| AI 标识 | `is_aigc`，别名 `tiktok_is_ai_generated`、`is_ai_generated` | 视频；图片待核 | 视频显示「创作者标注为 AI 生成」。仅直接发布有效 | [官网](https://docs.upload-post.com/api/upload-video#tiktok)；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling)；`OAS /upload_photos tiktok_is_ai_generated` |
| 推广自有业务 | `brand_organic_toggle`，或 `disclose_commercial` 加 `your_brand` | 图片、视频 | 显示「推广内容」 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership)；`OAS /upload_photos brand_organic_toggle` |
| 第三方品牌合作 | `brand_content_toggle`，或 `disclose_commercial` 加 `branded_content`，或跨平台 `paid_partnership` | 图片、视频 | 显示「付费合作」。不能与「仅自己」同时用：新字段直接拒绝，旧字段会被改成公开发布。草稿不带这个标识 | 同上 |
| 仅用于广告 | `tiktok_is_ads_only` | 视频 | 布尔 | `OAS /upload tiktok_is_ads_only` |
| 达人合作链接 | `tiktok_tto_invite_link` | 视频 | TikTok One 邀请链接，必须同时开启第三方品牌合作 | `OAS /upload tiktok_tto_invite_link` |
| 封面 | `cover_timestamp`、`tiktok_cover_image_url`、`tiktok_cover_image`；图片用 `photo_cover_index` | 视频；图片 | 自定义封面需账号有 `cover_image` 能力 | [官网](https://docs.upload-post.com/api/upload-video#tiktok) |
| 音乐 | `tiktok_music_id` 等；图片可用 `auto_add_music` | 视频、图片 | 需账号有 `music` 能力；音量和截取只对视频有效 | [官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok) |
| 位置 | `tiktok_location_id` 加 `tiktok_location_name` | 图片、视频 | 需账号有 `location` 能力 | 同上 |
| 首条评论 | `first_comment`、`tiktok_first_comment` | 图片、视频 | 需重新授权过的账号（`comments` 能力）；失败不影响发帖，只返回警告 | [官网](https://docs.upload-post.com/api/upload-video#platform-specific-first-comments) |
| 日活上限兜底 | `disable_inbox_fallback` | 图片、视频 | 旧授权账号触发日活上限时，默认改发到草稿箱，传 `true` 则直接报错。草稿箱内容不能通过接口删除 | [日活上限指南](https://docs.upload-post.com/guides/reached-active-user-cap-error) |

**账号能力**：`GET /api/uploadposts/users` 返回 TikTok 账号的 `capabilities`，包括 `music`、`location`、`cover_image`、`cover_timestamp`、`draft`、`photo_privacy`、`video_privacy`、`profile_analytics`、`comments`、`trend_search`。没有对应能力时字段会被忽略并返回警告，发帖不会失败。`comments` 和 `trend_search` 只有重新授权过的账号才有（[官网](https://docs.upload-post.com/api/user-profiles#account-capabilities)）。

**限制**：每个 TikTok 账号每分钟 6 条、每天 15 条。视频 3 至 600 秒，不超过 3 GB。图片帖最多 35 张，每张不超过 20 MB（[官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok)、[官网](https://docs.upload-post.com/guides/limit-of-uploads)）。

### 4.2 Instagram（单图、Reels）

| 功能 | 字段 | 适用 | 取值与限制 | 证据 |
|---|---|---|---|---|
| 正文 | `instagram_description` 优先，其次 `instagram_title`、`description`、`title` | 全部 | 最多 2,200 字符；标题和描述不会合并 | [官网](https://docs.upload-post.com/api/upload-video#instagram)「Instagram caption」；字数见[官网](https://docs.upload-post.com/resources/character-limits) |
| 形态 | `media_type` | 图片：`IMAGE`、`STORIES`；视频：`REELS`、`STORIES` | 图片和视频混发时自动成为轮播 | `OAS /upload_photos media_type`、`/upload media_type` |
| Reel 同步到主页 | `share_to_feed` | Reels | 默认 `true` | `OAS /upload share_to_feed` |
| 试播 Reels | `share_mode` | Reels | `CUSTOM` 普通；`TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED` 先给非粉丝看，72 小时内表现好自动推给粉丝；`TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS` 只给非粉丝看。需公开账号且粉丝至少 1,000，不能加合作者 | [官网](https://docs.upload-post.com/api/upload-video#instagram) |
| AI 标识 | `is_ai_generated` | 单图、轮播、Reels、快拍 | 账号名下显示「AI 信息」。**发布后不能添加或去掉** | `OAS /upload_photos is_ai_generated`；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| 商业合作标识 | 无 | 全部 | Upload-Post 用 Instagram Login 接入，这个接入方式没有该字段，只能在 App 里打开。传 `paid_partnership` 只会返回警告 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership)「Networks without a native label」 |
| 合作者 | `collaborators` | 图片、Reels | 逗号分隔的用户名 | `OAS /upload collaborators` |
| 标记用户 | `user_tags` | 图片、Reels | 图片必须带坐标，否则会被 Instagram 静默丢弃 | [官网](https://docs.upload-post.com/api/upload-photo#instagram) |
| 位置 | `location_id` | 图片、Reels | 必须是数字编号 | 同上 |
| 封面 | `cover_url`、`cover_image`、`thumb_offset` | Reels | 封面不超过 8 MB | [官网](https://docs.upload-post.com/api/upload-video#instagram) |
| 音频命名 | `audio_name` | Reels | 只能给自带音频改名，不能选曲库音乐 | 同上 |
| 替代文字 | `instagram_alt_text` | 图片 | 每张最多 1,000 字符 | `OAS /upload_photos instagram_alt_text` |
| 首条评论 | `instagram_first_comment` | 全部 | | `OAS /upload_photos instagram_first_comment` |
| 发帖额度 | `GET /api/uploadposts/instagram/publishing_limit` | 账号 | Instagram 每 24 小时的发帖用量 | [官网](https://docs.upload-post.com/api/get-instagram-publishing-limit) |

**限制**：Upload-Post 对每个 Instagram 账号每天最多 50 条（[官网](https://docs.upload-post.com/guides/limit-of-uploads)）。

### 4.3 Facebook Page（文本、单图、视频）

| 功能 | 字段 | 适用 | 取值与限制 | 证据 |
|---|---|---|---|---|
| 目标 Page | `facebook_page_id` | 全部 | 只能发到 Page，不能发个人主页。不传时按固定 Page、默认 Page、唯一 Page、第一个 Page 的顺序选 | [官网](https://docs.upload-post.com/api/upload-video#facebook)、[官网](https://docs.upload-post.com/api/upload-photo#facebook) |
| 正文 | `facebook_title`；视频另有 `facebook_description` | 全部 | 帖子最多 63,206 字符 | [官网](https://docs.upload-post.com/resources/character-limits) |
| 形态 | `facebook_media_type` | 图片：`POSTS`、`STORIES`；视频：`REELS`（3 至 90 秒）、`STORIES`（不超过 60 秒）、`VIDEO`（不超过 4 小时） | Reel 超过 90 秒时默认改发为普通视频，可用 `facebook_long_reel=trim` 截短 | [官网](https://docs.upload-post.com/api/upload-video#facebook) |
| 限定受众 | `facebook_targeting` | 文本、图片、Reels、普通视频；不含快拍 | Meta 受众对象，例如国家、地区、城市、语言、年龄 | [官网](https://docs.upload-post.com/api/upload-text#facebook-audience-targeting) |
| 优先推送 | `facebook_feed_targeting` | 同上 | 符合条件的人优先看到，其他人也能看 | 同上 |
| 隐藏帖、草稿 | `facebook_secret`；视频另有 `video_state`（如 `DRAFT`、`PUBLISHED`）、`facebook_unpublished_content_type`（`DRAFT`、`INLINE_CREATED`、`ADS_POST`） | 图片、视频 | | `OAS /upload_photos facebook_secret`；`OAS /upload video_state` |
| AI 标识 | `facebook_is_ai_generated` | **仅 Reels 和视频快拍** | 跨平台的 `is_ai_generated` 不会设置这个字段。普通视频、图片、文本帖没有接口字段，由 Meta 根据媒体里的 C2PA、IPTC 元数据自动标注，或在 App 里手动标注 | [官网](https://docs.upload-post.com/api/upload-video#facebook)；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling)「Platforms without an API-level label」 |
| 品牌合作标识 | `facebook_sponsor_id`（赞助方 Page 编号） | 图片、普通视频、文本；不含 Reels 和快拍 | Page 需要有 Meta 品牌内容工具权限；只传 `paid_partnership` 没有效果 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership) |
| 链接卡片、行动按钮 | `facebook_link_url`、`facebook_call_to_action`；链接轮播 `facebook_child_attachments`、`facebook_multi_share_end_card` | 文本 | 行动按钮必须配链接；链接轮播 2 至 5 个链接，可加结尾卡片 | `OAS /upload_text` |
| 位置 | `facebook_place_id` | 文本、图片、Reels、普通视频 | | 同上 |
| 回溯发布时间 | `facebook_backdated_time`、`facebook_backdated_time_granularity` | 文本 | 把帖子时间显示为过去某个时间，可选显示到年、月、日、时、分 | `OAS /upload_text facebook_backdated_time` |
| 替代文字 | `facebook_alt_text` | 图片 | | `OAS /upload_photos facebook_alt_text` |
| 视频封面 | `facebook_thumbnail`、`thumbnail_url` | 普通视频、Reels | 尽力设置，失败也照常发布 | [官网](https://docs.upload-post.com/api/upload-video#facebook) |
| Reels 合作者 | `facebook_collaborators` | Reels | 每个 Page 每 24 小时最多 10 个邀请 | 同上 |
| 不同时发快拍 | `facebook_no_story` | 图片、视频 | | `OAS /upload_photos facebook_no_story` |
| 首条评论 | `facebook_first_comment` | 全部 | | `OAS /upload_text facebook_first_comment` |

**限制**：每个 Page 每天最多 25 条。图片每张不超过 4 MB（快拍 10 MB）（[官网](https://docs.upload-post.com/guides/limit-of-uploads)、照片格式页 [官网](https://docs.upload-post.com/api/photo-requirements)）。

### 4.4 X（文本、图片、视频）

| 功能 | 字段 | 适用 | 取值与限制 | 证据 |
|---|---|---|---|---|
| 正文 | `x_title` | 全部 | 普通账号 280 字符，Premium 25,000。超长默认自动拆成串推，`x_long_text_as_post=true` 发成一条长帖 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter)、[官网](https://docs.upload-post.com/resources/character-limits) |
| **链接被删除** | 无开关 | 全部 | Upload-Post 会删掉正文、标题、首评里所有会变成可点击链接的网址，原因是 X 对带链接的帖子收费高 13 倍。要保留链接需加购 X Links 每月 19 美元 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter)、[官网](https://docs.upload-post.com/resources/character-limits)；[X Links](https://docs.upload-post.com/guides/x-links-addon) |
| 谁能回复 | `reply_settings` | 全部 | `following` 我关注的人、`mentionedUsers` 被提到的人、`subscribers` 订阅者、`verified` 认证用户 | `OAS /upload_text reply_settings` |
| 仅超级关注者 | `for_super_followers_only` | 全部 | | 同上 |
| 不推送给粉丝 | `nullcast` | 全部 | 用于只作推广的帖子 | 同上 |
| AI 标识 | `made_with_ai`，别名 `is_ai_generated` | **仅图片、视频帖** | | `OAS /upload_photos made_with_ai`；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| 付费合作 | `x_paid_partnership`，或 `paid_partnership` | 全部 | 标在串推第一条 | `OAS /upload_text x_paid_partnership` |
| 投票 | `poll_options`、`poll_duration`、`poll_reply_settings` | 文本 | 2 至 4 个选项，每个最多 25 字符，持续 5 分钟至 7 天 | `OAS /upload_text poll_options` |
| 引用、回复 | `quote_tweet_id`、`reply_to_id`、`exclude_reply_user_ids` | 文本；视频不能引用 | 按量付费档下回复没互动过的作者可能返回 403 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter) |
| 社群 | `community_id`、`share_with_followers` | 全部 | | `OAS /upload_text community_id` |
| 位置 | `geo_place_id` | 全部 | | 同上 |
| 私信入口 | `direct_message_deep_link` | 全部 | 与卡片、引用、投票互斥 | 同上 |
| 图片标记用户、替代文字 | `tagged_user_ids`（最多 10 人）、`x_alt_text` | 图片、视频 | | `OAS /upload_photos tagged_user_ids` |
| 串推里图片分布 | `x_thread_image_layout` | 图片 | | `OAS /upload_photos x_thread_image_layout` |
| 视频字幕、卡片按钮 | `x_subtitles_url`、`x_video_title`、`x_video_cta` 等 | 视频 | | `OAS /upload` |
| 长文章 | `x_article_title`、`x_article_body`、`x_article_cover_media`、`x_article_draft` | 文本 | 需要 X Premium；可设封面、存为 X 草稿 | `OAS /upload_text x_article_title` |
| 长视频切片 | `x_clip_post_id`、`x_clip_start_seconds`、`x_clip_end_seconds` | 文本 | 从自己一条超过 2 分钟的视频帖里切 5 至 60 秒发新帖 | `OAS /upload_text x_clip_post_id` |
| 广告卡片 | `card_uri` | 文本 | 推文卡片或广告卡片，与引用、投票、私信入口互斥 | `OAS /upload_text card_uri` |
| 首条评论 | `x_first_comment` | 全部 | | `OAS /upload_text x_first_comment` |

**限制**：每个 X 账号每天 10 至 30 条（按 Upload-Post 套餐）。另有整个 Upload-Post 账号共用的 X 每日额度：发帖、首评、回复、改帖、转发和各种读取都从这里扣，读取最多用到 80%（[官网](https://docs.upload-post.com/guides/limit-of-uploads)、[官网](https://docs.upload-post.com/guides/x-usage-limits)）。回复、改帖、转发、点赞另有每个 X 账号每天 20 次（免费档）或 200 次（付费档）的上限（`OAS /uploadposts/comments/create` 的说明）。

## 五、所有平台通用的发布字段

| 功能 | 字段 | 说明 | 证据 |
|---|---|---|---|
| 子账号、平台 | `user`、`platform[]` | 必填 | `OAS /upload_text` |
| 异步发布 | `async_upload`、`request_id` | 返回 `request_id`，用状态接口查结果 | `OAS /upload_text request_id` |
| 自有编号 | `external_id` | 只作标签，不防重复 | `OAS /upload_text external_id` |
| 定时发布 | `scheduled_date`、`timezone` | 最多提前 365 天；不能与排队同时用 | `OAS /upload_photos scheduled_date` |
| 排队 | `add_to_queue`、`max_posts_per_slot` | 放进下一个空档 | 同上 |
| 首条评论 | `first_comment`，各平台有专用字段 | 失败不影响发帖 | [官网](https://docs.upload-post.com/api/upload-video#platform-specific-first-comments) |
| AI 标识 | `is_ai_generated` | 映射到 TikTok、Instagram、X；**Facebook 不生效** | [AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| 商业合作 | `paid_partnership` | 映射到 TikTok、X；Facebook 还要赞助方编号；Instagram 只返回警告 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership) |
| 通用链接 | `link_url` | Facebook 生成链接卡片；X 会删除链接 | `OAS /upload_text link_url` |

## 六、发出后的管理接口

✅ 文档写明支持，❌ 文档写明不支持，— 文档未列出该平台。

| 功能 | 接口 | Facebook | Instagram | TikTok | X |
|---|---|---|---|---|---|
| 查发布结果 | `GET /api/uploadposts/status` | ✅ | ✅ | ✅ | ✅ |
| 失败重试（不重传素材） | `POST /api/uploadposts/posts/retry` | ✅ | ✅ | ✅ | ✅ |
| 改已发帖子 | `POST /api/uploadposts/posts/edit` | ✅ 正文 | ❌ | ❌ | ✅ 正文 |
| 从平台删除 | `POST /api/uploadposts/posts/unpublish` | ✅ | ❌（参数枚举里没有） | ❌ | ✅ |
| 转发 | `POST /api/uploadposts/posts/repost` | — | — | — | ✅ |
| 读评论 | `GET /api/uploadposts/comments` | ✅ | ✅ | ✅ 需重新授权 | ✅ 经提及接口 |
| 发评论、回复 | `POST /api/uploadposts/comments/create` | ✅ | ✅ 仅回复和自己帖子下的评论 | ✅ 需重新授权 | ✅ 链接会被删 |
| 公开回复评论 | `POST /api/uploadposts/comments/public-reply` | 文档未写平台范围 | 同左 | 同左 | 同左 |
| 评论私信回复 | `POST /api/uploadposts/comments/reply` | — | ✅ 7 天内的评论 | — | — |
| 删除评论 | `/api/uploadposts/comments/delete` | ✅ | ✅ | ✅ 只能删自己写的 | ✅ 只能删自己的回复 |
| 隐藏、点赞、置顶评论 | `POST /api/uploadposts/comments/action` | ✅ | ✅ | ✅ | ✅ 点赞；隐藏需重新授权 |
| 帖子数据 | `GET /api/uploadposts/post-analytics`（每 5 分钟 100 次） | ✅ | ✅ | ✅ | ✅ 只限自己的帖子 |
| Page 深度数据 | `GET /api/uploadposts/facebook/insights` | ✅ | — | — | — |
| 最近帖子列表 | `GET /api/uploadposts/media` | ✅ | ✅ | ✅ | ✅ |
| 私信 | `POST /api/uploadposts/dms/send` | ✅ Messenger，12-11 前授权的需重连 | ✅ | — | — |
| X 提及、搜索、数据 | `GET /api/uploadposts/x/mentions`、`/x/read/{kind}` | — | — | — | ✅ 按量计费 |

接口范围取自上述 OpenAPI。另见[私信说明](https://docs.upload-post.com/api/direct-messages)。

## 七、项目接入与待核对项

[发布策略](../../apps/server/src/channels/publishing/publish-batch-policy.ts)与[本地限制](../../apps/server/src/channels/publishing/publish-platform-contracts.ts)决定请求能否提交。选项和提示见[内容发布](../../apps/web/src/views/channels/publishing.vue)，发布形态由 `CHANNEL_PUBLISH_FORMS` 等配置控制，实际载荷见各平台执行器。

- [TikTok](../../apps/server/src/channels/publishing/tiktok-publish.execution.ts) 的图片和视频都要求选可见范围。界面按当前账号加载档位，失败可刷新。图片可携带商业披露，合拍与拼接仅随视频提交。图片标识仍需在平台核实。
- [Instagram](../../apps/server/src/channels/publishing/instagram-publish.execution.ts) 的 Reel 可关闭同步主页。确认界面提醒 AI 标识发布后不能修改。若标错，删除需在平台操作。
- [Facebook](../../apps/server/src/channels/publishing/facebook-publish.execution.ts) 已接入国家受众与赞助方设置，普通 Page 视频不适用 Reels 的 AI 字段。
- [X](../../apps/server/src/channels/publishing/x-publish.execution.ts) 已接入回复范围、媒体 AI 标识及合作披露。链接默认受本地策略拦截。即使本地准入，仍需检查套餐与发布后的实际链接。
- [发布记录](../../apps/web/src/views/channels/publishing-history.vue)区分远程删除和用户确认手动删除。有公开结果链接时才提供原帖入口。远端结果与额度影响见[测试账号验收](../product/content-distribution-requirements.md#36-开发前实测只用测试账号)。

## 八、文档自相矛盾、需要实测的地方

| 编号 | 矛盾 | 出处 |
|---|---|---|
| C1 | TikTok 图片帖的 AI 标识：OpenAPI 和图片接口页写 `tiktok_is_ai_generated`（别名 `is_ai_generated`、`is_aigc`）可用；AI 标识指南的表格只写「TikTok 视频，直接发布」 | `OAS /upload_photos tiktok_is_ai_generated` 对照 [AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| C2 | TikTok 视频不传可见范围：OpenAPI 写默认 `PUBLIC_TO_EVERYONE`；视频页写「不传则用账号自己的默认值」 | `OAS /upload privacy_level` 对照[官网](https://docs.upload-post.com/api/upload-video#tiktok) |
| C3 | TikTok 首条评论：视频页写支持；OpenAPI 的 `first_comment` 说明列出的平台里没有 TikTok | [官网](https://docs.upload-post.com/api/upload-video#platform-specific-first-comments) 对照 `OAS /upload first_comment` |
| C4 | Instagram AI 标识范围：图片页写「单图、图片快拍、轮播」，视频页写「Reels 和视频快拍」，OpenAPI 只写单图和轮播 | [官网](https://docs.upload-post.com/api/upload-photo#instagram)、[官网](https://docs.upload-post.com/api/upload-video#instagram) 对照 `OAS /upload_photos is_ai_generated` |
| C5 | 删除评论的平台范围：DELETE 写法的枚举包含 X、Threads、Bluesky，POST 写法的枚举不含 | 官方 OpenAPI 中各接口的说明 |

用测试账号逐项记录请求、返回和平台显示结果。
