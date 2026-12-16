#!/usr/bin/env bash
set -euo pipefail

# 同一实例只允许一个预热脚本写入模型目录，子进程不继承锁。
if [ "${CUTDESK_BOOT_LOCKED:-0}" != 1 ]; then
    exec flock -n -E 75 -o /tmp/cutdesk-bootstrap.lock env CUTDESK_BOOT_LOCKED=1 bash "$0" "$@"
fi
export NO_PROXY="localhost,127.0.0.1"
export no_proxy="localhost,127.0.0.1"

COMFY_PORT="${COMFY_PORT:-8188}"
RCLONE_CONF="/tmp/rclone.conf"
DRIVE_HELPER="/tmp/cutdesk_drive_v3.py"
RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
DRIVE_ENGINE_ROOT="${DRIVE_ENGINE_ROOT:-CutDesk/ComfyUI}"
DRIVE_PROJECTS_ROOT="${DRIVE_PROJECTS_ROOT:-CutDesk/Projects}"
AUTO_CACHE_HF_TO_DRIVE="${AUTO_CACHE_HF_TO_DRIVE:-0}"
PROJECT_ID="${PROJECT_ID:-}"
REQUIRED_MODELS="${REQUIRED_MODELS:-}"
HF_MODEL_URLS_JSON="${HF_MODEL_URLS_JSON:-}"

log() { echo "[bootstrap_gpu $(date -u +%H:%M:%SZ)] $*"; }

