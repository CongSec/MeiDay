from fastapi import APIRouter, Depends, Response

from ..auth import get_username
from ..db import get_conn
from ..schemas import NotifyPrefs, NotifyPrefsRequest

router = APIRouter(prefix="/api", tags=["notify"])


def _load_prefs(username: str) -> NotifyPrefs:
    """读取某账号的安全邮件通知开关；未配置时返回全默认（全部开启）。"""
    with get_conn() as conn:
        row = conn.execute(
            "SELECT login_success, login_failed, diary_unlock_success, diary_unlock_failed, "
            "ai_title_enabled FROM notify_prefs WHERE username=?",
            (username,),
        ).fetchone()
    if row is None:
        return NotifyPrefs()
    return NotifyPrefs(
        login_success=bool(row["login_success"]),
        login_failed=bool(row["login_failed"]),
        diary_unlock_success=bool(row["diary_unlock_success"]),
        diary_unlock_failed=bool(row["diary_unlock_failed"]),
        ai_title_enabled=bool(row["ai_title_enabled"]),
    )


@router.get("/notify-prefs", response_model=NotifyPrefs)
def get_notify_prefs(response: Response, username: str = Depends(get_username)):
    """查询安全邮件通知开关（登录成功/失败、隐私日记解锁），默认全部开启。"""
    # 通知开关是账号级敏感配置，禁止浏览器/CDN 缓存，避免重新进入后读到旧值
    response.headers["Cache-Control"] = "no-store"
    return _load_prefs(username)


@router.put("/notify-prefs", response_model=NotifyPrefs)
def update_notify_prefs(body: NotifyPrefsRequest, response: Response, username: str = Depends(get_username)):
    """更新安全邮件通知开关：只更新提交的字段，未提交字段保持不变。"""
    # 通知开关是账号级敏感配置，禁止缓存，避免重新进入后读到旧值
    response.headers["Cache-Control"] = "no-store"
    cur = NotifyPrefs().model_dump()
    cur.update(_load_prefs(username).model_dump())
    if body.login_success is not None:
        cur["login_success"] = body.login_success
    if body.login_failed is not None:
        cur["login_failed"] = body.login_failed
    if body.diary_unlock_success is not None:
        cur["diary_unlock_success"] = body.diary_unlock_success
    if body.diary_unlock_failed is not None:
        cur["diary_unlock_failed"] = body.diary_unlock_failed
    if body.ai_title_enabled is not None:
        cur["ai_title_enabled"] = body.ai_title_enabled
    # 查看密钥、日记改密/导出/导入/删除通知不支持关闭：后端始终强制开启。
    # 前端只在隐私日记系统内暴露“进入成功/进入失败”两个开关（仅藏入口，不强制服务端）。
    with get_conn() as conn:
        conn.execute(
            """INSERT INTO notify_prefs (username, login_success, login_failed, key_view,
                                         diary_unlock_success, diary_unlock_failed, ai_title_enabled)
               VALUES (?,?,?,1,?,?,?)
               ON CONFLICT(username) DO UPDATE SET
                   login_success=excluded.login_success,
                   login_failed=excluded.login_failed,
                   key_view=1,
                   diary_unlock_success=excluded.diary_unlock_success,
                   diary_unlock_failed=excluded.diary_unlock_failed,
                   ai_title_enabled=excluded.ai_title_enabled""",
            (username,
             1 if cur["login_success"] else 0,
             1 if cur["login_failed"] else 0,
             1 if cur["diary_unlock_success"] else 0,
             1 if cur["diary_unlock_failed"] else 0,
             1 if cur["ai_title_enabled"] else 0),
        )
    return NotifyPrefs(**cur)
