#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MeiDay 一键构建脚本 (Windows)
==============================
可产出 (默认输出到 <脚本目录>/output/):
    - MeiDay.apk     Android 客户端 (frontend -> Capacitor -> Gradle debug APK)
    - package.zip    思源插件     (frontend build:plugin -> meiday-siyuan-plugin -> webpack)
    - MeiDay.exe     桌面小组件   (widget -> PyInstaller)

启动时会先列出三个端让你选编号（回车 = 4 全部构建），只构建选中的那个：
环境检测和旧产物清理也都跟着选择走 —— 选桌面组件就不会去查 JDK / Android SDK，
也不会顺手删掉你上次打好的 APK。

设计约定（按需求确认）:
    1. Windows 专用，但换电脑/换目录都能构建：所有路径相对脚本目录解析，
       可在 build.config.json 中覆盖；路径留空则自动探测。
    2. 仅主仓库 MeiDay 需要 clone（地址在 build.config.json 中，可改）；
       思源插件 meiday-siyuan-plugin 已合并进本仓库，不再单独 clone。
    3. 构建环境只检测不自动安装：缺失时打印缺失清单 + 安装指引并停止。
    4. 依赖已存在则跳过安装：node_modules 存在跳过 npm install；
       pip 所需包齐全则跳过 pip install（默认官方源）。
    5. 思源插件版本号：以 meiday-siyuan-plugin 的 plugin.json（及 package.json）
       为准，构建时不再自动覆盖；发新版前请手动修改这两个文件的 version 字段。
    6. 只产出 output 文件夹，不自动部署到思源。
用法:
    python build.py           # 启动后先选端，再构建（直接回车 = 全部构建）
    python build.py --check   # 只做环境/配置/仓库检查，不构建（同样先选端）
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# 常量（仅在创建默认配置文件时使用一次；运行期一切以配置为准）
# ---------------------------------------------------------------------------
DEFAULT_CONFIG = {
    "repos": {
        "meiday": "https://github.com/CongSec/MeiDay.git",
    },
    "paths": {
        # 留空 = 自动探测：
        #   meiday_dir   默认脚本所在目录（即 EasyTask/MeiDay 仓库本身）
        #   plugin_dir   默认 <脚本目录>/meiday-siyuan-plugin（已并入本仓库）
        #   output_dir   默认 <脚本目录>/output
        "meiday_dir": "",
        "plugin_dir": "",
        "output_dir": "output",
    },
    "frontend": {
        "api_base_url": "https://task.congsec.cn",
        "cdn_base": "",
    },
}

CONFIG_NAME = "build.config.json"

# ---------------------------------------------------------------------------
# 端（构建目标）定义
# ---------------------------------------------------------------------------
# 构建顺序：APK -> 插件 -> 桌面组件
TARGET_ORDER = ("apk", "plugin", "widget")

# 每个端对应的产物文件名
TARGET_ARTIFACT = {
    "apk": "MeiDay.apk",
    "plugin": "package.zip",
    "widget": "MeiDay.exe",
}

# 每个端的显示名
TARGET_LABELS = {
    "apk": "Android APK",
    "plugin": "思源插件",
    "widget": "桌面组件",
}

# 菜单选项：编号 -> (端, 名称, 说明)
MENU_ENTRIES = (
    ("1", "apk", TARGET_LABELS["apk"], "手机安装包 MeiDay.apk"),
    ("2", "plugin", TARGET_LABELS["plugin"], "插件包 package.zip"),
    ("3", "widget", TARGET_LABELS["widget"], "桌面程序 MeiDay.exe"),
    ("4", "all", "全部构建", "三个一起做"),
)

# 每个端构建前需要检测的工具（"all" 即三者合集，git 另在需要 clone 时补查）
TARGET_TOOLS = {
    "apk": ("node", "npm", "jdk", "android_sdk"),
    "plugin": ("node", "npm"),
    "widget": ("python", "pip", "node", "npm"),
    "all": ("python", "pip", "node", "npm", "jdk", "android_sdk"),
}

TOOL_NAMES = {
    "git": "git",
    "node": "node",
    "npm": "npm",
    "python": "python",
    "pip": "pip",
    "jdk": "JDK (java)",
    "android_sdk": "Android SDK",
}

TOOL_GUIDES = {
    "git": "https://git-scm.com/download/win",
    "node": "https://nodejs.org/ (LTS 版本，建议 20+)",
    "npm": "随 Node.js 一起安装，请重装 Node.js",
    "python": "https://www.python.org/downloads/ (3.10+，安装时勾选 Add to PATH)",
    "pip": "随 Python 安装；若缺失运行: python -m ensurepip --upgrade",
    "jdk": "https://adoptium.net/ (推荐 JDK 21，Capacitor 8 需要 17+)",
    "android_sdk": "安装 Android Studio (https://developer.android.com/studio) 或设置环境变量 ANDROID_HOME 指向 SDK 目录",
}