# 写入零第三方依赖的纯 Python Google Drive REST API v3 客户端（避免在 Colab VM 内运行 rclone 触发风控回收）
write_drive_helper() {
    cat > "$DRIVE_HELPER" <<'PY'
import configparser, json, os, sys, time, urllib.error, urllib.parse, urllib.request

CONF_PATH = os.environ.get("RCLONE_CONF", "/tmp/rclone.conf")
REMOTE_NAME = os.environ.get("RCLONE_REMOTE", "gdrive")
TOKEN_CACHE = "/tmp/cutdesk_drive_v3_token.json"
API_BASE = "https://www.googleapis.com/drive/v3/files"
UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3/files"
FOLDER_MIME = "application/vnd.google-apps.folder"


def load_section():
    cfg = configparser.RawConfigParser()
    cfg.read(CONF_PATH, encoding="utf-8")
    if REMOTE_NAME not in cfg:
        raise RuntimeError(f"rclone.conf 缺少配置段 [{REMOTE_NAME}]")
    sec = cfg[REMOTE_NAME]
    tok = json.loads(sec.get("token", "{}") or "{}")
    return {
        "client_id": sec.get("client_id", "").strip(),
        "client_secret": sec.get("client_secret", "").strip(),
        "team_drive": sec.get("team_drive", "").strip(),
        "root_folder_id": sec.get("root_folder_id", "").strip(),
        "access_token": str(tok.get("access_token") or "").strip(),
        "refresh_token": str(tok.get("refresh_token") or "").strip(),
    }


def get_access_token(sec, force_refresh=False):
    now = time.time()
    if not force_refresh and os.path.isfile(TOKEN_CACHE):
        try:
            cached = json.load(open(TOKEN_CACHE, "r", encoding="utf-8"))
            if cached.get("access_token") and float(cached.get("expires_at", 0)) - now > 120:
                return cached["access_token"]
        except Exception:
            pass
    if sec["refresh_token"] and sec["client_id"] and sec["client_secret"]:
        body = urllib.parse.urlencode({
            "client_id": sec["client_id"],
            "client_secret": sec["client_secret"],
            "refresh_token": sec["refresh_token"],
            "grant_type": "refresh_token",
        }).encode("utf-8")
        req = urllib.request.Request(
            "https://oauth2.googleapis.com/token",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        token = data["access_token"]
        expires_in = int(data.get("expires_in", 3500))
        try:
            with open(TOKEN_CACHE, "w", encoding="utf-8") as f:
                json.dump({"access_token": token, "expires_at": now + expires_in}, f)
            os.chmod(TOKEN_CACHE, 0o600)
        except Exception:
            pass
        return token
    if sec["access_token"]:
        return sec["access_token"]
    raise RuntimeError("Drive OAuth 凭据缺少可用的 access_token 或 refresh_token/client_id/client_secret")


def api_json(sec, url, method="GET", body=None, content_type=None):
    for attempt in range(3):
        token = get_access_token(sec, force_refresh=(attempt == 1))
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        if content_type:
            headers["Content-Type"] = content_type
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as e:
            if e.code == 401 and attempt == 0:
                continue
            if e.code in (429, 500, 502, 503, 504) and attempt < 2:
                time.sleep(2 * (attempt + 1))
                continue
            raise


def esc_q(val):
    return val.replace("\\", "\\\\").replace("'", "\\'")


def list_children(sec, parent_id, name=None, only_folder=False):
    parts = [f"'{parent_id}' in parents", "trashed=false"]
    if name is not None:
        parts.append(f"name='{esc_q(name)}'")
    if only_folder:
        parts.append(f"mimeType='{FOLDER_MIME}'")
    params = {
        "q": " and ".join(parts),
        "fields": "nextPageToken,files(id,name,size,mimeType)",
        "pageSize": "200",
        "supportsAllDrives": "true",
        "includeItemsFromAllDrives": "true",
    }
    if sec["team_drive"]:
        params["corpora"] = "drive"
        params["driveId"] = sec["team_drive"]
    items = []
    page_token = None
    for _ in range(10):
        if page_token:
            params["pageToken"] = page_token
        data = api_json(sec, f"{API_BASE}?{urllib.parse.urlencode(params)}")
        items.extend(data.get("files") or [])
        page_token = data.get("nextPageToken")
        if not page_token:
            break
    return items


def resolve_path(sec, rel_path):
    segs = [s for s in rel_path.replace("\\", "/").strip("/").split("/") if s and s not in (".", "..")]
    parent = sec["root_folder_id"] or sec["team_drive"] or "root"
    if not segs:
        return {"id": parent, "name": "", "mimeType": FOLDER_MIME}
    cur = None
    for idx, seg in enumerate(segs):
        is_last = idx == len(segs) - 1
        found = list_children(sec, parent, name=seg, only_folder=(not is_last))
        if not found:
            return None
        cur = found[0]
        parent = cur["id"]
    return cur


def fmt_size(num_bytes):
    if num_bytes >= 1024 ** 3:
        return f"{num_bytes / (1024 ** 3):.3f} GiB"
    return f"{num_bytes / (1024 ** 2):.3f} MiB"


def download_file(sec, rel_path, dest_path):
    meta = resolve_path(sec, rel_path)
    if not meta or meta.get("mimeType") == FOLDER_MIME:
        sys.exit(2)
    fid = meta["id"]
    total = int(meta.get("size") or 0)
    os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
    url = f"{API_BASE}/{urllib.parse.quote(fid)}?alt=media&supportsAllDrives=true"
    done = 0
    t0 = time.time()
    last_log = t0
    with open(dest_path, "wb") as out:
        for attempt in range(4):
            token = get_access_token(sec, force_refresh=(attempt > 0))
            headers = {"Authorization": f"Bearer {token}"}
            if done > 0:
                headers["Range"] = f"bytes={done}-"
            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=60) as resp:
                    if done > 0 and resp.status != 206:
                        out.seek(0)
                        out.truncate(0)
                        done = 0
                    while True:
                        chunk = resp.read(4 * 1024 * 1024)
                        if not chunk:
                            break
                        out.write(chunk)
                        done += len(chunk)
                        now = time.time()
                        if now - last_log >= 8.0:
                            elapsed = max(0.1, now - t0)
                            speed_mib = done / elapsed / (1024 ** 2)
                            if total > 0:
                                pct = min(100, int(done * 100 / total))
                                rem_sec = max(0, int((total - done) / max(1.0, done / elapsed)))
                                print(f"  {fmt_size(done)} / {fmt_size(total)}, {pct}%, {speed_mib:.3f} MiB/s, ETA {rem_sec}s", flush=True)
                            else:
                                print(f"  {fmt_size(done)}, {speed_mib:.3f} MiB/s", flush=True)
                            last_log = now
                break
            except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as e:
                code = getattr(e, "code", None)
                if code in (400, 403, 404) or attempt >= 3:
                    raise
                time.sleep(2 * (attempt + 1))
    elapsed = max(0.1, time.time() - t0)
    speed_mib = done / elapsed / (1024 ** 2)
    if total > 0:
        print(f"  {fmt_size(done)} / {fmt_size(total)}, 100%, {speed_mib:.3f} MiB/s, ETA 0s", flush=True)


def sync_json_dir(sec, rel_dir, local_dir):
    folder = resolve_path(sec, rel_dir)
    if not folder or folder.get("mimeType") != FOLDER_MIME:
        return
    os.makedirs(local_dir, exist_ok=True)
    for item in list_children(sec, folder["id"]):
        name = item.get("name") or ""
        if not name.endswith(".json") or item.get("mimeType") == FOLDER_MIME:
            continue
        url = f"{API_BASE}/{urllib.parse.quote(item['id'])}?alt=media&supportsAllDrives=true"
        token = get_access_token(sec)
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = resp.read()
        with open(os.path.join(local_dir, name), "wb") as f:
            f.write(data)


def ensure_folder_path(sec, rel_dir):
    segs = [s for s in rel_dir.replace("\\", "/").strip("/").split("/") if s and s not in (".", "..")]
    parent = sec["root_folder_id"] or sec["team_drive"] or "root"
    for seg in segs:
        found = list_children(sec, parent, name=seg, only_folder=True)
        if found:
            parent = found[0]["id"]
            continue
        meta = json.dumps({"name": seg, "mimeType": FOLDER_MIME, "parents": [parent]}).encode("utf-8")
        created = api_json(sec, f"{API_BASE}?supportsAllDrives=true&fields=id,name", method="POST", body=meta, content_type="application/json")
        parent = created["id"]
    return parent


def upload_file(sec, local_path, rel_path):
    if not os.path.isfile(local_path):
        raise RuntimeError(f"待上传文件不存在: {local_path}")
    norm = rel_path.replace("\\", "/").strip("/")
    parent_rel, file_name = os.path.split(norm)
    parent_id = ensure_folder_path(sec, parent_rel)
    if list_children(sec, parent_id, name=file_name, only_folder=False):
        print(f"  Drive 已存在 {file_name}，跳过重复回写。", flush=True)
        return
    total = os.path.getsize(local_path)
    init_url = f"{UPLOAD_BASE}?uploadType=resumable&supportsAllDrives=true"
    init_meta = json.dumps({"name": file_name, "parents": [parent_id]}).encode("utf-8")
    token = get_access_token(sec)
    init_req = urllib.request.Request(
        init_url,
        data=init_meta,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": "application/octet-stream",
            "X-Upload-Content-Length": str(total),
        },
        method="POST",
    )
    with urllib.request.urlopen(init_req, timeout=30) as resp:
        upload_uri = resp.headers.get("Location")
    if not upload_uri:
        raise RuntimeError("Drive Resumable Upload 未返回 Location 上传会话地址")
    chunk_size = 8 * 1024 * 1024
    offset = 0
    with open(local_path, "rb") as f:
        while offset < total:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            end = offset + len(chunk) - 1
            for attempt in range(3):
                req = urllib.request.Request(
                    upload_uri,
                    data=chunk,
                    headers={
                        "Content-Length": str(len(chunk)),
                        "Content-Range": f"bytes {offset}-{end}/{total}",
                    },
                    method="PUT",
                )
                try:
                    with urllib.request.urlopen(req, timeout=120) as resp:
                        if resp.status in (200, 201):
                            offset = total
                    break
                except urllib.error.HTTPError as e:
                    if e.code == 308:
                        offset = end + 1
                        break
                    if e.code in (429, 500, 502, 503, 504) and attempt < 2:
                        time.sleep(2 * (attempt + 1))
                        continue
                    raise
            else:
                raise RuntimeError(f"上传分片失败: {file_name}")
            if offset < end + 1:
                offset = end + 1
    print(f"  已回存至 Google Drive: {norm} ({fmt_size(total)})", flush=True)


