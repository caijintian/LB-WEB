"""Independent MASTER_KEY AES-256-GCM encryption for SSH keys, passwords, and SSL private keys."""

import base64
import hashlib
import logging
import os
from typing import List, Optional

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..config import settings

logger = logging.getLogger(__name__)


class CryptoService:
    def __init__(self, master_key: str, fallback_keys: Optional[List[str]] = None) -> None:
        key_bytes = hashlib.sha256(master_key.encode("utf-8")).digest()
        self._aesgcm = AESGCM(key_bytes)
        self._fallbacks: List[AESGCM] = []
        for fk in fallback_keys or []:
            fk_s = (fk or "").strip()
            if fk_s and fk_s != master_key:
                self._fallbacks.append(AESGCM(hashlib.sha256(fk_s.encode("utf-8")).digest()))

    def encrypt(self, plaintext: Optional[str]) -> Optional[str]:
        if plaintext is None or plaintext == "":
            return None
        nonce = os.urandom(12)
        ct = self._aesgcm.encrypt(nonce, plaintext.encode("utf-8"), None)
        return "v1:" + base64.b64encode(nonce + ct).decode("ascii")

    def decrypt(self, stored: Optional[str]) -> Optional[str]:
        if not stored:
            return None
        if not stored.startswith("v1:"):
            return stored
        try:
            raw = base64.b64decode(stored[3:])
            if len(raw) < 13:
                return None
            nonce, ct = raw[:12], raw[12:]
        except Exception:
            logger.warning("Failed to base64-decode encrypted secret")
            return None

        for cipher in [self._aesgcm, *self._fallbacks]:
            try:
                return cipher.decrypt(nonce, ct, None).decode("utf-8")
            except (InvalidTag, ValueError):
                continue
        logger.warning("Failed to decrypt secret with configured MASTER_KEY (InvalidTag)")
        return None


crypto_service = CryptoService(
    settings.master_key,
    fallback_keys=[settings.previous_master_key] if settings.previous_master_key else [],
)
