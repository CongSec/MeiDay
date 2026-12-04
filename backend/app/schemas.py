import base64
import re
from datetime import datetime
from typing import List, Optional

from pydantic import BaseModel, field_validator


def _strip(v: str) -> str:
    return (v or "").strip()


# BUG-05: 用户名必须是安全的“字母/数字/下划线/连字符”，长度 2-32。
# 禁止 /、..、空格、Unicode 等，避免拼接 OSS 存储键时出现路径穿越。
USERNAME_RE = re.compile(r"^[A-Za-z0-9_-]{2,32}$")


def _is_valid_verifier(v: str) -> bool:
    """校验子必须是真实 SHA-256 摘要的 base64（解码后恰为 32 字节）。

    历史实现只检查长度 >=16，导致 "A"*16 这类任意字符串也能当“新密码校验子”
    通过（BUG-08）。要求 base64 可解码且字节数为 32，能可靠拒绝这类伪校验子。
    """
    try:
        return len(base64.b64decode(v, validate=True)) == 32
    except Exception:
        return False


class RegisterRequest(BaseModel):
    """注册：客户端只发送 SHA-256(password) 的 base64 校验子（不可逆密文），
    服务端对校验子再做 argon2 慢哈希存储，避免明文密码出现在网络中。

    同时要求点击式验证码（captchaId + captchaAnswer，单次使用、绑定 IP），
    对抗换 IP 批量注册。"""
    username: str
    passwordHash: str
    encrypted_creds: Optional[str] = None
    smtp_plain: Optional["SmtpPlain"] = None
    captchaId: str = ""
    captchaAnswer: List[int] = []

    @field_validator("captchaId", mode="before")
    @classmethod
    def _captcha_id(cls, v):
        return _strip(v)[:128]

    @field_validator("captchaAnswer", mode="before")
    @classmethod
    def _captcha_answer(cls, v):
        if not isinstance(v, list):
            raise ValueError("验证码答案格式错误")
        if len(v) > 9:
            raise ValueError("验证码答案格式错误")
        return v

    @field_validator("username", mode="before")
    @classmethod
    def _username(cls, v):
        v = _strip(v)
        if not USERNAME_RE.match(v):
            raise ValueError("用户名仅允许 2-32 位字母、数字、下划线或连字符")
        return v

    @field_validator("passwordHash")
    @classmethod
    def _password_hash(cls, v):
        v = _strip(v)
        if not v:
            raise ValueError("密码校验值不能为空")
        if len(v) < 16 or not _is_valid_verifier(v):
            raise ValueError("密码校验值无效")
        return v


class LoginRequest(BaseModel):
    """登录：客户端只发送 SHA-256(password) 的 base64 校验子，不发送明文密码。"""
    username: str
    passwordHash: str

    @field_validator("username", mode="before")
    @classmethod
    def _username(cls, v):
        return _strip(v)

    @field_validator("passwordHash")
    @classmethod
    def _password_hash(cls, v):
        v = _strip(v)
        if not v:
            raise ValueError("密码校验值不能为空")
        return v


class LoginResponse(BaseModel):
    sessionToken: str
    encrypted_creds: Optional[str]


class ChangePasswordRequest(BaseModel):
    """修改密码：客户端只发送 SHA-256(password) 的 base64 校验子（不可逆密文），
    明文密码不出浏览器。服务端校验旧校验子后，用 argon2 慢哈希存储新校验子。

    newEncryptedCreds 为客户端用“新密码派生密钥”重新加密后的 OSS 凭证密文，
    在同一个数据库事务里与密码哈希一起更新，保证“改密 + 凭证重加密”原子完成，
    避免中途失败导致修改密码后旧凭证无法解密。"""
    oldPasswordHash: str
    newPasswordHash: str
    newEncryptedCreds: Optional[str] = None

    @field_validator("oldPasswordHash", "newPasswordHash")
    @classmethod
    def _hash(cls, v):
        v = _strip(v)
        if not v:
            raise ValueError("密码校验值不能为空")
        if len(v) < 16 or not _is_valid_verifier(v):
            raise ValueError("密码校验值无效")
        return v


