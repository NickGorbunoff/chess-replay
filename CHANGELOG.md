# Changelog

All notable changes to ChessReplay are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version
numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-14

### Added

- Import completed Chess.com games and replay them on an interactive board.
- Analyze games with Python and Stockfish and generate exercises from mistakes.
- Practice accepted moves or review uncertain positions, with hints and explanations.
- Track training attempts and schedule spaced repetition.
- Run the modular monolith, worker, PostgreSQL, Redis, and frontend with Docker Compose.
- Add isolated automated tests, GitHub Actions, security checks, and technical documentation.

### Changed

- Use background jobs with durable operation state, retries, and crash recovery.
- Reduce Dashboard and Games requests and optimize the training queue query.
