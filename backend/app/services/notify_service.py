"""Webhook alert dispatcher for WeCom, DingTalk, Feishu, and generic HTTP endpoints with SSRF guard and result checks."""

import ipaddress
import json
import logging
import socket
import threading
from typing import Tuple
from urllib.parse import urlparse

import requests
from sqlalchemy.orm import Session

from ..models import NotifyChannel
from .crypto_service import crypto_service

logger = logging.getLogger("openlb.notify")


def _is_forbidden_webhook_ip(ip_obj) -> bool:
    return bool(
        ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_unspecified
    )


def validate_webhook_url(url: str) -> str:
    """Validate webhook URL scheme and block SSRF targets (loopback, link-local, cloud metadata 169.254.169.254)."""
    clean = (url or "").strip()
    parsed = urlparse(clean)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Webhook 地址仅支持 http:// 或 https:// 协议")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("Webhook 地址缺少有效主机名")
    if host in ("localhost", "localhost.localdomain", "metadata.google.internal"):
        raise ValueError("Webhook 地址不允许指向本机或云元数据服务")
    try:
        ip_obj = ipaddress.ip_address(host)
        if _is_forbidden_webhook_ip(ip_obj):
            raise ValueError("Webhook 地址不允许指向回环地址或链路本地/元数据网段")
    except ValueError as exc:
        if "Webhook 地址" in str(exc):
            raise
        # Hostname: best-effort DNS check to block hostnames resolving to loopback/metadata IPs
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
            for info in infos:
                addr = info[4][0]
                try:
                    ip_obj = ipaddress.ip_address(addr)
                    if _is_forbidden_webhook_ip(ip_obj):
                        raise ValueError("Webhook 主机名解析指向被禁止的回环或元数据 IP")
                except ValueError as inner_exc:
                    if "Webhook" in str(inner_exc):
                        raise
        except OSError:
            # Allow offline DNS resolution failure during configuration; send_webhook_sync will report connectivity error
            pass
    return clean


def send_webhook_sync(channel_type: str, url: str, title: str, text: str) -> Tuple[bool, str]:
    """Send a synchronous webhook request and verify HTTP status + vendor API errcode/code."""
    try:
        safe_url = validate_webhook_url(url)
    except ValueError as exc:
        return False, str(exc)

    if channel_type in ("wecom", "dingtalk"):
        payload = {"msgtype": "text", "text": {"content": f"[{title}]\n{text}"}}
    elif channel_type == "feishu":
        payload = {"msg_type": "text", "content": {"text": f"[{title}]\n{text}"}}
    else:
        payload = {"title": title, "message": text, "text": f"[{title}]\n{text}"}

    try:
        resp = requests.post(
            safe_url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            timeout=5,
            allow_redirects=False,
        )
        if not (200 <= resp.status_code < 300):
            return False, f"HTTP {resp.status_code}: {(resp.text or '')[:180]}"
        if channel_type in ("wecom", "dingtalk", "feishu"):
            try:
                body = resp.json()
                if isinstance(body, dict):
                    if "errcode" in body and int(body.get("errcode", 0)) != 0:
                        return False, f"errcode={body.get('errcode')} {body.get('errmsg', '')}"
                    if "code" in body and int(body.get("code", 0)) != 0:
                        return False, f"code={body.get('code')} {body.get('msg', '')}"
            except ValueError:
                pass
        return True, f"HTTP {resp.status_code}"
    except Exception as exc:
        return False, str(exc)


def dispatch_alert(db: Session, event_kind: str, title: str, detail: str) -> None:
    """Dispatch event alerts asynchronously to matching enabled notification channels."""
    channels = db.query(NotifyChannel).filter(NotifyChannel.enabled.is_(True)).all()
    for ch in channels:
        matched = (
            (event_kind == "drift" and ch.on_drift)
            or (event_kind == "failover" and ch.on_failover)
            or (event_kind == "publish_fail" and ch.on_publish_fail)
        )
        if not matched:
            continue
        url = crypto_service.decrypt(ch.webhook_url_enc)
        if not url:
            continue

        def _worker(ctype: str, target_url: str, ch_name: str) -> None:
            ok, msg = send_webhook_sync(ctype, target_url, title, detail)
            if not ok:
                logger.warning("Webhook channel %s dispatch failed: %s", ch_name, msg)

        threading.Thread(
            target=_worker,
            args=(ch.channel_type, url, ch.name),
            daemon=True,
        ).start()
