"""Local Windows credentials, scoped to a workspace profile and audited school login origins."""

import json
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass

CAS = "authserver.eitech.edu.cn"
PRINT = "papercut.eitech.edu.cn"
VAULT = "EIT Agent / official school CAS"


@dataclass(frozen=True, repr=False)
class BrowserGrant:
    uid: str
    device: str
    student: str
    unlock: Callable[[], str]


request_grant = ContextVar("campus_browser_grant", default=None)


def browser_grant(uid):
    grant = request_grant.get()
    return grant if grant and grant.uid == uid else None


def _device_key(uid):
    return f"EIT Agent / campus login / {uid}"


def save_login(uid, student, password):
    from keyring.backends.Windows import WinVaultKeyring

    record = {"student": student, "password": password, "hosts": [CAS, PRINT]}
    vault = WinVaultKeyring()
    vault.persist = "local machine"
    vault.set_password(_device_key(uid), uid, json.dumps(record, ensure_ascii=False))


def credential_for(uid, host):
    if host not in (CAS, PRINT):
        return None
    if grant := browser_grant(uid):
        return grant.student, grant.unlock()
    from keyring.backends.Windows import WinVaultKeyring

    vault = WinVaultKeyring()
    secret = vault.get_password(_device_key(uid), uid)
    if not secret and host == CAS:
        secret = vault.get_password(VAULT, uid)
    if not secret:
        return None
    data = json.loads(secret)
    # Earlier versions requested permission for CAS only.
    if host in data.get("hosts", [CAS]):
        return data["student"], data["password"]
    return None


def forget_login(uid):
    from keyring.backends.Windows import WinVaultKeyring

    vault = WinVaultKeyring()
    for target in (_device_key(uid), VAULT):
        if vault.get_password(target, uid) is not None:
            vault.delete_password(target, uid)
