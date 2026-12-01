"""Core unit tests for {{PACKAGE_NAME}}."""

import unittest

from {{PYTHON_PACKAGE}} import HealthStatus, check_health


class HealthTests(unittest.TestCase):
    def test_check_health_returns_ok(self) -> None:
        result = check_health("{{PACKAGE_NAME}}")
        self.assertEqual(result, HealthStatus(service="{{PACKAGE_NAME}}", ok=True))

    def test_check_health_rejects_blank_service(self) -> None:
        with self.assertRaises(ValueError):
            check_health("   ")


if __name__ == "__main__":
    unittest.main()
