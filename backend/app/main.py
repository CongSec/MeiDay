import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .audit import action_label, client_ip, log_action
from .auth import username_from_token
from .db import init_db
from .routes import auth as auth_routes
from .routes import announcements as announcements_routes
from .routes import callback as callback_routes
from .routes import captcha as captcha_routes
from .routes import credentials as cred_routes
from .routes import logs as logs_routes
from .routes import notify as notify_routes
from .routes import pending_tasks as pending_tasks_routes
from .routes import quick_durations as quick_durations_routes
from .routes import sync as sync_routes
from .services.log_cleanup_worker import log_cleanup_worker
from .services.reminder_worker import expire_stale_reminders, reminder_worker

# 默认允许本机前后端联调、Capacitor Android WebView（https://localhost）及官方网页端
# （https://task.congsec.cn，网页端「自定义服务器」跨源调用本后端时需要）；
# 可通过环境变量 FRONTEND_ORIGINS 配置局域网访问地址
# （多个用英文逗号分隔），满足 README 声称的局域网设备访问（BUG-25）
_DEFAULT_ORIGINS = "http://localhost:5173,https://localhost:5173,http://localhost,https://localhost,http://task.congsec.cn,https://task.congsec.cn"
FRONTEND_ORIGINS = [
    o.strip()
    for o in os.environ.get("FRONTEND_ORIGINS", _DEFAULT_ORIGINS).split(",")
    if o.strip()
]

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
# 同时滚动落盘到 backend/logs/app.log，方便直接查看服务器日志
# 数据目录：Docker 部署时用环境变量 MEIDAY_DATA_DIR 指定（镜像内默认 /data），
# 未设置时保持原行为（backend/logs），不影响本地开发。
DATA_DIR = Path(os.environ.get("MEIDAY_DATA_DIR", str(Path(__file__).resolve().parent.parent)))
LOG_DIR = DATA_DIR / "logs"
LOG_DIR.mkdir(exist_ok=True)
_file_handler = RotatingFileHandler(
    LOG_DIR / "app.log", maxBytes=2 * 1024 * 1024, backupCount=5, encoding="utf-8"
)
_file_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
logging.getLogger().addHandler(_file_handler)

# 这些路径由路由自行写日志（以便带上更细的信息），中间件跳过避免重复
_SKIP_PATHS = {
    "/api/login",
    # 注册由 register 路由以新用户名写入（归属该用户自己），中间件跳过避免空用户重复记录
    "/api/register",
    "/api/health",
    # 图形验证码图片（注册页每次刷新/点击都请求，跳过审计日志避免刷屏）
    "/api/captcha",
    # 修改密码：由路由自行写入安全审计日志（修改密码/修改密码失败），中间件跳过避免重复
    "/api/change-password",
    # 客户端行为上报：由 /logs/client 路由写入带详情的审计日志
    "/api/logs/client",
    # 手动清理与保留设置：由对应路由/文件日志留痕，避免再记一条冗余请求
    "/api/logs/all",
    "/api/logs/actions",
    "/api/settings/log-retention",
    # 提醒时间快捷时长：前端每次打开任务弹窗都会拉取，属高频低价值请求，跳过审计避免刷屏
    "/api/quick-durations",
    # 同步协调中心（2 秒轮询）：每次请求都写审计日志会刷爆 LogsView，直接跳过
    "/api/sync/report",
    "/api/sync/state",
    # 中心公告未读查询：同样随同步轮询每 2 秒请求一次，跳过避免刷屏
    "/api/announcements/unread",
    # 消息通知回调：请求级日志改由 /api/callback 路由自行写入并归属到对应账号
    # （含标题/正文/命中的回调 ID 与备注），中间件跳过，避免再产生一条无用户的匿名重复记录；
    # 回调 ID 的增删改同样由路由写带 id/备注的详细日志
    "/api/callback",
    "/api/callback/ids",
    # 远程任务认领：跟随 2 秒同步轮询高频请求，逐条记请求日志会刷爆 LogsView；
    # 入队/落库/失败由 services/pending_tasks 自行写业务日志
    "/api/pending-tasks/claim",
}