def main():
    if len(sys.argv) < 3:
        sys.exit(1)
    cmd = sys.argv[1]
    sec = load_section()
    if cmd == "check":
        meta = resolve_path(sec, sys.argv[2])
        sys.exit(0 if meta else 2)
    if cmd == "download":
        download_file(sec, sys.argv[2], sys.argv[3])
        return
    if cmd == "upload":
        upload_file(sec, sys.argv[2], sys.argv[3])
        return
    if cmd == "sync_json_dir":
        sync_json_dir(sec, sys.argv[2], sys.argv[3])
        return
    sys.exit(1)


if __name__ == "__main__":
    main()
PY
}

drive_cmd() {
    RCLONE_CONF="$RCLONE_CONF" RCLONE_REMOTE="$RCLONE_REMOTE" python3 "$DRIVE_HELPER" "$@"
}

resolve_hf_url() {
    local rel="$1"
    if [ -n "$HF_MODEL_URLS_JSON" ]; then
        local found
        found="$(python3 - "$rel" <<'PY' 2>/dev/null || true
import json, os, sys
rel = sys.argv[1]
try:
    mapping = json.loads(os.environ.get("HF_MODEL_URLS_JSON", "{}") or "{}")
    print(mapping.get(rel, ""))
except Exception:
    pass
PY
)"
        if [ -n "$found" ]; then
            echo "$found"
            return 0
        fi
    fi
    case "$rel" in
        loras/minimax_h3_fl2v_turbo_8step_v1.2_768p_comfyui_bf16.safetensors)
            echo "https://huggingface.co/lightx2v/Minimax-h3-Turbo/resolve/main/minimax_h3_fl2v_turbo_8step_v1.2_768p_comfyui_bf16.safetensors"
            ;;
        loras/minimax_h3_fl2v_turbo_4step_v1.3_768p_comfyui_bf16.safetensors)
            echo "https://huggingface.co/lightx2v/Minimax-h3-Turbo/resolve/main/minimax_h3_fl2v_turbo_4step_v1.3_768p_comfyui_bf16.safetensors"
            ;;
        loras/minimax_h3_turbo_v4_step600_ema_pruned_comfyui.safetensors)
            echo "https://huggingface.co/drbaph/MiniMax-H3-Turbo-Lora-ComfyUI/resolve/main/minimax_h3_turbo_v4_step600_ema_pruned_comfyui.safetensors"
            ;;
        loras/minimax_h3_ref2v_turbo_fusion_8step_v1.0_lite_r32_pruned_comfyui.safetensors)
            echo "https://huggingface.co/lightx2v/Minimax-H3-Turbo-Fusion/resolve/main/pruned/minimax_h3_ref2v_turbo_fusion_8step_v1.0_lite_r32_pruned_comfyui.safetensors"
            ;;
        loras/minimax_h3_ref2v_turbo_fusion_4step_v1.0_lite_r32_pruned_comfyui.safetensors)
            echo "https://huggingface.co/lightx2v/Minimax-H3-Turbo-Fusion/resolve/main/pruned/minimax_h3_ref2v_turbo_fusion_4step_v1.0_lite_r32_pruned_comfyui.safetensors"
            ;;
        *)
            echo ""
            ;;
    esac
}

