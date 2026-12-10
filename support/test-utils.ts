// Stand-in for @vispho/test-utils: the namespace cleanup and credit seeding helpers the tests
// use, copied from the original and narrowed to the tables that exist in this project.
import type { PrismaClient } from './database.js';
import { TEST_DATABASE_NAME } from './test-db.js';

const ROOT_DOMAIN = 'vispho.test';
const NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export interface TestNamespace {
  readonly name: string;
  email(local: string): string;
  slug(local: string): string;
  cleanUsers(prisma: PrismaClient): Promise<void>;
}

const verifiedClients = new WeakSet<PrismaClient>();

/** Cleanup refuses to run against anything but the test database, read from the connection itself. */
export async function assertTestDatabase(prisma: PrismaClient): Promise<void> {
  if (verifiedClients.has(prisma)) {
    return;
  }
  const rows = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  const connected = rows[0]?.db ?? '(unreadable)';
  if (connected !== TEST_DATABASE_NAME) {
    throw new Error(
      `test cleanup only runs on "${TEST_DATABASE_NAME}"; connected to "${connected}". Nothing was deleted.`,
    );
  }
  verifiedClients.add(prisma);
}

export function testNamespace(name: string): TestNamespace {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Invalid test namespace "${name}": expected kebab-case.`);
  }
  const emailDomain = `${name}.${ROOT_DOMAIN}`;
  const userWhere = { email: { endsWith: `@${emailDomain}` } };

  return {
    name,
    email: (local) => `${local}@${emailDomain}`,
    slug: (local) => `test-${name}-${local}`,
    async cleanUsers(prisma) {
      await assertTestDatabase(prisma);
      // Order follows the foreign keys: rows that point at a user go first.
      await prisma.planPeriod.deleteMany({ where: { user: userWhere } });
      await prisma.creditLotEntry.deleteMany({ where: { lot: { user: userWhere } } });
      await prisma.creditLot.deleteMany({ where: { user: userWhere } });
      await prisma.creditTransaction.deleteMany({ where: { user: userWhere } });
      await prisma.user.deleteMany({ where: userWhere });
    },
  };
}

/** Seeds credits the way the application does: ledger row, lot and balance together. */
export async function seedCredits(
  prisma: PrismaClient,
  userId: string,
  amount: number,
  options: { expiresAt?: Date; reason?: string } = {},
): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$transaction(async (tx) => {
    const grant = await tx.creditTransaction.create({
      data: { userId, amount, type: 'GRANT', reason: options.reason ?? 'test-seed' },
    });
    await tx.creditLot.create({
      data: {
        userId,
        granted: amount,
        remaining: amount,
        expiresAt: options.expiresAt ?? null,
        transactionId: grant.id,
      },
    });
    await tx.user.update({ where: { id: userId }, data: { credits: { increment: amount } } });
  });
}

export async function clearCreditHistory(prisma: PrismaClient, userIds: string[]): Promise<void> {
  if (!Array.isArray(userIds)) {
    throw new Error('clearCreditHistory: userIds must be an array; nothing was deleted');
  }
  await assertTestDatabase(prisma);
  const users = { userId: { in: userIds } };
  await prisma.planPeriod.deleteMany({ where: users });
  await prisma.creditLotEntry.deleteMany({ where: { lot: users } });
  await prisma.creditLot.deleteMany({ where: users });
  await prisma.creditTransaction.deleteMany({ where: users });
  await prisma.user.updateMany({ where: { id: { in: userIds } }, data: { credits: 0 } });
}