def targets_of(target: str) -> list[str]:
    """把菜单选择展开成实际要构建的端列表。"""
    return list(TARGET_ORDER) if target == "all" else [target]


def artifacts_of(targets: list[str]) -> list[str]:
    """本次会产出的文件（去重、按构建顺序）。"""
    names: list[str] = []
    for t in targets:
        name = TARGET_ARTIFACT[t]
        if name not in names:
            names.append(name)
    return names


def required_tools(targets: list[str], need_git: bool) -> list[str]:
    """本次构建需要的工具清单（去重保序）。"""
    tools: list[str] = ["git"] if need_git else []
    for t in targets:
        tools.extend(TARGET_TOOLS[t])
    # 去重且保持顺序
    return list(dict.fromkeys(tools))


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------
def log(msg: str) -> None:
    print(msg, flush=True)


def run(cmd: list[str], cwd: Path, check: bool = True) -> subprocess.CompletedProcess:
    log("  $ " + " ".join(str(x) for x in cmd))
    env = dict(os.environ)
    # 子进程输出统一 UTF-8，避免 Windows 管道/控制台下中文乱码
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env.setdefault("PYTHONUTF8", "1")
    return subprocess.run([str(x) for x in cmd], cwd=str(cwd), check=check, env=env)


def npm_cmd() -> str:
    """Windows 上 subprocess 需要 npm.cmd。"""
    return "npm.cmd" if os.name == "nt" else "npm"


def python_cmd() -> str:
    return sys.executable


def tool_probe(key: str) -> list[str]:
    """工具的探测命令（延迟构造，npm/python 的命令名依赖运行环境）。"""
    probes = {
        "git": ["git", "--version"],
        "node": ["node", "--version"],
        "npm": [npm_cmd(), "--version"],
        "python": [python_cmd(), "--version"],
        "pip": [python_cmd(), "-m", "pip", "--version"],
        "jdk": ["java", "-version"],
    }
    return probes[key]


def try_get_output(cmd: list[str]) -> str | None:
    try:
        out = subprocess.run(
            [str(x) for x in cmd],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=30,
        )
        if out.returncode == 0:
            return (out.stdout or "").strip()
    except Exception:
        pass
    return None


# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------
def load_config(root: Path) -> dict:
    cfg_path = root / CONFIG_NAME
    if not cfg_path.exists():
        log(f"[配置] 未找到 {CONFIG_NAME}，正在创建默认配置：{cfg_path}")
        cfg_path.write_text(
            json.dumps(DEFAULT_CONFIG, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        return json.loads(json.dumps(DEFAULT_CONFIG))
    try:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        log(f"[配置] 解析失败：{cfg_path}\n      {e}\n请修复后重试。")
        sys.exit(1)
    # 合并缺省值，保证结构完整
    merged = json.loads(json.dumps(DEFAULT_CONFIG))
    for section, values in cfg.items():
        if isinstance(values, dict) and section in merged:
            merged[section].update(values)
        else:
            merged[section] = values
    return merged


def resolve_meiday_dir(root: Path, cfg_path_val: str) -> Path:
    if cfg_path_val.strip():
        p = Path(cfg_path_val.strip())
        return p if p.is_absolute() else (root / p).resolve()
    # 自动探测：脚本所在目录即仓库；否则找同级 MeiDay
    if (root / "frontend").is_dir() and (root / "widget").is_dir():
        return root
    for cand in (root / "MeiDay", root.parent / "MeiDay"):
        if (cand / "frontend").is_dir() and (cand / "widget").is_dir():
            return cand
    return root / "MeiDay"


def resolve_plugin_dir(root: Path, cfg_path_val: str) -> Path:
    if cfg_path_val.strip():
        p = Path(cfg_path_val.strip())
        return p if p.is_absolute() else (root / p).resolve()
    # 插件已合并进本仓库,默认 <脚本目录>/meiday-siyuan-plugin
    return root / "meiday-siyuan-plugin"


def resolve_output_dir(root: Path, cfg_path_val: str) -> Path:
    if cfg_path_val.strip():
        p = Path(cfg_path_val.strip())
        return p if p.is_absolute() else (root / p).resolve()
    return root / "output"


# ---------------------------------------------------------------------------
# 选择要构建的端
# ---------------------------------------------------------------------------
def prompt_target() -> str:
    """启动时列出可选端，返回 "apk"/"plugin"/"widget"/"all"。

    直接回车（或读不到输入，例如被别的脚本调用）按"全部构建"处理；
    输入非法编号只提示并重新问，不会退出。
    """
    log("")
    log("请选择要构建的端，输入编号后回车：")
    for num, _key, label, hint in MENU_ENTRIES:
        log(f"  {num}) {label}  —— {hint}")
    log("")
    log("直接回车 = 4) 全部构建")

    while True:
        try:
            raw = input("请输入 [1-4] : ")
        except EOFError:
            log("[选择] 未读取到输入，按 4) 全部构建 继续。")
            return "all"
        ans = raw.strip()
        if not ans:
            log("[选择] 未输入编号，按 4) 全部构建 继续。")
            return "all"
        for num, key, label, _hint in MENU_ENTRIES:
            if ans == num:
                log(f"[选择] 本次构建：{label}")
                return key
        log(f"[选择] “{ans}” 不是 1-4 的编号，请重新输入。")


# ---------------------------------------------------------------------------
# 环境检测（只检测，不安装）
# ---------------------------------------------------------------------------
def detect_android_sdk() -> str | None:
    for var in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        v = os.environ.get(var)
        if v and Path(v).is_dir():
            return v
    for cand in (
        Path(os.environ.get("LOCALAPPDATA", "")) / "Android" / "Sdk",
        Path("C:/Android/Sdk"),
        Path("D:/Android/Sdk"),
        Path.home() / "AppData" / "Local" / "Android" / "Sdk",
    ):
        if cand.is_dir():
            return str(cand)
    return None


def check_env(tools: list[str]) -> bool:
    """只检测本次要构建的端真正需要的工具。"""
    log(f"==> [1/4] 检测构建环境（本次需要：{'、'.join(TOOL_NAMES[t] for t in tools)}）")
    missing: list[tuple[str, str]] = []  # (名称, 安装指引)

    def need(key: str) -> None:
        name = TOOL_NAMES[key]
        if key == "android_sdk":
            sdk = detect_android_sdk()
            if sdk:
                log(f"  [OK] {name}: {sdk}")
            else:
                missing.append((name, TOOL_GUIDES[key]))
            return
        out = try_get_output(tool_probe(key))
        if out:
            log(f"  [OK] {name}: {out.splitlines()[0]}")
        else:
            missing.append((name, TOOL_GUIDES[key]))

    for key in tools:
        need(key)

    if missing:
        log("\n[失败] 以下环境项缺失，请先安装后再运行：\n")
        for name, guide in missing:
            log(f"  - {name}：{guide}")
        log("\n提示：安装完成后，重新打开终端/双击 build.bat 再试。")
        return False
    return True


# ---------------------------------------------------------------------------
# 仓库就绪
# ---------------------------------------------------------------------------
def ensure_meiday_repo(meiday_dir: Path, url: str) -> None:
    log("==> [2/4] 检查 MeiDay 主仓库")
    marker = (meiday_dir / "frontend").is_dir() and (meiday_dir / "widget").is_dir()
    if marker:
        log(f"  [OK] 已存在: {meiday_dir}")
        return
    if meiday_dir.exists() and any(meiday_dir.iterdir()):
        log(f"[失败] {meiday_dir} 不是 MeiDay 仓库（缺少 frontend/widget），"
            f"且目录非空，无法自动 clone。\n"
            f"请将该目录清空，或在 {CONFIG_NAME} 的 paths.meiday_dir 指定正确位置。")
        sys.exit(1)
    log(f"  [clone] {url} -> {meiday_dir}")
    meiday_dir.mkdir(parents=True, exist_ok=True)
    run(["git", "clone", url, str(meiday_dir)], cwd=meiday_dir.parent)


def ensure_plugin_dir(plugin_dir: Path) -> None:
    log("==> [2/4] 检查 meiday-siyuan-plugin 插件目录（已并入本仓库）")
    if (plugin_dir / "plugin.json").is_file():
        log(f"  [OK] 已存在: {plugin_dir}")
        return
    log(f"[失败] {plugin_dir} 缺少 plugin.json，"
        f"插件目录应随本仓库一起检出。\n"
        f"若目录确实缺失，请在 {CONFIG_NAME} 的 paths.plugin_dir 指定正确位置。")
    sys.exit(1)


# ---------------------------------------------------------------------------
# 依赖安装（已存在则跳过）
# ---------------------------------------------------------------------------
def ensure_npm_deps(project_dir: Path, label: str) -> None:
    if (project_dir / "node_modules").is_dir():
        log(f"  [skip] {label} node_modules 已存在，跳过 npm install")
        return
    log(f"  [npm] 安装 {label} 依赖（首次较慢）...")
    run([npm_cmd(), "install"], cwd=project_dir)


def pip_required_packages(requirements_txt: Path) -> list[str]:
    """从 requirements.txt 提取顶层包名（忽略注释、选项行）。"""
    names: list[str] = []
    pat = re.compile(r"^\s*([A-Za-z0-9_.\-]+)")
    for line in requirements_txt.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or line.startswith("-"):
            continue
        m = pat.match(line)
        if m:
            names.append(m.group(1).replace("_", "-").lower())
    return names


def ensure_python_deps(requirements_txt: Path, label: str) -> None:
    pkgs = pip_required_packages(requirements_txt)
    if not pkgs:
        log(f"  [skip] {label} requirements.txt 无有效包，跳过")
        return
    out = try_get_output([python_cmd(), "-m", "pip", "show"] + pkgs)
    # pip show 全部存在时返回 0；输出非空即可认为齐全
    if out is not None and out:
        log(f"  [skip] {label} Python 依赖已齐全，跳过 pip install")
        return
    log(f"  [pip] 安装 {label} Python 依赖（官方源）...")
    run([python_cmd(), "-m", "pip", "install", "-r", str(requirements_txt)], cwd=requirements_txt.parent)


# ---------------------------------------------------------------------------
# 各产物构建
# ---------------------------------------------------------------------------
def clean_old_artifacts(output_dir: Path, targets: list[str]) -> None:
    """只清理本次要构建的产物，其它端的旧文件保持不动。"""
    output_dir.mkdir(parents=True, exist_ok=True)
    for name in artifacts_of(targets):
        f = output_dir / name
        if f.exists():
            f.unlink()
            log(f"  [clean] 移除旧产物 {f.name}")


def write_env_production(frontend_dir: Path, api_base_url: str, cdn_base: str) -> None:
    env_file = frontend_dir / ".env.production"
    content = f"VITE_API_BASE_URL={api_base_url}\nVITE_CDN_BASE={cdn_base}\n"
    env_file.write_text(content, encoding="utf-8")
    log(f"  [env] 已写入 {env_file.name}: API={api_base_url or '(空)'}, CDN={cdn_base or '(空)'}")


def build_apk(frontend_dir: Path, output_dir: Path) -> None:
    log("==> [3/4] 构建 Android APK (frontend -> Capacitor -> Gradle)")
    write_env_production(frontend_dir, os.environ["__CFG_API"], os.environ["__CFG_CDN"])
    run([npm_cmd(), "run", "apk:debug"], cwd=frontend_dir)
    apk_dir = frontend_dir / "android" / "app" / "build" / "outputs" / "apk" / "debug"
    apks = sorted(apk_dir.glob("*.apk")) if apk_dir.is_dir() else []
    if not apks:
        log(f"[失败] 未在 {apk_dir} 找到 APK 产物")
        sys.exit(1)
    target = output_dir / "MeiDay.apk"
    shutil.copy2(apks[0], target)
    log(f"  [OK] APK -> {target}  ({apks[0].name})")


def build_plugin(frontend_dir: Path, plugin_dir: Path, output_dir: Path) -> None:
    log("==> [3/4] 构建思源插件 (frontend build:plugin -> meiday-siyuan-plugin)")
    log("  [前端] npm run build:plugin ...")
    run([npm_cmd(), "run", "build:plugin"], cwd=frontend_dir)
    src = frontend_dir / "dist-plugin" / "index.html"
    dst = plugin_dir / "src" / "assets" / "app.html"
    if not src.is_file():
        log(f"[失败] 未找到前端插件产物：{src}")
        sys.exit(1)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    log(f"  [拷贝] {src.name} -> {dst}")

    # 版本号以 plugin.json / package.json 提交值为准,构建时不再自动覆盖;
    # 发新版前请手动修改这两个文件的 version 字段(两者需保持一致)
    plugin_ver = json.loads((plugin_dir / "plugin.json").read_text(encoding="utf-8")).get("version", "?")
    pkg_ver = json.loads((plugin_dir / "package.json").read_text(encoding="utf-8")).get("version", "?")
    if plugin_ver != pkg_ver:
        log("  [提示] plugin.json 与 package.json 的 version 不一致,请保持两者一致")
    log(f"  [版本] 本次将打包 plugin.json 的版本号: {plugin_ver}")

    ensure_npm_deps(plugin_dir, "meiday-siyuan-plugin")
    log("  [webpack] npm run build ...")
    run([npm_cmd(), "run", "build"], cwd=plugin_dir)
    pkg_zip = plugin_dir / "package.zip"
    if not pkg_zip.is_file():
        log(f"[失败] 未找到插件产物：{pkg_zip}")
        sys.exit(1)
    target = output_dir / "package.zip"
    shutil.copy2(pkg_zip, target)
    log(f"  [OK] package.zip -> {target}")


def build_widget(widget_dir: Path, output_dir: Path) -> None:
    log("==> [3/4] 构建桌面组件 (widget -> PyInstaller)")
    ensure_python_deps(widget_dir / "requirements.txt", "widget")
    ensure_npm_deps(widget_dir, "widget")
    log("  [pyinstaller] python build.py ...")
    run([python_cmd(), "build.py"], cwd=widget_dir)
    # onefile 产物在 distpath 根目录；onedir 产物在 MeiDayWidget 子目录（兼容旧版）
    candidates = [
        widget_dir / "build" / "dist" / "MeiDayWidget.exe",
        widget_dir / "build" / "dist" / "MeiDayWidget" / "MeiDayWidget.exe",
    ]
    exe = next((c for c in candidates if c.is_file()), None)
    if exe is None:
        log("[失败] 未找到组件可执行文件（已查找：widget/build/dist/MeiDayWidget.exe 及其旧版子目录）")
        sys.exit(1)
    target = output_dir / "MeiDay.exe"
    shutil.copy2(exe, target)
    log(f"  [OK] MeiDay.exe -> {target}")


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    root = Path(__file__).resolve().parent

    # 0. 先让用户选要构建哪个端（在环境检测之前，因为检测范围随选择而变）
    target = prompt_target()
    targets = targets_of(target)
    log("")

    cfg = load_config(root)
    meiday_dir = resolve_meiday_dir(root, cfg["paths"]["meiday_dir"])
    plugin_dir = resolve_plugin_dir(root, cfg["paths"]["plugin_dir"])
    output_dir = resolve_output_dir(root, cfg["paths"]["output_dir"])

    log(f"[配置] 脚本目录    : {root}")
    log(f"[配置] MeiDay 目录 : {meiday_dir}")
    log(f"[配置] 插件目录    : {plugin_dir}")
    log(f"[配置] 输出目录    : {output_dir}")
    log(f"[配置] 本次构建    : {'、'.join(TARGET_LABELS[t] for t in targets)}")

    # 已存在仓库就不需要 git；只有要 clone 时才把它纳入检测
    need_git = not ((meiday_dir / "frontend").is_dir() and (meiday_dir / "widget").is_dir())

    # 1. 环境检测（只查本次要构建的端需要的工具）
    if not check_env(required_tools(targets, need_git)):
        sys.exit(1)

    # 2. 仓库/目录就绪（插件目录已并入主仓库，不再单独 clone）
    ensure_meiday_repo(meiday_dir, cfg["repos"]["meiday"])
    if "plugin" in targets:
        ensure_plugin_dir(plugin_dir)
    else:
        log("  [skip] 本次不构建插件，跳过插件目录检查")

    frontend_dir = meiday_dir / "frontend"
    widget_dir = meiday_dir / "widget"

    # 供子步骤读取的配置值（避免函数签名太长）
    os.environ["__CFG_API"] = cfg["frontend"].get("api_base_url", "")
    os.environ["__CFG_CDN"] = cfg["frontend"].get("cdn_base", "")

    if "--check" in sys.argv:
        log(f"\n[--check] 已按选择（{'、'.join(TARGET_LABELS[t] for t in targets)}）检查环境、配置与仓库，未执行构建。")
        return

    # 3. 依赖 + 构建（只跑选中的端，顺序仍是 APK -> 插件 -> 组件）
    clean_old_artifacts(output_dir, targets)

    if "apk" in targets or "plugin" in targets:
        ensure_npm_deps(frontend_dir, "frontend")
    if "apk" in targets:
        build_apk(frontend_dir, output_dir)
    if "plugin" in targets:
        build_plugin(frontend_dir, plugin_dir, output_dir)
    if "widget" in targets:
        build_widget(widget_dir, output_dir)

    # 4. 汇总（只列本次构建的产物，未构建的不报"缺失"）
    log("\n==> [4/4] 构建完成，产物如下：")
    for name in artifacts_of(targets):
        f = output_dir / name
        if f.is_file():
            size_kb = f.stat().st_size / 1024
            size_str = f"{size_kb/1024:.2f} MB" if size_kb >= 1024 else f"{size_kb:.1f} KB"
            log(f"  [OK] {f}  ({size_str})")
        else:
            log(f"  [!!] {name} 缺失！")


if __name__ == "__main__":
    main()
