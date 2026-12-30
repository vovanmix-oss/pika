# Contributing

## Local Setup

- Runtime: Bun (`bun --version`) and TypeScript 5.7+.
- Install: `bun install` (runs `scripts/fetch-grammars.ts` via `postinstall`).
- Copy `.env.example` to `.env` and populate test/local values (never commit `.env`).

## Verification Commands

```bash
bun run typecheck   # tsc --noEmit
bun run test        # bun scripts/run-tests.ts (vitest)
```

CI workflow (`.github/workflows/typecheck.yml`) runs typecheck on push/PR.

## Conventions

- Keep `src/agent.ts` independent of any specific tunnel or proxy provider.
- Gate optional `cloudflared` logic strictly behind `PIKA_ENABLE_CLOUDFLARED=1`.
- Use argument-array process spawning (`spawnSync` / `src/spawn.ts`) everywhere; never interpolate untrusted inputs into shell strings.
- Validate workspace paths with `src/path-utils.ts` before filesystem access.
- Add or update Vitest/Bun tests under `tests/*.test.ts` for every behavioral change.
- Never commit private keys, webhook secrets, tunnel credentials, or `.env`.

## Pull Request Checklist

1. `bun run typecheck` exits `0`.
2. `bun test` passes all unit and integration tests.
3. Changes to `src/pika-service.ts` preserve default agent-only installation when `PIKA_ENABLE_CLOUDFLARED` is unset.
4. Env var additions or changes are reflected in `.env.example` and `ARCHITECTURE.md`.