# 安全敏感写操作：这些请求的审计日志自动附上"安全"标签（is_security=True），
# 对应「修改密钥（加密保存，更新邮箱/存储凭证）」与「修改安全通知（通知开关）」
# 两类账号安全相关操作。
_SECURITY_PATHS = {
    ("PUT", "/api/credentials"),
    ("PUT", "/api/notify-prefs"),
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    # 启动即作废：停机期间已到点的提醒不再补发（重复任务只跳过错过的日期、
    # 推进到下一个未来日期）。必须在 worker 启动前执行，否则第一轮轮询会把欠账
    # 当成待发提醒，出现“重启后连续收到一串过期提醒邮件”。
    expire_stale_reminders()
    worker = asyncio.create_task(reminder_worker())
    cleanup = asyncio.create_task(log_cleanup_worker())
    yield
    cleanup.cancel()
    worker.cancel()


# 生产环境关闭 Swagger/ReDoc 与 OpenAPI schema，避免暴露接口调试页面
app = FastAPI(
    title="MeiDay",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=FRONTEND_ORIGINS,
    # 思源插件 iframe 的源是本机回环地址，端口可能是 6806 或随机端口（6806 被占用时）。用正则放行任意回环端口，避免重启思源后 CORS 拦截。
    allow_origin_regex=r"https?://(127\.0\.0\.1|localhost)(:\d+)?",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _is_sourcemap_path(path: str) -> bool:
    """是否请求 sourcemap（构建侧已禁用并清理，这里兜底拦截，防止未来误配静态托管泄露源码）。"""
    return path.rstrip("/").lower().endswith(".map")


@app.middleware("http")
async def audit_middleware(request: Request, call_next):
    """记录用户每一次请求：时间、IP、用户、行为、方法/路径、状态码、耗时。"""
    method = request.method
    path = request.url.path
    if _is_sourcemap_path(path):
        return JSONResponse({"detail": "Forbidden"}, status_code=403)
    if method == "OPTIONS" or path in _SKIP_PATHS:
        return await call_next(request)
    start = time.perf_counter()
    auth_header = request.headers.get("authorization")
    username = ""
    if auth_header and auth_header.startswith("Bearer "):
        username = username_from_token(auth_header[len("Bearer "):].strip()) or ""
    ip = client_ip(request)
    is_security = (method, path) in _SECURITY_PATHS
    try:
        response = await call_next(request)
    except Exception:
        log_action(
            action_label(method, path), username=username or None, method=method, path=path,
            status=500, ip=ip, detail="服务端异常",
            duration_ms=int((time.perf_counter() - start) * 1000),
            is_security=is_security,
        )
        raise
    duration_ms = int((time.perf_counter() - start) * 1000)
    # 外网爬虫/扫描器探测不存在的路径（/wp-login.php、/.env 等）会持续产生 404：
    # 这类记录一定拿不到登录身份，而 /api/logs 接口强制按登录用户过滤，匿名行
    # 对任何人都不可见 —— 写库只是白占空间并拖慢备份/清理。因此「404 且无身份」
    # 不进数据库，但仍照常写服务器文件日志（app.log），保留被扫描规模的观测线索。
    # 已登录用户的 404（如旧版客户端调用已删除接口）是真实诊断线索，照旧入库。
    skip_db = response.status_code == 404 and not username
    log_action(
        action_label(method, path), username=username or None, method=method, path=path,
        status=response.status_code, ip=ip, duration_ms=duration_ms,
        is_security=is_security, to_db=not skip_db,
    )
    return response


app.include_router(auth_routes.router)
app.include_router(announcements_routes.router)
app.include_router(captcha_routes.router)
app.include_router(cred_routes.router)
app.include_router(logs_routes.router)
app.include_router(notify_routes.router)
app.include_router(quick_durations_routes.router)
app.include_router(sync_routes.router)
app.include_router(callback_routes.router)
app.include_router(pending_tasks_routes.router)


@app.get("/api/health")
def health():
    return {"ok": True}

