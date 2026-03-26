# Remote Push API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a REST endpoint (`POST /api/push`) that lets external tools push DBML to user projects via bearer token auth, with a UI modal to manage the token.

**Architecture:** New `apiTokens` Drizzle table for hashed token storage, a `plan` column on `users` for tier-based project limits, a SvelteKit API route for the push endpoint, and a modal component in the app toolbar for token management. Token generate/regenerate handled via SvelteKit form actions.

**Tech Stack:** SvelteKit, Drizzle ORM, PostgreSQL, nanoid, Web Crypto (SHA-256)

---

## File Structure

| File | Action | Responsibility |
|------|--------|----------------|
| `src/lib/server/schema.ts` | modify | Add `apiTokens` table, add `plan` column to `users` |
| `src/lib/server/plans.ts` | create | `getProjectLimit()` helper |
| `src/lib/server/token.ts` | create | `hashToken()` and `generateToken()` helpers |
| `src/routes/api/push/+server.ts` | create | POST endpoint for DBML push |
| `src/routes/app/+page.server.ts` | modify | Add `generateToken`/`regenerateToken` actions, use `getProjectLimit()`, load token existence |
| `src/routes/app/+page.svelte` | modify | Add "Remote Push" button and modal |

---

### Task 1: Database Schema Changes

**Files:**
- Modify: `src/lib/server/schema.ts`

- [ ] **Step 1: Add `plan` column to `users` table**

In `src/lib/server/schema.ts`, add the `plan` column to the existing `users` table definition. Insert after the `image` field (line 10):

```typescript
plan: text('plan').notNull().default('free'),
```

The full `users` table will read:

```typescript
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  plan: text('plan').notNull().default('free'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});
```

- [ ] **Step 2: Add `apiTokens` table**

In the same file, after the `projects` table definition (after line 66), add:

```typescript
export const apiTokens = pgTable('api_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }).unique(),
  tokenHash: text('token_hash').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});
```

- [ ] **Step 3: Generate the migration**

Run:
```bash
npx drizzle-kit generate
```

Expected: A new migration file in `drizzle/` that adds the `plan` column and `api_tokens` table.

- [ ] **Step 4: Apply the migration**

Run:
```bash
npx drizzle-kit push
```

Expected: Schema changes applied to the database.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/schema.ts drizzle/
git commit -m "feat: add apiTokens table and plan column to users"
```

---

### Task 2: Token and Plan Helpers

**Files:**
- Create: `src/lib/server/token.ts`
- Create: `src/lib/server/plans.ts`

- [ ] **Step 1: Create token helpers**

Create `src/lib/server/token.ts`:

```typescript
import { nanoid } from 'nanoid';

export function generateToken(): string {
  return nanoid(32);
}

