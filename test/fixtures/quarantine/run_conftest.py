"""Runs the conftest.py snippet from docs/quarantine.md without pytest, for list.test.ts.

Usage: python3 -I -B run_conftest.py <dir holding conftest.py and quarantine.txt>, with a JSON
list of node ids on stdin. Prints a JSON object of the node ids the hook skipped and their reasons.
"""
import importlib.util
import json
import os
import sys
import types


class Mark:
    def skip(self, reason):
        return reason


class Item:
    def __init__(self, nodeid):
        self.nodeid = nodeid
        self.reason = None

    def add_marker(self, marker):
        self.reason = marker


fake_pytest = types.ModuleType("pytest")
fake_pytest.mark = Mark()
sys.modules["pytest"] = fake_pytest

spec = importlib.util.spec_from_file_location("conftest", os.path.join(sys.argv[1], "conftest.py"))
conftest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(conftest)
items = [Item(nodeid) for nodeid in json.load(sys.stdin)]
conftest.pytest_collection_modifyitems(None, items)
print(json.dumps({item.nodeid: item.reason for item in items if item.reason is not None}))