ensure_model_file() {
    local rel="$1"
    local idx="$2"
    local total="$3"
    local dest="/content/ComfyUI/models/$rel"
    local base_name
    base_name="$(basename "$rel")"

    if [ -s "$dest" ]; then
        log "[MODEL_PROGRESS ${idx}/${total}] 已在本地缓存: ${base_name}"
        return 0
    fi

    mkdir -p "$(dirname "$dest")"

    if [ "${HAS_DRIVE:-0}" = "1" ] && drive_cmd check "${DRIVE_ENGINE_ROOT}/models/$rel" >/dev/null 2>&1; then
        log "[MODEL_PROGRESS ${idx}/${total}] 正在通过 Google Drive API v3 同步: ${base_name}"
        drive_cmd download "${DRIVE_ENGINE_ROOT}/models/$rel" "${dest}.drivepart"
        [ -s "${dest}.drivepart" ] || { log "ERROR: Drive 下载文件为空: $base_name"; exit 1; }
        mv -f "${dest}.drivepart" "$dest"
        return 0
    fi

    local hf_url
    hf_url="$(resolve_hf_url "$rel")"
    if [ -n "$hf_url" ]; then
        log "[MODEL_PROGRESS ${idx}/${total}] Drive 尚未缓存，正在从 HuggingFace 高速直拉: ${base_name}"
        local tmp_dest="${dest}.hfpart"
        rm -f "$tmp_dest"
        if command -v curl >/dev/null 2>&1; then
            curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 -sS -o "$tmp_dest" "$hf_url" &
        else
            wget -q -O "$tmp_dest" "$hf_url" &
        fi
        local dl_pid=$!
        while kill -0 "$dl_pid" 2>/dev/null; do
            sleep 5
            if [ -f "$tmp_dest" ]; then
                local mb
                mb=$(( $(stat -c%s "$tmp_dest" 2>/dev/null || echo 0) / 1048576 ))
                log "[MODEL_PROGRESS ${idx}/${total}] HuggingFace 下载中 (${base_name}): 已下载 ${mb} MB..."
            fi
        done
        wait "$dl_pid"
        mv -f "$tmp_dest" "$dest"
        [ -s "$dest" ] || { log "ERROR: HuggingFace 下载后文件为空: $dest"; exit 1; }
        local final_mb
        final_mb=$(( $(stat -c%s "$dest" 2>/dev/null || echo 0) / 1048576 ))
        log "[MODEL_PROGRESS ${idx}/${total}] HuggingFace 拉取完成 (${base_name}, ${final_mb} MB)"
        if [ "${HAS_DRIVE:-0}" = "1" ] && [ "${AUTO_CACHE_HF_TO_DRIVE:-0}" = "1" ]; then
            log "[MODEL_PROGRESS ${idx}/${total}] 正在回存权重至 Google Drive 缓存 (${DRIVE_ENGINE_ROOT}/models/${rel})..."
            drive_cmd upload "$dest" "${DRIVE_ENGINE_ROOT}/models/$rel" || log "WARN: 回存 ${base_name} 到 Google Drive 失败（不影响本次开机使用）"
        fi
        return 0
    fi

    log "ERROR: 模型 ${rel} 缺少公开 HuggingFace 直链且未在 Google Drive 中找到；请上传至 Google Drive (${RCLONE_REMOTE}:${DRIVE_ENGINE_ROOT}/models/${rel}) 并配置 rclone.conf"
    exit 1
}

