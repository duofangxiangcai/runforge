# Changelog

All notable changes to this project are documented here. This project follows semantic versioning once a first public release is tagged.

## Unreleased

### License

- Changed the project license from MIT to AGPL-3.0-only. The full text is in `LICENSE`; contributions are accepted under the same terms.

### Open-source preparation

- Rewrote `README.md` for a public audience: quick start with public npm, three `npm ci` installs, local Postgres, tests, and optional Keycloak SSO. Removed internal registry and host-specific instructions.
- Added `LICENSE` (originally MIT, replaced by AGPL-3.0 above), `CONTRIBUTING.md`, `SECURITY.md`, and this changelog.
- Added `.nvmrc`, `.editorconfig`, and `.gitattributes` to pin Node 22.18.0 and normalise UTF-8 / LF / 2-space formatting.
- Neutralised package metadata in the root, backend, and frontend manifests: generic names, MIT license, placeholder repository URL, Node 22.18+ engine requirement.
- Removed dead frontend scripts and unused dependencies (private component library metadata, visual-check script, graph-layout and flow dependencies, Playwright entry).
- Simplified `frontend/Dockerfile` to a plain public `npm ci` with no private registry or token injection.
- Named the public repository `runforge` and pointed package metadata at it.