export async function hashToken(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
```

- [ ] **Step 2: Create plan helpers**

Create `src/lib/server/plans.ts`:

```typescript
export function getProjectLimit(plan: string): number {
  switch (plan) {
    case 'unlimited':
      return 50;
    default:
      return 3;
  }
}
```

- [ ] **Step 3: Commit**

```bash
git add src/lib/server/token.ts src/lib/server/plans.ts
git commit -m "feat: add token hash and plan limit helpers"
```

---

### Task 3: Push API Endpoint

**Files:**
- Create: `src/routes/api/push/+server.ts`

- [ ] **Step 1: Create the push endpoint**

Create `src/routes/api/push/+server.ts`:

```typescript
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { apiTokens, projects, users } from '$lib/server/schema';
import { eq, and, count } from 'drizzle-orm';
import { hashToken } from '$lib/server/token';
import { generateId } from '$lib/server/id';
import { getProjectLimit } from '$lib/server/plans';

export const POST: RequestHandler = async ({ request }) => {
  // 1. Extract and validate bearer token
  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return json({ error: 'Invalid token' }, { status: 401 });
  }

  const token = authHeader.slice(7);
  const tokenHash = await hashToken(token);

  // 2. Look up token
  const [tokenRow] = await db
    .select({ userId: apiTokens.userId })
    .from(apiTokens)
    .where(eq(apiTokens.tokenHash, tokenHash));

  if (!tokenRow) {
    return json({ error: 'Invalid token' }, { status: 401 });
  }

  const userId = tokenRow.userId;

  // 3. Parse request body
  let body: { projectId?: string; name?: string; source?: string };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (typeof body.source !== 'string' || body.source.length === 0) {
    return json({ error: 'source is required' }, { status: 400 });
  }

  // 4. Update existing project
  if (body.projectId) {
    const [existing] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, body.projectId), eq(projects.userId, userId)));

    if (!existing) {
      return json({ error: 'Project not found' }, { status: 404 });
    }

    const updates: Record<string, unknown> = {
      source: body.source,
      updatedAt: new Date(),
    };
    if (body.name) updates.name = body.name;

    await db
      .update(projects)
      .set(updates)
      .where(eq(projects.id, body.projectId));

    return json({ ok: true, projectId: body.projectId, action: 'updated' }, { status: 200 });
  }

  // 5. Create new project — check limit
  const [user] = await db
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.id, userId));

  const limit = getProjectLimit(user?.plan ?? 'free');

  const [{ value: projectCount }] = await db
    .select({ value: count() })
    .from(projects)
    .where(eq(projects.userId, userId));

  if (projectCount >= limit) {
    return json({ error: 'Project limit reached' }, { status: 403 });
  }

  const newId = generateId();
  await db.insert(projects).values({
    id: newId,
    userId,
    name: body.name || 'Untitled',
    source: body.source,
  });

  return json({ ok: true, projectId: newId, action: 'created' }, { status: 201 });
};
```

- [ ] **Step 2: Commit**

```bash
git add src/routes/api/push/+server.ts
git commit -m "feat: add POST /api/push endpoint for remote DBML push"
```

---

### Task 4: Token Management Server Actions

**Files:**
- Modify: `src/routes/app/+page.server.ts`

- [ ] **Step 1: Update imports and replace hardcoded limit**

Replace the top of `src/routes/app/+page.server.ts` (lines 1-8) with:

```typescript
import { db } from '$lib/server/db';
import { projects, apiTokens, users } from '$lib/server/schema';
import { eq, and, count, desc } from 'drizzle-orm';
import { fail, redirect } from '@sveltejs/kit';
import { generateId } from '$lib/server/id';
import { generateToken, hashToken } from '$lib/server/token';
import { getProjectLimit } from '$lib/server/plans';
import type { PageServerLoad, Actions } from './$types';
```

- [ ] **Step 2: Update the `load` function to return token existence and plan-based limit**

Replace the existing `load` function (lines 10-23) with:

```typescript
export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.user) redirect(302, '/login');

  const userId = locals.user.id;

  const [user] = await db
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.id, userId));

  const projectLimit = getProjectLimit(user?.plan ?? 'free');

  const userProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt));

  const [existingToken] = await db
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(eq(apiTokens.userId, userId));

  return {
    projects: userProjects,
    projectLimit,
    hasApiToken: !!existingToken,
  };
};
```

- [ ] **Step 3: Update the `create` action to use plan-based limit**

Replace the `create` action (lines 26-49) with:

```typescript
  create: async ({ locals }) => {
    if (!locals.user) return fail(401);

    const userId = locals.user.id;

    const [user] = await db
      .select({ plan: users.plan })
      .from(users)
      .where(eq(users.id, userId));

    const limit = getProjectLimit(user?.plan ?? 'free');

    const [{ value: projectCount }] = await db
      .select({ value: count() })
      .from(projects)
      .where(eq(projects.userId, userId));

    if (projectCount >= limit) {
      return fail(403, {
        error: `Project limit reached (max ${limit}).`,
      });
    }

    const newProject = {
      id: generateId(),
      userId,
      name: 'Untitled',
      source: '',
    };

    await db.insert(projects).values(newProject);
    return { project: newProject };
  },
```

- [ ] **Step 4: Add `generateToken` and `regenerateToken` actions**

Add these two new actions after the `delete` action (after line 83), inside the `actions` object:

```typescript
  generateToken: async ({ locals }) => {
    if (!locals.user) return fail(401);

    const userId = locals.user.id;

    // Check if token already exists
    const [existing] = await db
      .select({ id: apiTokens.id })
      .from(apiTokens)
      .where(eq(apiTokens.userId, userId));

    if (existing) {
      return fail(400, { error: 'Token already exists. Use regenerate instead.' });
    }

    const rawToken = generateToken();
    const tokenHash = await hashToken(rawToken);

    await db.insert(apiTokens).values({
      id: generateId(),
      userId,
      tokenHash,
    });

    return { token: rawToken };
  },

  regenerateToken: async ({ locals }) => {
    if (!locals.user) return fail(401);

    const userId = locals.user.id;

    // Delete existing token
    await db.delete(apiTokens).where(eq(apiTokens.userId, userId));

    // Create new one
    const rawToken = generateToken();
    const tokenHash = await hashToken(rawToken);

    await db.insert(apiTokens).values({
      id: generateId(),
      userId,
      tokenHash,
    });

    return { token: rawToken };
  },
