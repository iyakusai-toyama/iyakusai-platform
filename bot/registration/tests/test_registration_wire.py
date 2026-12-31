"""registration.py: 登録コードの封筒の検査（期限）。値は合成だけ。"""

import datetime as dt
import importlib.util
import sys
import types
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "src" / "iyakusai_registration_runtime" / "registration.py"
ORIGIN = "https://task.example.invalid"
GUILD = "1000000000000000001"
USER = "1000000000000001002"
NOW = 1_800_000_000.0


def load():
    """site.json と Discord の SDK なしで registration.py だけを読み込む。"""
    names = ("wire_pkg", "wire_pkg.policy", "iyakusai_dm_sdk", "iyakusai_dm_sdk.sdk_transport")
    saved = {name: sys.modules.get(name) for name in names}
    modules = {name: types.ModuleType(name) for name in names}
    modules["wire_pkg"].__path__ = []
    modules["wire_pkg.policy"].FIXED_GUILD_ID = GUILD
    modules["iyakusai_dm_sdk.sdk_transport"].DiscordSDKTransport = object
    modules["iyakusai_dm_sdk.sdk_transport"]._safe_label = lambda value: value == "医薬祭"
    sys.modules.update(modules)
    try:
        spec = importlib.util.spec_from_file_location("wire_pkg.registration", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module


def iso(stamp):
    return dt.datetime.fromtimestamp(stamp, dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def envelope(seconds):
    """アプリ（service.ts の issueRegistration）が送る形。"""
    return {
        "kind": "registration_code",
        "deliveryId": "dl_" + "0" * 32,
        "template": "password_setup_code_v2",
        "purpose": "password_setup",
        "audience": ORIGIN,
        "recipient": {"discordUserId": USER, "linkId": f"dcg:{GUILD}:{USER}", "linkVersion": 1},
        "code": "01234567",
        "expiresAt": iso(NOW + seconds),
        "context": {
            "serviceLabel": "医薬祭",
            "requestedAt": iso(NOW),
            "initialLoginId": "iy-00000002",
            "registrationUrl": ORIGIN + "/register",
        },
    }


class RegistrationWireTests(unittest.TestCase):
    def setUp(self):
        self.validate = load().validate_registration

    def test_code_of_thirty_minutes_passes(self):
        self.assertIn(b'"code":"01234567"', self.validate(envelope(30 * 60), ORIGIN, NOW))

    def test_code_of_the_earlier_app_passes(self):
        # アプリを先に戻しても（5 分のコード）、そのまま届けられる。
        self.assertIn(b'"code":"01234567"', self.validate(envelope(5 * 60), ORIGIN, NOW))

    def test_longer_or_expired_code_is_refused(self):
        for seconds in (30 * 60 + 1, 0, -1):
            with self.subTest(seconds=seconds), self.assertRaisesRegex(ValueError, "invalid time"):
                self.validate(envelope(seconds), ORIGIN, NOW)


if __name__ == "__main__":
    unittest.main()