free_comfyui_vram() {
    if curl -sf "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null 2>&1; then
        curl -sf -X POST "http://127.0.0.1:${COMFY_PORT}/free" \
            -H 'Content-Type: application/json' \
            -d '{"unload_models": true, "free_memory": true}' >/dev/null 2>&1 || true
        log "已释放 ComfyUI 旧模型显存与内存缓存 (/free)"
    fi
}

ensure_disk_headroom() {
    local min_free_gb="${MIN_DISK_FREE_GB:-35}"
    python3 - "$min_free_gb" <<'PY'
import shutil, sys
min_free_gb = int(sys.argv[1])

def free_gb():
    return shutil.disk_usage("/content").free / (1024 ** 3)

cur = free_gb()
if cur >= min_free_gb:
    print(f"[bootstrap_gpu] 云端临时盘空间充足：当前剩余 {cur:.1f} GB（保留热缓存以加速工作流切换）")
    sys.exit(0)

print(f"[bootstrap_gpu] WARN: 云端临时盘仅剩 {cur:.1f} GB，低于 {min_free_gb} GB，请检查空间后再同步。")
PY
}

sync_all_required_models() {
    ensure_disk_headroom
    local models_arr=()
    for rel in $REQUIRED_MODELS; do
        models_arr+=("$rel")
    done
    local total="${#models_arr[@]}"
    if [ "$total" -eq 0 ]; then
        log "[STAGE:sync_models] 当前无需额外拉取权重文件，跳过同步。"
        return 0
    fi
    local idx=0
    log "[STAGE:sync_models] 开始同步所选工作流共 ${total} 个权重文件..."
    for rel in "${models_arr[@]}"; do
        idx=$((idx + 1))
        ensure_model_file "$rel" "$idx" "$total"
    done
    for rel in "${models_arr[@]}"; do
        local dest="/content/ComfyUI/models/$rel"
        [ -s "$dest" ] || { log "ERROR: Required model not readable: $dest"; exit 1; }
    done
    log "[STAGE:sync_models] 全部 ${total} 个权重文件校验就绪。"
}

