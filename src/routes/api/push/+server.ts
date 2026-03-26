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

  if (body.source.length > 500_000) {
    return json({ error: 'source exceeds maximum size (500KB)' }, { status: 413 });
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