class MeResponse(BaseModel):
    username: str
    hasCreds: bool
    # OSS 凭证最近更新时刻（ISO 时间戳，未配置过凭证时为 None）。
    # 客户端据此判断本地缓存的凭证密文是否过期（他端改密/更新凭证后需重新拉取），
    # 是「本地缓存 encrypted_creds 离线解锁」方案的新鲜度校验依据。
    creds_updated_at: Optional[str] = None


class SmtpPlain(BaseModel):
    """SMTP 配置（发件邮箱 / 授权码 / 收件邮箱）。

    三项均允许留空，留空就是留空【原样保存】，不会删除配置：
    - 收件邮箱留空 → 发信时收件人回落到发件邮箱；
    - 发件邮箱或授权码留空 → 发不出去，按发送失败处理（回调返回失败提示），不拦截保存。
    此处只做 trim。
    """
    smtp_user: str
    smtp_pass: str
    notify_email: str

    @field_validator("smtp_user", "smtp_pass", "notify_email", mode="before")
    @classmethod
    def _strip_value(cls, v):
        return _strip(v)


class OssCheckRequest(BaseModel):
    """后端直连 OSS 诊断参数（仅用于本次诊断，不落库、不打印）：

    AK/SK 由前端在加载失败时临时提交，后端只在内存中使用 S3 兼容探活。
    审计中间件只记录请求路径与状态码，不记录请求体。
    """
    oss_ak: str
    oss_sk: str
    bucket: str
    endpoint: str

    @field_validator("oss_ak", "oss_sk", "bucket", "endpoint", mode="before")
    @classmethod
    def _nonempty(cls, v):
        v = _strip(v)
        if not v:
            raise ValueError("OSS 诊断参数不能为空")
        return v

    @field_validator("bucket", mode="after")
    @classmethod
    def _bucket_len(cls, v):
        if len(v) > 63:
            raise ValueError("bucket 名称不能超过 63 字符")
        return v

    @field_validator("endpoint", mode="before")
    @classmethod
    def _endpoint(cls, v):
        """校验 OSS S3 兼容 endpoint（V-002）：只允许 HTTPS + 公网域名。

        兼容腾讯云 COS / 华为云 OBS / 七牛 Kodo / 阿里云 OSS S3 / MinIO / R2
        等厂商的 S3 兼容地址，但拒绝 http 明文、IP 字形、端口、路径与内网域名，
        杜绝后端向任意 host:port 发起出站连接（SSRF 面 / 内网探测）。
        路由层还会做 DNS 公网解析兜底。
        """
        v = _strip(v)
        if not v:
            raise ValueError("OSS endpoint 不能为空")
        lower = v.lower()
        if "http://" in lower:
            raise ValueError("OSS endpoint 仅允许 HTTPS")
        host = lower.replace("https://", "").split("/", 1)[0]
        if not host:
            raise ValueError("OSS endpoint 格式无效")
        if ":" in host:
            raise ValueError("OSS endpoint 不能包含端口")
        try:
            import ipaddress
            ipaddress.ip_address(host)  # 命中即 IP 字形（IPv4/IPv6），拒绝
        except ValueError:
            pass
        else:
            raise ValueError("OSS endpoint 不能是 IP 地址")
        if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*", host):
            raise ValueError("OSS endpoint 格式无效（仅允许域名）")
        if host == "localhost" or host.endswith(".local") or host.endswith(".internal"):
            raise ValueError("OSS endpoint 不能是内网/本地地址")
        return v

class CredentialsRequest(BaseModel):
    encrypted_creds: str
    smtp_plain: Optional[SmtpPlain] = None

    @field_validator("encrypted_creds")
    @classmethod
    def _creds(cls, v):
        if not (v or "").strip():
            raise ValueError("凭证密文不能为空")
        return v

# ---------- 重复任务提醒规则（V-001）----------

# 合法重复类型（与前端 repeat.ts / TaskModal.vue 保持一致）
REPEAT_TYPES = ("daily", "weekly", "workday", "monthly", "legalWorkday", "yearly", "dates")
# interval 上限：与前端输入框 max=365 对齐；超大 interval 会让
# repeat_calendar.next_repeat_date 的 weekly 分支循环约 7n 次（CPU 放大 / DoS）。
REPEAT_INTERVAL_MAX = 365
# processedDates 上限：单日完成/删除的重复日集合（路径一修复随 repeat_rule 上报）。
# 只取最近 2000 个（服务端推进只关心“行所在日期之后”的已处理日，更早的已不再需要）。
REPEAT_PROCESSED_MAX = 2000
# 可选星期几：0=周日 … 6=周六（与前端 JS getDay 一致）
REPEAT_WEEKDAY_SET = frozenset(range(7))