log "[STAGE:upload_scripts] Checking system tools (zstd, ffmpeg, unzip, uv)..."
MISSING_APT=()
command -v zstd >/dev/null 2>&1 || MISSING_APT+=(zstd)
command -v ffmpeg >/dev/null 2>&1 || MISSING_APT+=(ffmpeg)
command -v unzip >/dev/null 2>&1 || MISSING_APT+=(unzip)
if [ "${#MISSING_APT[@]}" -gt 0 ]; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq "${MISSING_APT[@]}"
fi

if ! command -v uv >/dev/null 2>&1 && ! python3 -m uv --version >/dev/null 2>&1; then
    log "Installing uv..."
    python3 -m pip install -q uv
fi

run_uv() {
    if command -v uv >/dev/null 2>&1; then
        uv "$@"
    else
        python3 -m uv "$@"
    fi
}

HAS_DRIVE=0
if [ -f /content/.secrets/rclone.conf ]; then
    cp /content/.secrets/rclone.conf "$RCLONE_CONF"
    chmod 600 "$RCLONE_CONF"
    write_drive_helper
    HAS_DRIVE=1
else
    log "未提供可选 rclone.conf，启用免网盘开源直拉模式（从 HuggingFace 直接下载公开模型）"
fi

sync_custom_workflows() {
    mkdir -p /content/ComfyUI/custom_workflows
    if [ "$HAS_DRIVE" = "1" ] && drive_cmd check "${DRIVE_ENGINE_ROOT}/workflows/custom" >/dev/null 2>&1; then
        log "Syncing custom workflows from ${RCLONE_REMOTE}:${DRIVE_ENGINE_ROOT}/workflows/custom (Drive API v3)..."
        drive_cmd sync_json_dir "${DRIVE_ENGINE_ROOT}/workflows/custom" "/content/ComfyUI/custom_workflows" || true
    fi
}

if [ "$HAS_DRIVE" = "1" ]; then
    log "Verifying Google Drive Engine root (${RCLONE_REMOTE}:${DRIVE_ENGINE_ROOT}) via Drive API v3..."
    drive_cmd check "${DRIVE_ENGINE_ROOT}" >/dev/null 2>&1 || log "WARN: Google Drive 目录暂不可访问，将回退 HuggingFace 直拉模式"
fi

if curl -sf "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null 2>&1 && [ -d /content/ComfyUI/models ]; then
    log "WARM_SESSION_FAST_PATH: ComfyUI 已在 :${COMFY_PORT} 运行，释放旧显存并按需补齐缺失模型..."
    free_comfyui_vram
    sync_custom_workflows
    sync_all_required_models
    log "[STAGE:ready] ComfyUI 热机复用与切换完成 (:${COMFY_PORT})"
    exit 0
fi

if [ "$HAS_DRIVE" = "1" ] && drive_cmd check "${DRIVE_ENGINE_ROOT}/cache/comfy_env_h3.tar.zst" >/dev/null 2>&1; then
    log "[STAGE:upload_scripts] 正在通过 Drive API v3 拉取 ComfyUI 运行时环境包 comfy_env_h3.tar.zst..."
    drive_cmd download "${DRIVE_ENGINE_ROOT}/cache/comfy_env_h3.tar.zst" /tmp/comfy_env_h3.tar.zst
    tar --zstd -xf /tmp/comfy_env_h3.tar.zst -C /content
    rm -f /tmp/comfy_env_h3.tar.zst
