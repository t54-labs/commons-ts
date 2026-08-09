# Frozen Python compatibility oracle

`agent-commons-0.4.0-88fafd.tar.gz` is a deterministic reduced source archive
from product commit `88fafd0063ecfb66eb8230ffeafa5cbefa2df353` in the private
`t54-labs/commons` source repository.

SHA-256:

```text
3efdc3261b3e862ba1774f13202cd77aa63eb0cad65576fbda5e54c4ac5d8ae2
```

The archive contains only `pyproject.toml`, `PYPI.md`, `LICENSE`, `NOTICE`, and
the `commons` Python package. It excludes repository metadata, tests, runtime
state, credentials, deployment configuration, Console assets, videos, and
internal data.

It exists because the published PyPI 0.4.0 wheel predates the frozen rewrite
baseline despite having the same package version. Do not replace this artifact
with a PyPI download or a moving branch.

An authorized maintainer with the source repository can reproduce it with:

```bash
git -C /path/to/commons archive \
  --format=tar.gz \
  --prefix=commons-python-oracle/ \
  88fafd0063ecfb66eb8230ffeafa5cbefa2df353 \
  pyproject.toml PYPI.md LICENSE NOTICE commons \
  -o agent-commons-0.4.0-88fafd.tar.gz
```

The M7 gate verifies both this archive digest and the installed module
fingerprint. The archive is not shipped in the npm package. It remains frozen
test infrastructure for as long as the declared Python compatibility line is
supported; it does not imply a Python retirement milestone.

CI and maintainers install this archive only through the verified TypeScript
bootstrap documented in the
[frozen Python oracle boundary](../../docs/testing/python-oracle-boundary.md).
The bootstrap requires an explicit Python 3.11 executable, writes outside the
repository, validates the installed source digest, and removes partial state on
failure.