class ReminderTask(BaseModel):
    id: str
    name: str
    description: str = ""
    startTime: Optional[str] = None
    endTime: Optional[str] = None
    reminderTime: Optional[str] = None
    projectId: str
    status: str
    isReminded: bool = False
    # 子任务 id：主任务为空字符串 ""，子任务为子任务自身的 uuid
    subtaskId: str = ""
    # 重复任务提醒规则（可选）：服务器 reminders 行只存这一条规则（JSON），
    # 不预注册未来 N 条提醒；发完邮件后由 worker 按周期自行推进 reminder_time。
    repeatRule: Optional[dict] = None

    @field_validator("repeatRule", mode="before")
    @classmethod
    def _repeat_rule(cls, v):
        """校验重复提醒规则（V-001）：type / interval / weekdays / monthDay / endAfter。

        此前 repeatRule 只声明为 Optional[dict]、无任何字段级约束，攻击者可绕过前端
        直接提交超大 interval（如 300000），使 next_repeat_date 的 weekly 分支循环约 7n 次，
        单请求即可阻塞后端 ~47s（CPU 放大 / 拒绝服务）。此处按前端合法取值范围收紧，
        并做类型归一化（interval/monthDay 转 int、weekdays 排序去重），避免把字符串等
        畸形类型写入 reminders 表 JSON。
        """
        if v is None:
            return v
        if not isinstance(v, dict):
            raise ValueError("重复规则必须是对象")
        rtype = v.get("type")
        if rtype not in REPEAT_TYPES:
            raise ValueError("重复类型无效")
        interval = v.get("interval")
        if interval is not None:
            try:
                interval = int(interval)
            except (TypeError, ValueError):
                raise ValueError("重复间隔必须是整数")
            if not (1 <= interval <= REPEAT_INTERVAL_MAX):
                raise ValueError(f"重复间隔需在 1-{REPEAT_INTERVAL_MAX} 之间")
        weekdays = v.get("weekdays")
        if weekdays is not None:
            if not isinstance(weekdays, list) or not weekdays:
                raise ValueError("每周重复需至少选择一个星期几")
            if len(weekdays) > 7:
                raise ValueError("星期几不能超过 7 个")
            seen = set()
            for w in weekdays:
                try:
                    w = int(w)
                except (TypeError, ValueError):
                    raise ValueError("星期几必须是整数")
                if w not in REPEAT_WEEKDAY_SET:
                    raise ValueError("星期几需在 0-6 之间")
                seen.add(w)
            if len(seen) != len(weekdays):
                raise ValueError("星期几不能重复")
        month_day = v.get("monthDay")
        if month_day is not None:
            try:
                month_day = int(month_day)
            except (TypeError, ValueError):
                raise ValueError("每月日期必须是整数")
            if not (1 <= month_day <= 31):
                raise ValueError("每月日期需在 1-31 之间")
        year_month = v.get("yearMonth")
        if year_month is not None:
            try:
                year_month = int(year_month)
            except (TypeError, ValueError):
                raise ValueError("每年月份必须是整数")
            if not (1 <= year_month <= 12):
                raise ValueError("每年月份需在 1-12 之间")
        dates = v.get("dates")
        if dates is not None:
            if not isinstance(dates, list) or not dates:
                raise ValueError("指定日期重复需至少选择一个日期")
            if len(dates) > 365:
                raise ValueError("指定日期不能超过 365 个")
            seen = set()
            for d in dates:
                if not isinstance(d, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", d):
                    raise ValueError("指定日期格式须为 YYYY-MM-DD")
                try:
                    datetime.strptime(d, "%Y-%m-%d")
                except ValueError:
                    raise ValueError("指定日期无效")
                seen.add(d)
            if len(seen) != len(dates):
                raise ValueError("指定日期不能重复")
        # processedDates：已被「单日完成/删除」的重复日（路径一修复）。
        # 只做格式/上限校验并排序去重，服务端推进时跳过这些日期，不再对已处理的重复日发信。
        processed_dates = v.get("processedDates")
        if processed_dates is not None:
            if not isinstance(processed_dates, list):
                raise ValueError("已处理日期必须是列表")
            if len(processed_dates) > REPEAT_PROCESSED_MAX:
                raise ValueError(f"已处理日期不能超过 {REPEAT_PROCESSED_MAX} 个")
            p_seen = set()
            for d in processed_dates:
                if not isinstance(d, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", d):
                    raise ValueError("已处理日期格式须为 YYYY-MM-DD")
                try:
                    datetime.strptime(d, "%Y-%m-%d")
                except ValueError:
                    raise ValueError("已处理日期无效")
                p_seen.add(d)
            if len(p_seen) != len(processed_dates):
                raise ValueError("已处理日期不能重复")
        end_after = v.get("endAfter")
        if end_after is not None:
            if not isinstance(end_after, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", end_after):
                raise ValueError("结束日期格式须为 YYYY-MM-DD")
            try:
                datetime.strptime(end_after, "%Y-%m-%d")
            except ValueError:
                raise ValueError("结束日期无效")
        out = dict(v)
        if interval is not None:
            out["interval"] = interval
        if weekdays is not None:
            out["weekdays"] = sorted(seen)
        if month_day is not None:
            out["monthDay"] = month_day
        if dates is not None:
            out["dates"] = sorted(seen)
        if processed_dates:
            out["processedDates"] = sorted(p_seen)
        return out


class RemindersSyncRequest(BaseModel):
    tasks: List[ReminderTask]
    # 前端当前已加载的项目 id 列表；后端仅替换这些项目的提醒行，
    # 未加载项目的提醒保留不动，避免“部分同步”误删导致已发送提醒重发。
    projectIds: List[str] = []


class ClientLogRequest(BaseModel):
    """前端（客户端）行为上报：如任务/项目增删改、打开回收站/设置、显示密钥等。"""
    action: str
    detail: str = ""

    @field_validator("action", mode="before")
    @classmethod
    def _action(cls, v):
        return _strip(v)[:50]

    @field_validator("detail", mode="before")
    @classmethod
    def _detail(cls, v):
        return _strip(v)[:500]


class LogRetentionRequest(BaseModel):
    days: int

    @field_validator("days")
    @classmethod
    def _days(cls, v):
        if not (1 <= v <= 365):
            raise ValueError("保留天数需在 1-365 之间")
        return v

class NotifyPrefs(BaseModel):
    """安全邮件通知开关（登录成功 / 登录失败 / 隐私日记解锁）。

    - 登录成功、登录失败默认开启；
    - 查看密钥通知不可关闭（恒 True）；
    - 隐私日记「进入成功 / 进入失败」默认开启，可进入日记后在日记设置里开关；
    - 日记改密/导出/导入/删除通知为安全保护，不可关闭（后端恒开启、不设开关）。
    """
    login_success: bool = True
    login_failed: bool = True
    key_view: bool = True
    diary_unlock_success: bool = True
    diary_unlock_failed: bool = True


class NotifyPrefsRequest(BaseModel):
    """更新安全邮件通知开关：只更新提交的字段，未提交字段保持不变。

    key_view 及日记改密/导出/导入/删除通知不可关闭，后端恒强制开启。
    """
    login_success: Optional[bool] = None
    login_failed: Optional[bool] = None
    diary_unlock_success: Optional[bool] = None
    diary_unlock_failed: Optional[bool] = None


# ---------- 提醒时间快捷时长（按账号存于 settings 表，多端同步） ----------

# 快捷时长单位为「分钟」：取值范围 1-1440（24 小时内），最多 10 条
QUICK_DURATION_MIN = 1
QUICK_DURATION_MAX = 1440
QUICK_DURATION_LIMIT = 10
# 服务器未设置时的内置默认清单（与前端 QuickDurationChips.vue 的 DEFAULT_DURATIONS 一致）
DEFAULT_QUICK_DURATIONS = [10, 30, 60]


class QuickDurations(BaseModel):
    """提醒时间快捷时长列表（分钟，升序去重）。"""
    durations: List[int] = DEFAULT_QUICK_DURATIONS


class QuickDurationsRequest(BaseModel):
    """保存提醒时间快捷时长：整数分钟，1-1440，去重升序，最多 10 条；允许清空（空数组）。"""
    durations: List[int]

    @field_validator("durations", mode="before")
    @classmethod
    def _durations(cls, v):
        if not isinstance(v, list):
            raise ValueError("快捷时长必须是列表")
        seen = set()
        out = []
        for item in v:
            # 只接受真正的整数（拒绝浮点/字符串/布尔被静默截断，与路由读取端一致）
            if isinstance(item, bool) or not isinstance(item, int):
                raise ValueError("快捷时长必须是整数分钟")
            if not (QUICK_DURATION_MIN <= item <= QUICK_DURATION_MAX):
                raise ValueError(f"快捷时长需在 {QUICK_DURATION_MIN}-{QUICK_DURATION_MAX} 分钟之间")
            if item in seen:
                continue
            seen.add(item)
            out.append(item)
        if len(out) > QUICK_DURATION_LIMIT:
            raise ValueError(f"快捷时长最多 {QUICK_DURATION_LIMIT} 条")
        return sorted(out)


# ---------- 消息通知回调 ID（一个账号可绑定多个自定义 ID，每条带备注）----------

# 回调 ID 规则（与前端设置页文案一致）：
# - 允许任意字符（中文/符号/emoji 均可），首尾空格由服务端去掉；
# - 长度 1-64；全站唯一（大小写敏感，AAAA 与 aaaa 视为不同 ID）；
# - 单账号最多绑定 50 个，避免一次查询/列表渲染被无限放大。
# 含 # & + 等字符时，调用方需按 URL 编码（如 %23/%26/%2B）才能正确传输。
CALLBACK_ID_MAX_LEN = 64
CALLBACK_ID_LIMIT = 50
CALLBACK_REMARK_MAX_LEN = 100


class CallbackIdAddRequest(BaseModel):
    """添加回调 ID：id 自定义（规则见上），remark 为可选备注。

    备注只在添加时写入，之后不提供修改接口（要换备注就删掉重新添加）。
    """
    id: str = ""
    remark: str = ""

    @field_validator("id", "remark", mode="before")
    @classmethod
    def _coerce_text(cls, v):
        """容错：外部脚本可能把纯数字 id 当 JSON number 传，统一转成字符串再校验。"""
        if v is None:
            return ""
        if isinstance(v, bool):
            return str(v).lower()
        if isinstance(v, (int, float)):
            return str(v)
        return v


# ---------- 同步协调中心 ----------

# 客户端可上报的资源类型（与前端 store 一一对应）
SYNC_RES_TYPES = ("profile", "tasks", "trash", "repeats", "stats", "today_order")


class SyncChangeItem(BaseModel):
    """客户端上报的一次变更事件：哪类资源、哪个项目（profile/stats 无项目）。"""
    res_type: str
    project_id: Optional[str] = None

    @field_validator("res_type", mode="before")
    @classmethod
    def _res_type(cls, v):
        v = _strip(v)
        if v not in SYNC_RES_TYPES:
            raise ValueError("无效的资源类型")
        return v

    @field_validator("project_id", mode="before")
    @classmethod
    def _project_id(cls, v):
        if v is None:
            return None
        v = _strip(v)
        if len(v) > 200:
            raise ValueError("project_id 过长")
        return v


class SyncReportRequest(BaseModel):
    events: List[SyncChangeItem] = []


class SyncStateItem(BaseModel):
    id: int
    res_type: str
    project_id: Optional[str] = None
    ts: str


class AnnouncementItem(BaseModel):
    """中心公告条目（纯文本标题+内容，无 Markdown 渲染）。"""
    id: int
    title: str
    content: str
    created_at: str


class SyncStateResponse(BaseModel):
    version: int
    full_sync: bool
    changes: List[SyncStateItem]
    # 合并进同步轮询响应：客户端每 2 秒只发一个请求即可同时拿到
    # 同步协调状态与未读公告（公告无变化时为空列表）
    announcements: List[AnnouncementItem] = []
    # 该账号是否还有待认领的远程任务（消息通知回调带项目名时入队）。
    # 客户端只有该项为 true 时才去请求 /api/pending-tasks/claim：
    # 普通账号没有远程任务时，每轮轮询就只剩本接口这一个请求。
    # 取值来自内存快照（见 services/pending_tasks.refresh_pending_snapshot），本接口仍是纯只读。
    pending_remote: bool = False