else
    log "[STAGE:upload_scripts] 未检测到 Drive 缓存环境包，正在从官方 GitHub 拉取开源 ComfyUI 运行时..."
    if [ ! -f /content/ComfyUI/main.py ]; then
        git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git /content/ComfyUI
    fi
    grep -viE '^(torch|torchvision|torchaudio|triton|nvidia[-_])([[:space:]=<>!~;\[]|$)' /content/ComfyUI/requirements.txt > /content/ComfyUI/requirements_non_torch.txt || cp /content/ComfyUI/requirements.txt /content/ComfyUI/requirements_non_torch.txt
    run_uv pip install --system -q -r /content/ComfyUI/requirements_non_torch.txt
fi

log "Python version: $(python3 --version)"
SAFE_WHLS=()
shopt -s nullglob
for whl in /content/ComfyUI/.wheelhouse/*.whl; do
    base="$(basename "$whl" | tr '[:upper:]' '[:lower:]')"
    case "$base" in
        torch-*|torchvision-*|torchaudio-*|triton-*|nvidia[-_]*) ;;
        *) SAFE_WHLS+=("$whl") ;;
    esac
done
shopt -u nullglob

if [ "${#SAFE_WHLS[@]}" -gt 0 ]; then
    if ! run_uv pip install --system --no-deps --no-index --find-links /content/ComfyUI/.wheelhouse "${SAFE_WHLS[@]}"; then
        log "WARN: Cached wheel install hit ABI mismatch; falling back to filtered requirements_non_torch.txt"
        grep -viE '^(torch|torchvision|torchaudio|triton|nvidia[-_])([[:space:]=<>!~;\[]|$)' /content/ComfyUI/requirements.txt > /content/ComfyUI/requirements_non_torch.txt || cp /content/ComfyUI/requirements.txt /content/ComfyUI/requirements_non_torch.txt
        run_uv pip install --system -r /content/ComfyUI/requirements_non_torch.txt
    fi
fi
run_uv pip install --system -q color-matcher scipy matplotlib || true

sync_custom_workflows
mkdir -p /content/ComfyUI/models/{checkpoints,diffusion_models,text_encoders,vae,loras,latent_upscale_models,controlnet,model_patches,embeddings,geometry_estimation}
sync_all_required_models

pkill -f "ComfyUI/main.py.*--port ${COMFY_PORT}" 2>/dev/null || true
sleep 1

log "[STAGE:start_comfyui] 正在启动 ComfyUI 服务 (127.0.0.1:${COMFY_PORT})..."
: > /tmp/comfyui_8188.log
PYTHONUNBUFFERED=1 nohup python3 -u /content/ComfyUI/main.py \
    --listen 127.0.0.1 \
    --port "${COMFY_PORT}" \
    --dont-print-server \
    --disable-mmap \
    --disable-pinned-memory \
    --enable-cors-header \
    </dev/null >/tmp/comfyui_8188.log 2>&1 &
COMFY_PID=$!
disown "$COMFY_PID" 2>/dev/null || true

for i in $(seq 1 90); do
    if curl -sf "http://127.0.0.1:${COMFY_PORT}/system_stats" >/dev/null 2>&1; then
        log "[STAGE:ready] ComfyUI ready on :${COMFY_PORT} (pid=$COMFY_PID, took ~$((i * 2))s)"
        exit 0
    fi
    if ! kill -0 "$COMFY_PID" 2>/dev/null; then
        log "ERROR: ComfyUI exited early! Last 60 log lines:"
        tail -n 60 /tmp/comfyui_8188.log || true
        exit 1
    fi
    if [ $((i % 5)) -eq 0 ]; then
        log "[STAGE:start_comfyui] 等待 ComfyUI 加载节点中... (已等待 $((i * 2))s)"
    fi
    sleep 2
done

log "ERROR: ComfyUI readiness timeout after 180s. Last 60 log lines:"
tail -n 60 /tmp/comfyui_8188.log || true
exit 1
