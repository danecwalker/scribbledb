import { db } from '$lib/server/db';
import { projects, apiTokens, users } from '$lib/server/schema';
import { eq, and, count, desc } from 'drizzle-orm';
import { fail, redirect } from '@sveltejs/kit';
import { generateId } from '$lib/server/id';
import { generateToken, hashToken } from '$lib/server/token';
import { getProjectLimit } from '$lib/server/plans';
import type { PageServerLoad, Actions } from './$types';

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

export const actions: Actions = {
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

  update: async ({ locals, request }) => {
    if (!locals.user) return fail(401);
    const data = await request.formData();
    const id = data.get('id') as string;
    const name = data.get('name') as string | null;
    const source = data.get('source') as string | null;

    if (!id) return fail(400);

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (name !== null) updates.name = name;
    if (source !== null) updates.source = source;

    await db
      .update(projects)
      .set(updates)
      .where(and(eq(projects.id, id), eq(projects.userId, locals.user.id)));

    return { success: true };
  },

  delete: async ({ locals, request }) => {
    if (!locals.user) return fail(401);
    const data = await request.formData();
    const id = data.get('id') as string;
    if (!id) return fail(400);

    await db
      .delete(projects)
      .where(and(eq(projects.id, id), eq(projects.userId, locals.user.id)));

    return { success: true };
  },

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
};
