# Security and distribution

## Security model and deployment limitations

ChessReplay is intended for localhost development. The browser port binds to loopback by default; PostgreSQL and Redis are not published in the full stack. There is no authentication or authorization: a Chess.com username does not prove account ownership, and a learner ID grants access to its progress. Do not expose this setup to untrusted networks. `VITE_*` values are public.

The runtime image bundles the unmodified official [Stockfish 19 release
binaries and matching source](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19).
Release notices, including GPLv3 and author information, are installed under
`/usr/local/share/doc/stockfish`. The analyzer venv retains the licenses and
copyright metadata included by [python-chess 1.999](https://pypi.org/project/python-chess/1.999/)
and [chess 1.11.2](https://pypi.org/project/chess/1.11.2/). PyPI provides the exact
source distributions. python-chess is licensed GPL-3.0-or-later.

Before distributing images, confirm that recipients can obtain complete
corresponding source for the shipped GPL-covered components, including
applicable build inputs and Stockfish network files, and that notices are
available with the images. Use a distribution method permitted by
[GPLv3 section 6](https://www.gnu.org/licenses/gpl-3.0.html#section6). These source
references identify the shipped versions. The full license review is a separate task.

The frontend runs as the `nginx` user (UID 101), with writable `/tmp` for its
PID and `/var/cache/nginx` for request buffering. The Compose smoke test checks
these paths, the runtime UID, proxy readiness, and SPA routing.

The December 13, 2026 local Trivy scan using the existing database reports
remaining image vulnerabilities. The frontend image includes zlib 1.3.2-r1
with CVE-2026-4738 (medium, fixed upstream in 1.4-r0). The migration image
reports Debian package findings including OpenSSL CVE-2026-95690 and
CVE-2026-121481 without a fixed Debian version in that database, along with
other findings both with and without available fixes. Review image scan results
against current distribution advisories before publishing. The PostgreSQL and
Redis images were not rescanned for this change.

## Dependency remediation

The npm override pins `cross-spawn` to 7.1.1. Python development dependencies and constraints pin pytest to 9.0.3. The frontend image runs Nginx as UID 101; the smoke test verifies its writable directories and runtime identity. These are recorded remediation outcomes, not a claim that all dependencies are vulnerability-free.

## Advisory dependency checks

Dependabot version-update PRs are disabled for all configured ecosystems.
Security alerts and security updates remain subject to GitHub repository settings.
The optional `Dependency Check` workflow runs on pull requests and manual dispatch
with read-only permissions. It reports available versions as warnings and writes
an advisory summary. It is not a required check.

The checker compares direct npm dependencies from both lockfiles, Python pins
from the analyzer project and constraints, Dockerfile base images, root Compose
images, and Actions in the CI workflow. It queries public npm, PyPI, Docker Hub,
and GitHub APIs. Docker comparisons inspect the first 100 recently updated tags
and preserve the current variant suffix. GitHub Actions comparisons rely on
published releases. Registry errors are reported separately for later retry.
Transitive npm packages, operating-system packages, Stockfish downloads, and
non-Hub registries are outside the check. Review runtime compatibility and
Python constraints together before upgrading.

## Required CI checks for GitHub Rulesets

For the ruleset targeting `main`, require the following check names from the
GitHub Actions integration. These are job check names from the
[CI workflow](../.github/workflows/ci.yml).

| Required check | Coverage |
| --- | --- |
| `checks` | Backend, Prisma validation, Python, real Stockfish, PostgreSQL and Redis integration |
| `frontend` | Frontend lint, formatting, typecheck, tests, production build and Playwright |
| `Docker (amd64)` | Compose build and smoke test on AMD64 |
| `Docker (arm64)` | Compose build and smoke test on ARM64 |
