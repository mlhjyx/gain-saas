# Upload-Post 四平台发布设置与接口参考

> 文档 ID `DOC-TECHNICAL-UPLOAD-POST-PLATFORM-SETTINGS-001`
>
> 生命周期 `REFERENCE` · 按 Upload-Post 官方文档整理，未实测
>
> 更新 2026-12-15（北京时间）

本文整理本项目已接入的 Facebook Page、Instagram、TikTok、X 在 Upload-Post 上能设置什么、对应哪个接口和字段，以及本项目用了哪些。需求见 [内容分发需求清单](../product/content-distribution-requirements.md)。

## 怎么读这份文档

- **依据**：Upload-Post 官方 [OpenAPI](https://docs.upload-post.com/openapi.json) 和[文档全文](https://docs.upload-post.com/llms-full.txt)，2026-12-15 下载，OpenAPI 的 SHA-256 前 16 位为 `c0023ca6fe81511b`。供应商文档会更新，引用前先核对官网当前版本。
- **证据写法**：`OAS /upload 字段名` 指 OpenAPI 里该接口请求体中的这个字段；「官网」链接指向说明该项的官网页面。
- **全是文档说法，没有实测。** 文档互相矛盾的地方列在第八节。
- **「文档未列出」**只表示 Upload-Post 没提供这个字段，不代表平台本身做不到。
- 「本项目」一列按 `main@ee83667` 核对：**已用**指代码已发送这个字段，**未用**指没有发送。

三个发布接口：

| 接口 | 用途 | 官网页面 |
|---|---|---|
| `POST /api/upload_text` | 纯文本帖 | https://docs.upload-post.com/api/upload-text |
| `POST /api/upload_photos` | 图片帖、轮播 | https://docs.upload-post.com/api/upload-photo |
| `POST /api/upload` | 视频帖 | https://docs.upload-post.com/api/upload-video |

## 一、结论

1. **发帖设置共 17 类，不只可见范围、评论、AI 标识和商业合作四类**，还有发布形态、草稿与隐藏、首条评论、链接与按钮、封面、音乐、位置、标记用户与合作者、替代文字与字幕、投票等特殊帖子、定时发布、试播与广告用途，见第二节。本项目接了其中 6 类的一部分。**各平台能设置的项目差别很大。** 能设可见范围的只有 TikTok（四档）和 Facebook（按地区等条件限定受众、隐藏帖）。能关闭评论的只有 TikTok。X 能限定谁可以回复。Instagram 在文档里没有可见范围和关闭评论的字段。
2. **AI 标识四个平台都有，但字段和适用形态各不相同。** 跨平台的 `is_ai_generated` 到 Facebook 不生效，要单独发 `facebook_is_ai_generated`，而且只对 Reels 和视频快拍有效。本项目的 Facebook 视频用的是普通 Page 视频（`VIDEO`），通过接口打不上 AI 标识。
3. **商业合作标识**：TikTok、X、Facebook 有，Instagram 通过 Upload-Post 打不上（它用 Instagram Login 接入，没有这个字段）。
4. **本项目目前只用了一小部分。** TikTok 用得最全：可见范围、关闭评论、合拍、拼接、AI 标识、商业披露。Instagram 用了 AI 标识和「Reel 同步到主页」。Facebook 和 X 除正文外没有任何可选设置。
5. **发现 4 处与文档不一致**，详见第七节：
   - TikTok 图片帖不传可见范围时，默认公开。私密账号没有「公开」这一档，发布会失败。
   - TikTok 图片帖的商业披露被本项目挡掉了，但文档写明图片帖也支持。
   - 本项目给 TikTok 图片帖发了合拍、拼接开关，这两个字段只在视频接口里有。
   - 发 X 帖子时，正文里的链接会被 Upload-Post 删掉，本项目界面没有提示。

## 二、全部功能类别总览

四个平台在发帖时可设置的项目共 17 类（不含第六节的发后管理）。下表 ✅ 表示文档写明有，— 表示文档未列出。「本项目」列：**已接**表示代码已发送；**部分**表示只接了其中一部分字段；**未接**表示没有发送。字段明细见第四节。

| # | 类别 | 包含什么 | Facebook | Instagram | TikTok | X | 本项目 |
|---|---|---|---|---|---|---|---|
| 1 | 平台专用正文 | 各平台单独文案；X 超长自动拆串推或发长帖 | ✅ | ✅ | ✅ 图片帖另有描述 | ✅ | 已接（界面可按平台勾选单独编辑正文） |
| 2 | 发布形态 | 帖子、快拍、Reels、普通视频、轮播 | ✅ 帖子、快拍、Reels、普通视频 | ✅ 图片、快拍、Reels、轮播 | ✅ 图片帖、视频 | ✅ 文本、图片、视频 | 部分（单图或单视频，无快拍、轮播、FB Reels） |
| 3 | 可见范围与受众 | 四档可见、按国家等限定受众、仅超级关注者 | ✅ 限定受众 | — | ✅ 四档 | ✅ 仅超级关注者 | 部分（仅 TikTok） |
| 4 | 互动控制 | 关评论、限定谁能回复、关合拍和拼接 | — | — | ✅ | ✅ 限定回复 | 部分（仅 TikTok） |
| 5 | AI 标识 | 标注 AI 生成内容 | ✅ 仅 Reels、视频快拍 | ✅ | ✅ | ✅ 仅媒体帖 | 部分（Instagram、TikTok） |
| 6 | 商业合作或推广披露 | 付费合作、推广自有业务 | ✅ 需赞助方 Page | — | ✅ | ✅ | 部分（TikTok 视频） |
| 7 | 草稿与隐藏 | 存草稿、隐藏帖、不推给粉丝 | ✅ | — | ✅ 草稿箱 | ✅ 仅推广用 | 未接 |
| 8 | 首条评论 | 发帖后自动发第一条评论，常用来放链接 | ✅ | ✅ | ✅ 需重新授权 | ✅ | 未接 |
| 9 | 链接与行动按钮 | 链接卡片、行动按钮、链接轮播；X 私信入口、视频按钮 | ✅ | — | — | ✅（正文链接会被删） | 未接 |
| 10 | 封面与缩略图 | 自定义封面、取帧 | ✅ 视频 | ✅ Reels | ✅ | ✅ 视频预览图 | 未接 |
| 11 | 音乐与音频 | 曲库配乐、自动配乐、音量混合、音频命名 | — | ✅ 仅改名 | ✅ | — | 未接 |
| 12 | 位置标记 | 给帖子打地点 | ✅ | ✅ | ✅ | ✅ | 未接 |
| 13 | 标记用户与合作者 | @用户、联名发布 | ✅ Reels 合作者 | ✅ 合作者、标记 | — | ✅ 图片标记 | 未接 |
| 14 | 无障碍 | 图片替代文字、视频字幕 | ✅ 替代文字 | ✅ 替代文字 | — | ✅ 替代文字、字幕 | 未接 |
| 15 | 特殊帖子类型 | 投票、引用、回复、社群、长文章、长视频切片 | — | — | — | ✅ | 未接 |
| 16 | 发布时间 | 定时、排队、回溯显示时间 | ✅ 含回溯 | ✅ | ✅ | ✅ | 未接 |
| 17 | 测试与广告用途 | 试播 Reels、仅广告视频、广告卡片、TikTok One 达人合作链接 | — | ✅ 试播 Reels | ✅ | ✅ | 未接 |

发帖前还有几个**查询接口**，用来决定界面上该给用户哪些选项：TikTok 账号可用的可见档位与能力（`/tiktok/settings`、`/users` 的 `capabilities`，本项目已接）、TikTok 曲库与地点搜索、Instagram 当天剩余发帖额度、Facebook 可发布的 Page 列表（本项目授权时已接）。

## 三、可见范围、评论和互动控制（总表）

这是用户最常问的「仅我可见、仅粉丝可见、不让评论」一类设置。

| 设置 | Facebook Page | Instagram | TikTok | X |
|---|---|---|---|---|
| 公开、好友、仅粉丝、仅自己 | 文档未列出这种分档 | 文档未列出 | `privacy_level`：`PUBLIC_TO_EVERYONE` 公开、`MUTUAL_FOLLOW_FRIENDS` 互关好友、`FOLLOWER_OF_CREATOR` 粉丝、`SELF_ONLY` 仅自己。每个账号能用哪几档由 TikTok 决定 | 文档未列出 |
| 只给部分人看 | `facebook_targeting`：只有符合条件的人能看到，例如只给英国和美国 | 文档未列出 | 同上 | `for_super_followers_only`：仅超级关注者 |
| 优先推给部分人 | `facebook_feed_targeting`：符合条件的人优先看到，其他人也能看 | 试播 Reels `share_mode`：先给非粉丝看，表现好再推给粉丝 | 无 | 无 |
| 不公开、存草稿 | `facebook_secret`：隐藏的照片或视频；视频 `video_state=DRAFT` 或 `facebook_unpublished_content_type` | 无 | `post_mode=MEDIA_UPLOAD`：发到 TikTok 草稿箱 | `nullcast`：不推送给粉丝，仅用于推广帖 |
| 关闭评论 | 文档未列出 | 文档未列出 | `disable_comment`。账号已全局关闭评论时，传 `false` 也打不开 | 不能关，只能限定谁能回复：`reply_settings` = `following` 我关注的人、`mentionedUsers` 被提到的人、`subscribers` 订阅者、`verified` 认证用户 |
| 关闭合拍、拼接 | 不适用 | 不适用 | `disable_duet`、`disable_stitch`（仅视频） | 不适用 |
| 发帖时不同时发快拍 | `facebook_no_story` | 不适用 | 不适用 | 不适用 |

证据：
- TikTok：`OAS /upload privacy_level、disable_comment、disable_duet、disable_stitch、post_mode`；[官网](https://docs.upload-post.com/api/upload-video#tiktok)；账号可用档位见 [Get TikTok Publishing Settings](https://docs.upload-post.com/api/get-tiktok-settings)（[官网](https://docs.upload-post.com/api/get-tiktok-settings)，`comment_disabled` 等字段的说明在同页）。
- Facebook：`OAS /upload_photos facebook_targeting、facebook_feed_targeting、facebook_secret、facebook_no_story`；受众说明见[官网](https://docs.upload-post.com/api/upload-text#facebook-audience-targeting)「Facebook audience targeting」。
- Instagram 试播 Reels：[官网](https://docs.upload-post.com/api/upload-video#instagram)「Trial Reels (share_mode)」，要求公开账号且粉丝至少 1,000。
- X：`OAS /upload_text reply_settings、for_super_followers_only、nullcast`；[官网](https://docs.upload-post.com/api/upload-video#x-twitter)。

## 四、按平台逐项清单

### 4.1 TikTok（图片帖、视频）

本项目默认开放 `tiktok_images`（单图），`tiktok_video` 需要用环境变量 `CHANNEL_PUBLISH_FORMS` 打开。

| 功能 | 字段 | 适用 | 取值与限制 | 本项目 | 证据 |
|---|---|---|---|---|---|
| 正文 | `tiktok_title` | 图片、视频 | 视频最多 2,200 字符；图片帖标题最多 90 字符 | 已用 | [官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok)；字数见[官网](https://docs.upload-post.com/resources/character-limits) |
| 图片帖描述 | `tiktok_description` | 图片 | 最多 4,000 字符。有标题时，通用 `description` 不会传给 TikTok | 未用 | `OAS /upload_photos tiktok_description` |
| 发布方式 | `post_mode` | 图片、视频 | `DIRECT_POST` 直接发布；`MEDIA_UPLOAD` 进草稿箱。视频草稿不带正文 | 已用，固定直接发布 | [官网](https://docs.upload-post.com/api/upload-video#tiktok) |
| 可见范围 | `privacy_level` | 图片、视频 | 四档。视频不传则用账号默认；图片不传则 Upload-Post 发「公开」。私密账号没有「公开」，选了会报 `tiktok_privacy_unavailable` | 已用：视频必须选；图片不选时默认公开 | [官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok) |
| 可用档位查询 | `GET /api/uploadposts/tiktok/settings` | 账号 | 返回 `privacy_level_options`、最长视频秒数，以及评论、合拍、拼接是否已在账号层关闭 | 已用 | [官网](https://docs.upload-post.com/api/get-tiktok-settings) |
| 关闭评论 | `disable_comment` | 图片、视频 | 布尔 | 已用 | `OAS /upload_photos`、`/upload` |
| 关闭合拍、拼接 | `disable_duet`、`disable_stitch` | 仅视频 | 布尔 | 已用（图片帖也发了，见第七节） | `OAS /upload` |
| AI 标识 | `is_aigc`，别名 `tiktok_is_ai_generated`、`is_ai_generated` | 视频；图片待核 | 视频显示「创作者标注为 AI 生成」。仅直接发布有效 | 已用：视频发 `is_aigc`，图片发 `is_ai_generated` | [官网](https://docs.upload-post.com/api/upload-video#tiktok)；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling)；`OAS /upload_photos tiktok_is_ai_generated` |
| 推广自有业务 | `brand_organic_toggle`，或 `disclose_commercial` 加 `your_brand` | 图片、视频 | 显示「推广内容」 | 视频已用；图片被本项目禁止 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership)；`OAS /upload_photos brand_organic_toggle` |
| 第三方品牌合作 | `brand_content_toggle`，或 `disclose_commercial` 加 `branded_content`，或跨平台 `paid_partnership` | 图片、视频 | 显示「付费合作」。不能与「仅自己」同时用：新字段直接拒绝，旧字段会被改成公开发布。草稿不带这个标识 | 视频已用并已拦截「仅自己」；图片被本项目禁止 | 同上 |
| 仅用于广告 | `tiktok_is_ads_only` | 视频 | 布尔 | 未用 | `OAS /upload tiktok_is_ads_only` |
| 达人合作链接 | `tiktok_tto_invite_link` | 视频 | TikTok One 邀请链接，必须同时开启第三方品牌合作 | 未用 | `OAS /upload tiktok_tto_invite_link` |
| 封面 | `cover_timestamp`、`tiktok_cover_image_url`、`tiktok_cover_image`；图片用 `photo_cover_index` | 视频；图片 | 自定义封面需账号有 `cover_image` 能力 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#tiktok) |
| 音乐 | `tiktok_music_id` 等；图片可用 `auto_add_music` | 视频、图片 | 需账号有 `music` 能力；音量和截取只对视频有效 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok) |
| 位置 | `tiktok_location_id` 加 `tiktok_location_name` | 图片、视频 | 需账号有 `location` 能力 | 未用 | 同上 |
| 首条评论 | `first_comment`、`tiktok_first_comment` | 图片、视频 | 需重新授权过的账号（`comments` 能力）；失败不影响发帖，只返回警告 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#platform-specific-first-comments) |
| 日活上限兜底 | `disable_inbox_fallback` | 图片、视频 | 旧授权账号触发日活上限时，默认改发到草稿箱，传 `true` 则直接报错。草稿箱内容不能通过接口删除 | 已用，固定 `true` | [日活上限指南](https://docs.upload-post.com/guides/reached-active-user-cap-error) |

**账号能力**：`GET /api/uploadposts/users` 返回 TikTok 账号的 `capabilities`，包括 `music`、`location`、`cover_image`、`cover_timestamp`、`draft`、`photo_privacy`、`video_privacy`、`profile_analytics`、`comments`、`trend_search`。没有对应能力时字段会被忽略并返回警告，发帖不会失败。`comments` 和 `trend_search` 只有重新授权过的账号才有（[官网](https://docs.upload-post.com/api/user-profiles#account-capabilities)）。

**限制**：每个 TikTok 账号每分钟 6 条、每天 15 条。视频 3 至 600 秒，不超过 3 GB。图片帖最多 35 张，每张不超过 20 MB（[官网](https://docs.upload-post.com/api/upload-video#tiktok)、[官网](https://docs.upload-post.com/api/upload-photo#tiktok)、[官网](https://docs.upload-post.com/guides/limit-of-uploads)）。

### 4.2 Instagram（单图、Reels）

本项目的 `instagram_image`（单图）和 `instagram_reel` 都需要用环境变量 `CHANNEL_PUBLISH_FORMS` 打开，默认不开放。

| 功能 | 字段 | 适用 | 取值与限制 | 本项目 | 证据 |
|---|---|---|---|---|---|
| 正文 | `instagram_description` 优先，其次 `instagram_title`、`description`、`title` | 全部 | 最多 2,200 字符；标题和描述不会合并 | 已用 | [官网](https://docs.upload-post.com/api/upload-video#instagram)「Instagram caption」；字数见[官网](https://docs.upload-post.com/resources/character-limits) |
| 形态 | `media_type` | 图片：`IMAGE`、`STORIES`；视频：`REELS`、`STORIES` | 图片和视频混发时自动成为轮播 | 已用（`IMAGE`、`REELS`） | `OAS /upload_photos media_type`、`/upload media_type` |
| Reel 同步到主页 | `share_to_feed` | Reels | 默认 `true` | 已用 | `OAS /upload share_to_feed` |
| 试播 Reels | `share_mode` | Reels | `CUSTOM` 普通；`TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED` 先给非粉丝看，72 小时内表现好自动推给粉丝；`TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS` 只给非粉丝看。需公开账号且粉丝至少 1,000，不能加合作者 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#instagram) |
| AI 标识 | `is_ai_generated` | 单图、轮播、Reels、快拍 | 账号名下显示「AI 信息」。**发布后不能添加或去掉** | 已用 | `OAS /upload_photos is_ai_generated`；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| 商业合作标识 | 无 | 全部 | Upload-Post 用 Instagram Login 接入，这个接入方式没有该字段，只能在 App 里打开。传 `paid_partnership` 只会返回警告 | 不可用 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership)「Networks without a native label」 |
| 合作者 | `collaborators` | 图片、Reels | 逗号分隔的用户名 | 未用 | `OAS /upload collaborators` |
| 标记用户 | `user_tags` | 图片、Reels | 图片必须带坐标，否则会被 Instagram 静默丢弃 | 未用 | [官网](https://docs.upload-post.com/api/upload-photo#instagram) |
| 位置 | `location_id` | 图片、Reels | 必须是数字编号 | 未用 | 同上 |
| 封面 | `cover_url`、`cover_image`、`thumb_offset` | Reels | 封面不超过 8 MB | 未用 | [官网](https://docs.upload-post.com/api/upload-video#instagram) |
| 音频命名 | `audio_name` | Reels | 只能给自带音频改名，不能选曲库音乐 | 未用 | 同上 |
| 替代文字 | `instagram_alt_text` | 图片 | 每张最多 1,000 字符 | 未用 | `OAS /upload_photos instagram_alt_text` |
| 首条评论 | `instagram_first_comment` | 全部 | | 未用 | `OAS /upload_photos instagram_first_comment` |
| 发帖额度 | `GET /api/uploadposts/instagram/publishing_limit` | 账号 | Instagram 每 24 小时的发帖用量 | 未用 | [官网](https://docs.upload-post.com/api/get-instagram-publishing-limit) |

**限制**：Upload-Post 对每个 Instagram 账号每天最多 50 条（[官网](https://docs.upload-post.com/guides/limit-of-uploads)）。

### 4.3 Facebook Page（文本、单图、视频）

本项目开放 `facebook_text`、`facebook_images`（单图），`facebook_video` 需要用环境变量打开，视频用普通 Page 视频（`facebook_media_type=VIDEO`）。

| 功能 | 字段 | 适用 | 取值与限制 | 本项目 | 证据 |
|---|---|---|---|---|---|
| 目标 Page | `facebook_page_id` | 全部 | 只能发到 Page，不能发个人主页。不传时按固定 Page、默认 Page、唯一 Page、第一个 Page 的顺序选 | 已用 | [官网](https://docs.upload-post.com/api/upload-video#facebook)、[官网](https://docs.upload-post.com/api/upload-photo#facebook) |
| 正文 | `facebook_title`；视频另有 `facebook_description` | 全部 | 帖子最多 63,206 字符 | 已用 | [官网](https://docs.upload-post.com/resources/character-limits) |
| 形态 | `facebook_media_type` | 图片：`POSTS`、`STORIES`；视频：`REELS`（3 至 90 秒）、`STORIES`（不超过 60 秒）、`VIDEO`（不超过 4 小时） | Reel 超过 90 秒时默认改发为普通视频，可用 `facebook_long_reel=trim` 截短 | 已用（`POSTS`、`VIDEO`） | [官网](https://docs.upload-post.com/api/upload-video#facebook) |
| 限定受众 | `facebook_targeting` | 文本、图片、Reels、普通视频；不含快拍 | Meta 受众对象，例如国家、地区、城市、语言、年龄 | 未用 | [官网](https://docs.upload-post.com/api/upload-text#facebook-audience-targeting) |
| 优先推送 | `facebook_feed_targeting` | 同上 | 符合条件的人优先看到，其他人也能看 | 未用 | 同上 |
| 隐藏帖、草稿 | `facebook_secret`；视频另有 `video_state`、`facebook_unpublished_content_type`（`DRAFT`、`INLINE_CREATED`、`ADS_POST`） | 图片、视频 | | 未用；视频固定发 `PUBLISHED` | `OAS /upload_photos facebook_secret`；`OAS /upload video_state` |
| AI 标识 | `facebook_is_ai_generated` | **仅 Reels 和视频快拍** | 跨平台的 `is_ai_generated` 不会设置这个字段。普通视频、图片、文本帖没有接口字段，由 Meta 根据媒体里的 C2PA、IPTC 元数据自动标注，或在 App 里手动标注 | 未用；本项目视频是普通视频，用不了 | [官网](https://docs.upload-post.com/api/upload-video#facebook)；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling)「Platforms without an API-level label」 |
| 品牌合作标识 | `facebook_sponsor_id`（赞助方 Page 编号） | 图片、普通视频、文本；不含 Reels 和快拍 | Page 需要有 Meta 品牌内容工具权限；只传 `paid_partnership` 没有效果 | 未用 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership) |
| 链接卡片、行动按钮 | `facebook_link_url`、`facebook_call_to_action`；链接轮播 `facebook_child_attachments`、`facebook_multi_share_end_card` | 文本 | 行动按钮必须配链接；链接轮播 2 至 5 个链接，可加结尾卡片 | 未用 | `OAS /upload_text` |
| 位置 | `facebook_place_id` | 文本、图片、Reels、普通视频 | | 未用 | 同上 |
| 回溯发布时间 | `facebook_backdated_time`、`facebook_backdated_time_granularity` | 文本 | 把帖子时间显示为过去某个时间，可选显示到年、月、日、时、分 | 未用 | `OAS /upload_text facebook_backdated_time` |
| 替代文字 | `facebook_alt_text` | 图片 | | 未用 | `OAS /upload_photos facebook_alt_text` |
| 视频封面 | `facebook_thumbnail`、`thumbnail_url` | 普通视频、Reels | 尽力设置，失败也照常发布 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#facebook) |
| Reels 合作者 | `facebook_collaborators` | Reels | 每个 Page 每 24 小时最多 10 个邀请 | 未用 | 同上 |
| 不同时发快拍 | `facebook_no_story` | 图片、视频 | | 未用 | `OAS /upload_photos facebook_no_story` |
| 首条评论 | `facebook_first_comment` | 全部 | | 未用 | `OAS /upload_text facebook_first_comment` |

**限制**：每个 Page 每天最多 25 条。图片每张不超过 4 MB（快拍 10 MB）（[官网](https://docs.upload-post.com/guides/limit-of-uploads)、照片格式页 [官网](https://docs.upload-post.com/api/photo-requirements)）。

### 4.4 X（文本、图片、视频）

本项目默认开放 `x_text`，`x_images`（最多 4 张）和 `x_video` 需要用环境变量打开。

| 功能 | 字段 | 适用 | 取值与限制 | 本项目 | 证据 |
|---|---|---|---|---|---|
| 正文 | `x_title` | 全部 | 普通账号 280 字符，Premium 25,000。超长默认自动拆成串推，`x_long_text_as_post=true` 发成一条长帖 | 已用正文；长帖开关未用 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter)、[官网](https://docs.upload-post.com/resources/character-limits) |
| **链接被删除** | 无开关 | 全部 | Upload-Post 会删掉正文、标题、首评里所有会变成可点击链接的网址，原因是 X 对带链接的帖子收费高 13 倍。要保留链接需加购 X Links 每月 19 美元 | 本项目没有提示用户 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter)、[官网](https://docs.upload-post.com/resources/character-limits)；[X Links](https://docs.upload-post.com/guides/x-links-addon)（[官网](https://docs.upload-post.com/guides/x-links-addon)） |
| 谁能回复 | `reply_settings` | 全部 | `following`、`mentionedUsers`、`subscribers`、`verified` | 未用 | `OAS /upload_text reply_settings` |
| 仅超级关注者 | `for_super_followers_only` | 全部 | | 未用 | 同上 |
| 不推送给粉丝 | `nullcast` | 全部 | 用于只作推广的帖子 | 未用 | 同上 |
| AI 标识 | `made_with_ai`，别名 `is_ai_generated` | **仅图片、视频帖** | | 未用 | `OAS /upload_photos made_with_ai`；[AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| 付费合作 | `x_paid_partnership`，或 `paid_partnership` | 全部 | 标在串推第一条 | 未用 | `OAS /upload_text x_paid_partnership` |
| 投票 | `poll_options`、`poll_duration`、`poll_reply_settings` | 文本 | 2 至 4 个选项，每个最多 25 字符，持续 5 分钟至 7 天 | 未用 | `OAS /upload_text poll_options` |
| 引用、回复 | `quote_tweet_id`、`reply_to_id`、`exclude_reply_user_ids` | 文本；视频不能引用 | 按量付费档下回复没互动过的作者可能返回 403 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter) |
| 社群 | `community_id`、`share_with_followers` | 全部 | | 未用 | `OAS /upload_text community_id` |
| 位置 | `geo_place_id` | 全部 | | 未用 | 同上 |
| 私信入口 | `direct_message_deep_link` | 全部 | 与卡片、引用、投票互斥 | 未用 | 同上 |
| 图片标记用户、替代文字 | `tagged_user_ids`（最多 10 人）、`x_alt_text` | 图片、视频 | | 未用 | `OAS /upload_photos tagged_user_ids` |
| 串推里图片分布 | `x_thread_image_layout` | 图片 | | 未用 | `OAS /upload_photos x_thread_image_layout` |
| 视频字幕、卡片按钮 | `x_subtitles_url`、`x_video_title`、`x_video_cta` 等 | 视频 | | 未用 | `OAS /upload` |
| 长文章 | `x_article_title`、`x_article_body`、`x_article_cover_media`、`x_article_draft` | 文本 | 需要 X Premium；可设封面、存为 X 草稿 | 未用 | `OAS /upload_text x_article_title` |
| 长视频切片 | `x_clip_post_id`、`x_clip_start_seconds`、`x_clip_end_seconds` | 文本 | 从自己一条超过 2 分钟的视频帖里切 5 至 60 秒发新帖 | 未用 | `OAS /upload_text x_clip_post_id` |
| 广告卡片 | `card_uri` | 文本 | 推文卡片或广告卡片，与引用、投票、私信入口互斥 | 未用 | `OAS /upload_text card_uri` |
| 首条评论 | `x_first_comment` | 全部 | | 未用 | `OAS /upload_text x_first_comment` |

**限制**：每个 X 账号每天 10 至 30 条（按 Upload-Post 套餐）。另有整个 Upload-Post 账号共用的 X 每日额度：发帖、首评、回复、改帖、转发和各种读取都从这里扣，读取最多用到 80%（[官网](https://docs.upload-post.com/guides/limit-of-uploads)、[官网](https://docs.upload-post.com/guides/x-usage-limits)）。回复、改帖、转发、点赞另有每个 X 账号每天 20 次（免费档）或 200 次（付费档）的上限（`OAS /uploadposts/comments/create` 的说明）。

## 五、所有平台通用的发布字段

| 功能 | 字段 | 说明 | 本项目 | 证据 |
|---|---|---|---|---|
| 子账号、平台 | `user`、`platform[]` | 必填 | 已用 | `OAS /upload_text` |
| 异步发布 | `async_upload`、`request_id` | 返回 `request_id`，用状态接口查结果 | 已用 | `OAS /upload_text request_id` |
| 自有编号 | `external_id` | 只作标签，不防重复 | 未用 | `OAS /upload_text external_id` |
| 定时发布 | `scheduled_date`、`timezone` | 最多提前 365 天；不能与排队同时用 | 未用 | `OAS /upload_photos scheduled_date` |
| 排队 | `add_to_queue`、`max_posts_per_slot` | 放进下一个空档 | 未用 | 同上 |
| 首条评论 | `first_comment`，各平台有专用字段 | 失败不影响发帖 | 未用 | [官网](https://docs.upload-post.com/api/upload-video#platform-specific-first-comments) |
| AI 标识 | `is_ai_generated` | 映射到 TikTok、Instagram、X；**Facebook 不生效** | Instagram、TikTok 已用 | [AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| 商业合作 | `paid_partnership` | 映射到 TikTok、X；Facebook 还要赞助方编号；Instagram 只返回警告 | 未用 | [商业合作指南](https://docs.upload-post.com/guides/paid-partnership) |
| 通用链接 | `link_url` | Facebook 生成链接卡片；X 会删除链接 | 未用 | `OAS /upload_text link_url` |

## 六、发出后的管理接口

✅ 文档写明支持，❌ 文档写明不支持，— 文档未列出该平台。

| 功能 | 接口 | Facebook | Instagram | TikTok | X | 本项目 |
|---|---|---|---|---|---|---|
| 查发布结果 | `GET /api/uploadposts/status` | ✅ | ✅ | ✅ | ✅ | 已用 |
| 失败重试（不重传素材） | `POST /api/uploadposts/posts/retry` | ✅ | ✅ | ✅ | ✅ | 未用 |
| 改已发帖子 | `POST /api/uploadposts/posts/edit` | ✅ 正文 | ❌ | ❌ | ✅ 正文 | 未用 |
| 从平台删除 | `POST /api/uploadposts/posts/unpublish` | ✅ | ❌（参数枚举里没有） | ❌ | ✅ | 未用，第一批 R3 |
| 转发 | `POST /api/uploadposts/posts/repost` | — | — | — | ✅ | 未用 |
| 读评论 | `GET /api/uploadposts/comments` | ✅ | ✅ | ✅ 需重新授权 | ✅ 经提及接口 | 已用 |
| 发评论、回复 | `POST /api/uploadposts/comments/create` | ✅ | ✅ 仅回复和自己帖子下的评论 | ✅ 需重新授权 | ✅ 链接会被删 | 已用 |
| 公开回复评论 | `POST /api/uploadposts/comments/public-reply` | 文档未写平台范围 | 同左 | 同左 | 同左 | 未用 |
| 评论私信回复 | `POST /api/uploadposts/comments/reply` | — | ✅ 7 天内的评论 | — | — | 已用 |
| 删除评论 | `/api/uploadposts/comments/delete` | ✅ | ✅ | ✅ 只能删自己写的 | ✅ 只能删自己的回复 | 已用（仅管理员） |
| 隐藏、点赞、置顶评论 | `POST /api/uploadposts/comments/action` | ✅ | ✅ | ✅ | ✅ 点赞；隐藏需重新授权 | 已用 |
| 帖子数据 | `GET /api/uploadposts/post-analytics`（每 5 分钟 100 次） | ✅ | ✅ | ✅ | ✅ 只限自己的帖子 | 已用 |
| Page 深度数据 | `GET /api/uploadposts/facebook/insights` | ✅ | — | — | — | 已用 |
| 最近帖子列表 | `GET /api/uploadposts/media` | ✅ | ✅ | ✅ | ✅ | 未核 |
| 私信 | `POST /api/uploadposts/dms/send` | ✅ Messenger，12-11 前授权的需重连 | ✅ | — | — | 未用 |
| X 提及、搜索、数据 | `GET /api/uploadposts/x/mentions`、`/x/read/{kind}` | — | — | — | ✅ 按量计费 | 已用 |

证据：官方 OpenAPI 中各接口的说明 逐条收录了以上接口的官方说明和参数。私信平台见[官网](https://docs.upload-post.com/api/direct-messages)。

## 七、本项目与文档不一致的地方

| 编号 | 现象 | 文档依据 | 影响 | 建议 |
|---|---|---|---|---|
| D1 | TikTok 图片帖请求里没有可见范围时，服务端补成「公开」（`publish-batch-policy.ts` 第 531 行附近）。界面是否总会带上这个值，未核对 | 图片帖必须有可见范围；私密账号没有「公开」，会报 `tiktok_privacy_unavailable`（[官网](https://docs.upload-post.com/api/upload-photo#tiktok)） | 私密账号发图片失败 | 图片帖和视频一样要求用户选择，选项只给 `privacy_level_options` 里有的 |
| D2 | 本项目禁止 TikTok 图片帖做商业披露（「TikTok 商业内容披露仅用于视频发布」） | 商业合作指南写明 TikTok「视频和图片，直接发布」都支持；`OAS /upload_photos` 有 `brand_content_toggle`、`brand_organic_toggle` | 推广自家产品的图片帖无法按 TikTok 规定标注 | 实测后放开 |
| D3 | 本项目给 TikTok 图片帖也发了 `disable_duet`、`disable_stitch` | 这两个字段只出现在视频接口 | 预计被忽略，无实际影响 | 图片帖不再发送，界面不显示这两项 |
| D4 | X 帖子里的链接会被 Upload-Post 删除，本项目没有提示 | [官网](https://docs.upload-post.com/api/upload-video#x-twitter)「URLs are stripped from every X post」 | 业务员以为带了询盘链接，实际没有 | 选了 X 且正文有链接时提示；或评估加购 X Links |

另外两点不算不一致，但需要知道：
- Facebook 视频本项目用普通 Page 视频，接口打不上 AI 标识。要标 AI，得改用 Reels（3 至 90 秒）。
- Instagram 的 AI 标识发布后改不了，发错只能删帖重发，而 Instagram 不能通过接口删帖。

## 八、文档自相矛盾、需要实测的地方

| 编号 | 矛盾 | 出处 |
|---|---|---|
| C1 | TikTok 图片帖的 AI 标识：OpenAPI 和图片接口页写 `tiktok_is_ai_generated`（别名 `is_ai_generated`、`is_aigc`）可用；AI 标识指南的表格只写「TikTok 视频，直接发布」 | `OAS /upload_photos tiktok_is_ai_generated` 对照 [AI 标识指南](https://docs.upload-post.com/guides/ai-content-labeling) |
| C2 | TikTok 视频不传可见范围：OpenAPI 写默认 `PUBLIC_TO_EVERYONE`；视频页写「不传则用账号自己的默认值」 | `OAS /upload privacy_level` 对照[官网](https://docs.upload-post.com/api/upload-video#tiktok) |
| C3 | TikTok 首条评论：视频页写支持；OpenAPI 的 `first_comment` 说明列出的平台里没有 TikTok | [官网](https://docs.upload-post.com/api/upload-video#platform-specific-first-comments) 对照 `OAS /upload first_comment` |
| C4 | Instagram AI 标识范围：图片页写「单图、图片快拍、轮播」，视频页写「Reels 和视频快拍」，OpenAPI 只写单图和轮播 | [官网](https://docs.upload-post.com/api/upload-photo#instagram)、[官网](https://docs.upload-post.com/api/upload-video#instagram) 对照 `OAS /upload_photos is_ai_generated` |
| C5 | 删除评论的平台范围：DELETE 写法的枚举包含 X、Threads、Bluesky，POST 写法的枚举不含 | 官方 OpenAPI 中各接口的说明 |

建议用测试账号每项发一次，以平台上实际显示的效果为准。

## 九、本项目代码依据

- 各平台实际发送的字段：[publishing 目录](../../apps/server/src/channels/publishing/)下的 `{facebook,instagram,tiktok,x}-publish.execution.ts`
- 允许的可选项和校验：[publish-batch-policy.ts](../../apps/server/src/channels/publishing/publish-batch-policy.ts)
- TikTok 账号设置读取：[upload-post-account-client.ts](../../apps/server/src/channels/accounts/upload-post-account-client.ts)
