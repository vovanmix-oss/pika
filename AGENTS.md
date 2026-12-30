# Pika Agent Philosophy: Absolute Safety in Strong Types

This document explains the design philosophy that governs the Pika codebase, particularly for AI agents and automated tooling that may modify or reason about this repository.

---

## Core Principle: Absolute Safety in Strong Types

**We believe that type safety is not a convenience—it is a non-negotiable foundation for correctness, maintainability, and safe automation.**

Every value in the Pika codebase is explicitly typed. We use TypeScript with strict mode and rigorous typing conventions. There is no `any`. There are no implicit casts. Every function declares its inputs and outputs. Every enum exhaustively enumerates its cases.

### Why This Matters for Agents

When an AI agent (human or automated) reads, modifies, or extends this codebase:

1. **Contracts are explicit.** Types are the documentation. If a function accepts `GitHubComment`, the agent knows exactly what shape to expect. No guessing. No runtime surprises.

2. **Refactors are safe.** Renaming a field, adding a parameter, or changing a return type surfaces every affected call site. The type checker is a co-pilot that prevents cascading errors.

3. **Enums eliminate magic strings.** `PikaCommandType.Code` is not the string `"code"`—it is a member of an exhaustively defined set. Adding a new command type requires updating the enum and all switch/if chains. No silent fallthrough.

4. **Nullability is explicit.** `string | null` means "might be absent." The agent and the type checker both know when to handle the null case. No undefined behavior.

---

## Type Conventions

### Enums Over String Literals

```typescript
// ✅ Use enums
export enum PikaCommandType {
  Code = 'code',
  Review = 'review',
}

// ❌ Avoid bare string unions without exhaustiveness
type CommandType = 'code' | 'review';  // Prefer enum for switch exhaustiveness
```

### Interfaces Over Inline Types

```typescript
// ✅ Named interfaces for API shapes
export interface GitHubComment {
  readonly id: number;
  readonly body: string | null;
  readonly issue_url: string;
}

// ❌ Avoid anonymous inline objects for reused shapes
```

### Readonly by Default

Use `readonly` for properties that should not be mutated. This communicates intent and prevents accidental state corruption.

### No `any`

If a type is truly unknown, use `unknown` and narrow with type guards. `any` disables the type checker and defeats the purpose of TypeScript.

---

## For AI Agents Modifying This Codebase

1. **Preserve the type discipline.** Do not introduce `any`, `@ts-ignore`, or loose typing to "make it compile." Fix the types instead.

2. **Extend enums explicitly.** When adding a new command, workflow, or mode, add it to the enum and update all consumers. Use `switch` with exhaustiveness checking when possible.

3. **Prefer interfaces for new APIs.** GitHub API responses, CLI outputs, and internal structures should have named interfaces in `src/types.ts`.

4. **Run `bun run typecheck`** before committing. The CI pipeline will fail if types are incorrect. Fix type errors—do not suppress them.

---

## Summary

Strong types are our safety net. They protect developers, automate refactors, and give AI agents a precise contract to follow. **Absolute safety in strong types** is not optional—it is the foundation of the Pika agent.
