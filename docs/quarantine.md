# Quarantine edits

FlakeHound quarantines a flaky test with a small, reversible edit that carries an expiry date and, when there is one, the tracking issue: `flakehound: quarantined until YYYY-MM-DD (#issue)`. Un-quarantine removes exactly what was added, byte for byte, and never touches a skip someone wrote by hand. The editors live in `src/quarantine/`.

| Framework | Edit |
| --- | --- |
| Jest, Vitest | `test.skip(…)` / `it.skip(…)` with a `// flakehound: …` comment above it |
| Go | `t.Skip("flakehound: …")` as the first statement of the test |
| pytest | `@pytest.mark.skip(reason="flakehound: …")` right above the `def` |
| pytest, file without `import pytest` | a line in `quarantine.txt` (below) |

## pytest files without `import pytest`

A `@pytest.mark.skip` decorator needs `pytest` imported at module level before the test, or the module fails with a `NameError`. FlakeHound does not add imports, so for those files `quarantineTest` returns the code `use_list`, and the test goes on a quarantine list instead: `addToQuarantineList(list, pytestNodeId(path, name), mark)` adds a line and `removeFromQuarantineList(list, nodeId)` removes it again.

The list is a text file of pytest node ids, `quarantine.txt` next to the `conftest.py` at the pytest rootdir. Each entry is one line, and everything after `#` is a note:

```text
# Tests skipped on CI. Lines FlakeHound wrote end with its note; others are yours.
tests/test_db.py::TestPool::test_retry  # flakehound: quarantined until 2027-01-31 (#42)
tests/test_api.py::test_upload[large]  # flakehound: quarantined until 2027-02-15
tests/test_slow.py::test_report  # skipped by hand, see #17
```

Each entry names one test: an entry without parameters skips every parametrised case of that test, and `test_x[1]` skips only that case. An entry for a class or a file (`tests/test_db.py::TestPool`) skips nothing. FlakeHound only removes lines in exactly the form it writes, and refuses node ids holding `#`, a line break or another control character.

Add this to the `conftest.py` at the pytest rootdir (merge it into an existing `pytest_collection_modifyitems` hook if you have one) so pytest skips the listed tests:

```python
from pathlib import Path

import pytest

QUARANTINE_LIST = Path(__file__).with_name("quarantine.txt")


def pytest_collection_modifyitems(config, items):
    if not QUARANTINE_LIST.is_file():
        return
    notes = {}
    for line in QUARANTINE_LIST.read_text(encoding="utf-8-sig").split("\n"):
        node_id, _, note = line.partition("#")
        if node_id.strip():
            notes[node_id.strip()] = note.strip() or "quarantined"
    for item in items:
        # Parameters start at the first "[" after the file: a parameter id may hold "::".
        path, sep, name = item.nodeid.partition("::")
        reason = notes.get(item.nodeid) or notes.get(path + sep + name.split("[", 1)[0])
        if reason:
            item.add_marker(pytest.mark.skip(reason=reason))
```
