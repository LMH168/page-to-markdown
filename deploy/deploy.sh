#!/usr/bin/env bash
# 本脚本在 ECS 上由 GitHub self-hosted Runner 执行，负责更新容器并在失败时回滚。

set -Eeuo pipefail

: "${APP_IMAGE:?缺少 APP_IMAGE}"

DEPLOY_ROOT="${DEPLOY_ROOT:-/opt/page-to-markdown-deploy}"
APP_ROOT="${APP_ROOT:-/opt/page-to-markdown}"
COMPOSE_FILE="${DEPLOY_ROOT}/docker-compose.yml"
STATE_FILE="${DEPLOY_ROOT}/current-image"
PREVIOUS_STATE_FILE="${DEPLOY_ROOT}/previous-image"
DOCKER_CONFIG_DIR=""
NATIVE_WAS_ACTIVE=0
ROLLBACK_COMPLETED=0
DEPLOYMENT_SUCCEEDED=0

# 允许 actions 用户通过受限 sudo 管理原生服务，同时兼容直接以 root 运行的维护场景。
systemctl_run() {
  if [ "$(id -u)" -eq 0 ]; then
    systemctl "$@"
  else
    sudo -n systemctl "$@"
  fi
}

cleanup() {
  if [ -n "$DOCKER_CONFIG_DIR" ] && [ -d "$DOCKER_CONFIG_DIR" ]; then
    rm -rf "$DOCKER_CONFIG_DIR"
  fi

  # 首次切换失败且没有可用容器回滚时，恢复原来的 systemd 服务。
  if [ "$DEPLOYMENT_SUCCEEDED" -eq 0 ] && [ "$ROLLBACK_COMPLETED" -eq 0 ] && [ "$NATIVE_WAS_ACTIVE" -eq 1 ]; then
    systemctl_run enable --now page-to-markdown || true
  fi
}
trap cleanup EXIT

# 新容器在拉取、启动或健康检查任一步失败时，恢复上一个镜像或原生服务。
rollback() {
  echo "开始回滚部署。" >&2
  if [ -n "$previous_image" ]; then
    if APP_IMAGE="$previous_image" "${compose[@]}" up -d --force-recreate --remove-orphans app; then
      ROLLBACK_COMPLETED=1
      return 0
    fi
  else
    "${compose[@]}" down --remove-orphans || true
  fi
  return 1
}

command -v docker >/dev/null 2>&1 || { echo "服务器缺少 docker" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "服务器缺少 Docker Compose 插件" >&2; exit 1; }
[ -f "$APP_ROOT/.env" ] || { echo "服务器缺少应用配置：$APP_ROOT/.env" >&2; exit 1; }

mkdir -p "$DEPLOY_ROOT"
# 每次从仓库安装固定配置，避免服务器残留旧配置导致部署不可复现。
compose_source="${GITHUB_WORKSPACE:-.}/deploy/docker-compose.server.yml"
[ -f "$compose_source" ] || { echo "仓库缺少固定 Compose 配置：$compose_source" >&2; exit 1; }
install -m 0644 "$compose_source" "$COMPOSE_FILE"
[ -d "$APP_ROOT/data" ] || { echo "服务器缺少数据目录：$APP_ROOT/data" >&2; exit 1; }

compose=(docker compose --project-name page-to-markdown -f "$COMPOSE_FILE")
previous_image=""
if [ -s "$STATE_FILE" ]; then
  previous_image=$(sed -n '1p' "$STATE_FILE")
else
  previous_image=$(docker inspect page-to-markdown --format '{{.Config.Image}}' 2>/dev/null || true)
fi

if systemctl_run is-active --quiet page-to-markdown 2>/dev/null; then
  NATIVE_WAS_ACTIVE=1
  # 停止旧进程，释放 3000 端口后再启动容器。
  systemctl_run disable --now page-to-markdown
fi

DOCKER_CONFIG_DIR=$(mktemp -d "${DEPLOY_ROOT}/.docker.XXXXXX")
chmod 700 "$DOCKER_CONFIG_DIR"
export DOCKER_CONFIG="$DOCKER_CONFIG_DIR"
export APP_IMAGE

if [ -n "${GHCR_READ_TOKEN:-}" ]; then
  : "${GHCR_USERNAME:=github-actions}"
  # Token 通过标准输入传给 Docker，不出现在进程参数和日志中。
  printf '%s' "$GHCR_READ_TOKEN" | docker login ghcr.io -u "$GHCR_USERNAME" --password-stdin >/dev/null
fi

if ! "${compose[@]}" pull app; then
  rollback || true
  exit 1
fi
if ! "${compose[@]}" up -d --force-recreate --remove-orphans app; then
  rollback || true
  exit 1
fi

healthy=0
for attempt in $(seq 1 30); do
  if curl --fail --silent --show-error --max-time 5 http://127.0.0.1:3000/api/health >/dev/null; then
    healthy=1
    break
  fi
  sleep 2
done

if [ "$healthy" -ne 1 ]; then
  rollback || true
  exit 1
fi

if [ -n "$previous_image" ]; then
  printf '%s\n' "$previous_image" > "$PREVIOUS_STATE_FILE"
fi
printf '%s\n' "$APP_IMAGE" > "$STATE_FILE"
DEPLOYMENT_SUCCEEDED=1
echo "部署成功：$APP_IMAGE"
