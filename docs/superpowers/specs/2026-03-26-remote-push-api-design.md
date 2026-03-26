# Remote Push API Design

Allow external tools (e.g., Claude) to push generated DBML to a user's project via a REST endpoint authenticated with a bearer token.

## Database Changes

### New `api_tokens` table

| Column      | Type      | Constraints                          |
|-------------|-----------|--------------------------------------|
| id          | text      | primary key (nanoid)                 |
| userId      | text      | foreign key to users, unique         |
| tokenHash   | text      | SHA-256 hash of the raw token        |
| createdAt   | timestamp | default now                          |

One token per user. The raw token is shown once on generation and never stored.

### Add `plan` column to `users` table

| Column | Type | Default  | Values                  |
|--------|------|----------|-------------------------|
| plan   | text | `'free'` | `'free'` \| `'unlimited'` |

Stripe integration will update this field in a future spec.

## API Endpoint

### `POST /api/push`

**Authentication:** `Authorization: Bearer <token>` header. Token is SHA-256 hashed and looked up in `api_tokens` to resolve the user.

**Request body (JSON):**

| Field     | Type   | Required | Description                                          |
|-----------|--------|----------|------------------------------------------------------|
| projectId | string | no       | Omit to create a new project                         |
| name      | string | no       | Defaults to "Untitled" on create, unchanged on update |
| source    | string | yes      | The DBML source code                                 |

**Responses:**

| Status | Condition                          | Body                                                    |
|--------|------------------------------------|---------------------------------------------------------|
| 200    | Updated existing project           | `{ "ok": true, "projectId": "...", "action": "updated" }` |
| 201    | Created new project                | `{ "ok": true, "projectId": "...", "action": "created" }` |
| 400    | Missing `source` field             | `{ "error": "source is required" }`                     |
| 401    | Missing or invalid token           | `{ "error": "Invalid token" }`                          |
| 403    | Project limit reached (on create)  | `{ "error": "Project limit reached" }`                  |
| 404    | projectId not found for this user  | `{ "error": "Project not found" }`                      |

**Behavior:**
- If `projectId` is provided: verify it belongs to the token's user, replace `source` (and `name` if provided), update `updatedAt`.
- If `projectId` is omitted: check plan-based project limit, create new project with given source/name.
- DBML is stored as-is with no server-side parsing or validation (matches current app behavior).

## Project Limits

Shared helper function `getProjectLimit(plan: string): number`:

| Plan      | Limit |
|-----------|-------|
| free      | 3     |
| unlimited | 50    |

Used in two places:
1. Existing `create` form action in `+page.server.ts` (replacing hardcoded `PROJECT_LIMIT = 3`)
2. New `/api/push` endpoint (on create when no `projectId` provided)

Both plans have access to the API push feature. The plan only affects the project limit.

## UI: Remote Push Modal

### Button
New "Remote Push" button placed next to the existing "Import .dbml" button in the app toolbar. Same styling as the import button.

### Modal States

**No token exists:**
- Heading: "Remote Push API"
- Description: "Push DBML to your projects from external tools like Claude."
- "Generate Token" button

**Just generated (token visible):**
- Endpoint URL with copy button
- Raw token in monospace box with copy button
- Warning: "Copy this now — it won't be shown again."
- List of user's projects (id + name) for reference
- Example `curl` request pre-filled with endpoint

**Returning visit (token exists but not visible):**
- Endpoint URL with copy button
- Token displayed as masked (`••••••••••••`)
- Project list with IDs
- "Regenerate Token" button (with confirmation prompt)
- Example `curl` request

### Modal behavior
- Opens on button click
- Closes on click outside or X button
- Generate/regenerate makes a server call to create/replace the token row

## Token Lifecycle

1. **Generate:** Create 32-char random token (nanoid), SHA-256 hash it, store hash in `api_tokens`. Return raw token to the UI once.
2. **Regenerate:** Delete existing row, create new one. Old token is immediately invalid. Requires user confirmation in the modal.
3. **Revoke:** Not explicitly exposed in the UI yet (regenerate covers the use case). Can be added later if needed.

## Files to Create/Modify

| File | Action | Purpose |
|------|--------|---------|
| `src/lib/server/schema.ts` | modify | Add `apiTokens` table, add `plan` column to users |
| `src/lib/server/plans.ts` | create | `getProjectLimit()` helper |
| `src/routes/api/push/+server.ts` | create | POST endpoint for DBML push |
| `src/routes/app/+page.server.ts` | modify | Add token generate/regenerate actions, use `getProjectLimit()` |
| `src/routes/app/+page.svelte` | modify | Add "Remote Push" button and modal |
| `drizzle/` | auto | New migration from schema changes |