```

- [ ] **Step 5: Commit**

```bash
git add src/routes/app/+page.server.ts
git commit -m "feat: add token management actions and plan-based project limits"
```

---

### Task 5: Remote Push Modal UI

**Files:**
- Modify: `src/routes/app/+page.svelte`

- [ ] **Step 1: Add state variables for the modal**

In the `<script>` section, after the `let showImportPrompt` line (line 104), add:

```typescript
let showPushModal = $state(false);
let apiToken: string | null = $state(null);
let generatingToken = $state(false);
let confirmRegenerate = $state(false);
```

- [ ] **Step 2: Add token management functions**

After the `handleFileSelect` function (after line 271), add:

```typescript
  // --- Remote Push API token management ---

  async function handleGenerateToken() {
    generatingToken = true;
    try {
      const res = await fetch('?/generateToken', {
        method: 'POST',
        body: new FormData(),
        headers: { 'x-sveltekit-action': 'true' },
      });
      const result = await res.json();
      if (result.type === 'success' && result.data?.token) {
        apiToken = result.data.token;
        await invalidateAll();
      }
    } finally {
      generatingToken = false;
    }
  }

  async function handleRegenerateToken() {
    generatingToken = true;
    confirmRegenerate = false;
    try {
      const res = await fetch('?/regenerateToken', {
        method: 'POST',
        body: new FormData(),
        headers: { 'x-sveltekit-action': 'true' },
      });
      const result = await res.json();
      if (result.type === 'success' && result.data?.token) {
        apiToken = result.data.token;
        await invalidateAll();
      }
    } finally {
      generatingToken = false;
    }
  }

  function closePushModal() {
    showPushModal = false;
    apiToken = null;
    confirmRegenerate = false;
  }

  async function copyToClipboard(text: string) {
    await navigator.clipboard.writeText(text);
  }
```

- [ ] **Step 3: Add the "Remote Push" button next to "Import .dbml"**

In the toolbar area (line 447, after the closing `</button>` of "Import .dbml"), add:

```svelte
          <button
            onclick={() => showPushModal = true}
            class="rounded bg-[#313244] px-3 py-1 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors"
          >
            Remote Push
          </button>
