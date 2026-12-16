@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo [1/3] 检查 Node.js ...
where node >nul 2>nul || (echo 未找到 Node.js，请先安装 Node.js 22 或更高版本 && pause && exit /b 1)

echo [2/3] 安装 Node 与 Python 依赖（首次运行较慢）...
if not exist node_modules call npm install --no-audit --no-fund || (echo npm install 失败 && pause && exit /b 1)
if not exist .venv (
  py -3 -m venv .venv || (echo 创建 Python 虚拟环境失败，请确认已安装 Python 3.10+ && pause && exit /b 1)
)
call .venv\Scripts\python -m pip install -q -r requirements.txt || (echo Python 依赖安装失败 && pause && exit /b 1)

echo [3/3] 启动工作台 ...
set PATH=%CD%\.venv\Scripts;%PATH%
if "%VF_ADMIN_PASSWORD%"=="" set VF_ADMIN_PASSWORD=cam-admin-2026
echo.
echo 访问地址：http://127.0.0.1:3000
echo 账号：admin    口令：%VF_ADMIN_PASSWORD%
echo （首次登录后请修改口令，或用 VF_ADMIN_PASSWORD 环境变量重新指定）
echo.
call npm start
pause
