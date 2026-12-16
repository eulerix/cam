#!/usr/bin/env bash
# 本地一键启动：装 Node/Python 依赖后运行工作台（默认仅本机访问）
set -e
cd "$(dirname "$0")"

echo "[1/3] 检查 Node.js ..."
command -v node >/dev/null || { echo "未找到 Node.js，请先安装 Node.js 22+"; exit 1; }

echo "[2/3] 安装依赖（首次运行较慢）..."
[ -d node_modules ] || npm install --no-audit --no-fund
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv || { echo "创建虚拟环境失败，请确认已安装 Python 3.10+"; exit 1; }
fi
.venv/bin/pip install -q -r requirements.txt

echo "[3/3] 启动工作台 ..."
export PATH="$(pwd)/.venv/bin:$PATH"
export VF_ADMIN_PASSWORD="${VF_ADMIN_PASSWORD:-cam-admin-2026}"
echo
echo "访问地址：http://127.0.0.1:3000"
echo "账号：admin    口令：${VF_ADMIN_PASSWORD}"
echo "（首次登录后请修改口令，或用 VF_ADMIN_PASSWORD 环境变量重新指定）"
echo
exec npm start