```

- [ ] **Step 4: Add the modal markup**

After the `showLimitPrompt` modal (after line 542, before the closing `</div>`), add:

```svelte
  {#if showPushModal}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="absolute inset-0 z-50 flex items-center justify-center bg-black/50" onclick={(e) => { if (e.target === e.currentTarget) closePushModal(); }}>
      <div class="rounded-lg bg-[#181825] p-6 border border-[#313244] max-w-lg w-full mx-4">
        <div class="flex items-center justify-between mb-4">
          <h2 class="text-lg font-semibold text-[#cdd6f4]">Remote Push API</h2>
          <button onclick={closePushModal} class="text-[#6c7086] hover:text-[#cdd6f4] transition-colors">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
            </svg>
          </button>
        </div>

        <p class="text-sm text-[#a6adc8] mb-4">Push DBML to your projects from external tools like Claude.</p>

        {#if !($page.data.hasApiToken) && !apiToken}
          <!-- No token yet -->
          <button
            onclick={handleGenerateToken}
            disabled={generatingToken}
            class="rounded bg-[#89b4fa] px-4 py-2 text-sm font-medium text-[#1e1e2e] hover:bg-[#74c7ec] disabled:opacity-50"
          >
            {generatingToken ? 'Generating...' : 'Generate Token'}
          </button>
        {:else}
          <!-- Endpoint -->
          <div class="mb-3">
            <label class="block text-xs text-[#6c7086] mb-1">Endpoint</label>
            <div class="flex items-center gap-2">
              <code class="flex-1 block rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono overflow-x-auto">{window.location.origin}/api/push</code>
              <button onclick={() => copyToClipboard(`${window.location.origin}/api/push`)} class="rounded bg-[#313244] px-2 py-2 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors shrink-0">Copy</button>
            </div>
          </div>

          <!-- Token -->
          <div class="mb-3">
            <label class="block text-xs text-[#6c7086] mb-1">Token</label>
            {#if apiToken}
              <div class="flex items-center gap-2">
                <code class="flex-1 block rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono break-all">{apiToken}</code>
                <button onclick={() => copyToClipboard(apiToken!)} class="rounded bg-[#313244] px-2 py-2 text-xs text-[#cdd6f4] hover:bg-[#45475a] transition-colors shrink-0">Copy</button>
              </div>
              <p class="text-xs text-[#f38ba8] mt-1">Copy this now — it won't be shown again.</p>
            {:else}
              <div class="flex items-center gap-2">
                <code class="flex-1 block rounded bg-[#11111b] px-3 py-2 text-xs text-[#6c7086] font-mono">••••••••••••••••••••••••••••••••</code>
              </div>
            {/if}
          </div>

          <!-- Project list -->
          <div class="mb-3">
            <label class="block text-xs text-[#6c7086] mb-1">Your Projects</label>
            <div class="rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono max-h-24 overflow-y-auto">
              {#each projects as project}
                <div class="flex justify-between py-0.5">
                  <span class="text-[#a6adc8]">{project.name}</span>
                  <button onclick={() => copyToClipboard(project.id)} class="text-[#6c7086] hover:text-[#cdd6f4] transition-colors">{project.id}</button>
                </div>
              {/each}
            </div>
          </div>

          <!-- Example curl -->
          <div class="mb-4">
            <label class="block text-xs text-[#6c7086] mb-1">Example Request</label>
            <pre class="rounded bg-[#11111b] px-3 py-2 text-xs text-[#cdd6f4] font-mono overflow-x-auto whitespace-pre-wrap">curl -X POST {window.location.origin}/api/push \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{JSON.stringify({ source: "Table users { id integer [pk] }" }, null, 2)}'</pre>
          </div>

          <!-- Regenerate -->
          {#if !confirmRegenerate}
            <button
              onclick={() => confirmRegenerate = true}
              class="rounded border border-[#313244] px-3 py-1.5 text-xs text-[#cdd6f4] hover:bg-[#313244] transition-colors"
            >
              Regenerate Token
            </button>
          {:else}
            <div class="flex items-center gap-2">
              <span class="text-xs text-[#f38ba8]">This will invalidate the current token.</span>
              <button
                onclick={handleRegenerateToken}
                disabled={generatingToken}
                class="rounded bg-[#f38ba8] px-3 py-1.5 text-xs font-medium text-[#1e1e2e] hover:bg-[#eba0ac] disabled:opacity-50"
              >
                Confirm
              </button>
              <button
                onclick={() => confirmRegenerate = false}
                class="rounded border border-[#313244] px-3 py-1.5 text-xs text-[#cdd6f4] hover:bg-[#313244]"
              >
                Cancel
              </button>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  {/if}
```

- [ ] **Step 5: Commit**

```bash
git add src/routes/app/+page.svelte
git commit -m "feat: add Remote Push button and token management modal"
```

---

### Task 6: Manual End-to-End Verification

- [ ] **Step 1: Start the dev server**

Run:
```bash
npm run dev
```

- [ ] **Step 2: Verify modal opens**

Open the app in a browser, log in, and click the "Remote Push" button. The modal should appear with a "Generate Token" button.

- [ ] **Step 3: Generate a token**

Click "Generate Token". The modal should show the raw token, endpoint URL, project list, and example curl. Copy the token.

- [ ] **Step 4: Test the push endpoint — update existing project**

Copy a project ID from the modal. Run (replace `YOUR_TOKEN` and `PROJECT_ID`):

```bash
curl -X POST http://localhost:5173/api/push \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectId": "PROJECT_ID", "source": "Table test { id integer [pk] }"}'
```

Expected: `{"ok":true,"projectId":"PROJECT_ID","action":"updated"}`

Refresh the app — the project's DBML should now be `Table test { id integer [pk] }`.

- [ ] **Step 5: Test the push endpoint — create new project**

Run (no projectId):

```bash
curl -X POST http://localhost:5173/api/push \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "AI Generated", "source": "Table users { id integer [pk] email varchar }"}'
```

Expected: `{"ok":true,"projectId":"...","action":"created"}`

Refresh the app — a new project named "AI Generated" should appear.

- [ ] **Step 6: Test error cases**

Test invalid token:
```bash
curl -X POST http://localhost:5173/api/push \
  -H "Authorization: Bearer badtoken" \
  -H "Content-Type: application/json" \
  -d '{"source": "Table x { id int }"}'
```
Expected: `{"error":"Invalid token"}` with status 401.

Test missing source:
```bash
curl -X POST http://localhost:5173/api/push \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "No source"}'
```
Expected: `{"error":"source is required"}` with status 400.

- [ ] **Step 7: Test token regeneration**

Close and reopen the modal. Token should show as masked. Click "Regenerate Token", confirm. A new token should appear. The old token should no longer work (re-test the curl with the old token — should get 401).

- [ ] **Step 8: Commit any fixes**

If any issues found, fix and commit:
```bash
git add -A
git commit -m "fix: address issues found during manual testing"
```
