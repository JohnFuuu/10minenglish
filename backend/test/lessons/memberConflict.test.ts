import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { DateTime } from 'luxon';
import { Account } from '../../src/models/Account.js';
import { Lesson } from '../../src/models/Lesson.js';
import { signAccountToken } from '../../src/middleware/auth.js';
import { createTestApp } from '../testApp.js';
import { clearTestDb, startTestDb, stopTestDb } from '../dbTestSetup.js';

const TZ = 'Asia/Tokyo';
const MINUTE_MS = 60_000;

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  await startTestDb();
}, 30000);
afterAll(stopTestDb, 30000);
beforeEach(clearTestDb);

// Midday a month out, so every slot here sits well outside the 12-hour
// reschedule cutoff whenever the suite happens to run.
function anchorLocal() {
  return DateTime.now().setZone(TZ).plus({ days: 30 }).set({ hour: 12, minute: 0, second: 0, millisecond: 0 });
}

async function member(overrides: Record<string, unknown> = {}) {
  const account = await Account.create({
    role: 'user',
    email: 'user@example.com',
    name: 'Sarah',
    emailConfirmed: true,
    credits: 10,
    ...overrides,
  });
  return { account, token: signAccountToken({ accountId: account.id, role: account.role }) };
}

// Bookable all day every day, so a clash can only ever come from a Lesson.
async function bookableBuddy(email: string) {
  const handle = email.split('@')[0];
  return Account.create({
    role: 'buddy',
    email,
    name: handle,
    timezone: TZ,
    meetingLink: `https://zoom.us/j/${handle}`,
    availabilityBlocks: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, startTime: '00:00', endTime: '23:50' })),
  });
}

function lessonFor(userId: string, buddy: { id: string; meetingLink?: string }, startTime: Date) {
  return Lesson.create({ userId, buddyId: buddy.id, startTime, meetingLink: buddy.meetingLink });
}

describe('a member can only be in one meeting at a time (POST /api/lessons)', () => {
  it('refuses a second booking at the same time with a different Buddy, charging nothing', async () => {
    const first = await bookableBuddy('maria@example.com');
    const second = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal().toJSDate();
    await lessonFor(account.id, first, anchor);
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons')
      .set('Authorization', `Bearer ${token}`)
      .send({ buddyId: second.id, startTime: anchor.toISOString() });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already have a meeting/i);
    expect(await Lesson.countDocuments()).toBe(1);
    expect((await Account.findById(account.id))!.credits).toBe(10);
  });

  it('refuses a booking that overlaps an existing meeting, not just one starting at the same minute', async () => {
    const first = await bookableBuddy('maria@example.com');
    const second = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal().toJSDate();
    await lessonFor(account.id, first, anchor);
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons')
      .set('Authorization', `Bearer ${token}`)
      .send({ buddyId: second.id, startTime: new Date(anchor.getTime() + 5 * MINUTE_MS).toISOString() });

    expect(res.status).toBe(409);
    expect(await Lesson.countDocuments()).toBe(1);
    expect((await Account.findById(account.id))!.credits).toBe(10);
  });

  it('still books a different time on the same day with another Buddy', async () => {
    const first = await bookableBuddy('maria@example.com');
    const second = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal();
    await lessonFor(account.id, first, anchor.toJSDate());
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons')
      .set('Authorization', `Bearer ${token}`)
      .send({ buddyId: second.id, startTime: anchor.plus({ hours: 1 }).toJSDate().toISOString() });

    expect(res.status).toBe(201);
    expect(await Lesson.countDocuments()).toBe(2);
    expect((await Account.findById(account.id))!.credits).toBe(9);
  });

  it('ignores a cancelled meeting when checking the member’s own time', async () => {
    const first = await bookableBuddy('maria@example.com');
    const second = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal().toJSDate();
    await Lesson.create({
      userId: account.id,
      buddyId: first.id,
      startTime: anchor,
      meetingLink: first.meetingLink,
      status: 'cancelled',
    });
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons')
      .set('Authorization', `Bearer ${token}`)
      .send({ buddyId: second.id, startTime: anchor.toISOString() });

    expect(res.status).toBe(201);
  });

  it('lets another member book the same time with another Buddy', async () => {
    const first = await bookableBuddy('maria@example.com');
    const second = await bookableBuddy('tom@example.com');
    const booked = await Account.create({ role: 'user', email: 'other@example.com' });
    const { token } = await member();
    const anchor = anchorLocal().toJSDate();
    await lessonFor(booked.id, first, anchor);
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons')
      .set('Authorization', `Bearer ${token}`)
      .send({ buddyId: second.id, startTime: anchor.toISOString() });

    expect(res.status).toBe(201);
  });
});

describe('a member can only be in one meeting at a time (POST /api/lessons/recurring)', () => {
  it('skips an occurrence the member is already booked for and reports it, booking the rest', async () => {
    const seriesBuddy = await bookableBuddy('maria@example.com');
    const otherBuddy = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal();
    const secondOccurrence = anchor.plus({ weeks: 1 });
    // The clash is with a *different* Buddy, so the series Buddy is free then —
    // only the member's own diary can rule this date out.
    await lessonFor(account.id, otherBuddy, secondOccurrence.toJSDate());
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons/recurring')
      .set('Authorization', `Bearer ${token}`)
      .send({
        buddyId: seriesBuddy.id,
        startTime: anchor.toJSDate().toISOString(),
        frequency: { type: 'weekly' },
        includeWeekends: true,
        occurrenceCount: 2,
      });

    expect(res.status).toBe(201);
    expect(res.body.booked.map((l: { startTime: string }) => l.startTime)).toEqual([anchor.toJSDate().toISOString()]);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0].startTime).toBe(secondOccurrence.toJSDate().toISOString());
    expect(res.body.skipped[0].reason).toMatch(/already have a meeting/i);
    expect(res.body.creditsDeducted).toBe(1);
    expect((await Account.findById(account.id))!.credits).toBe(9);
  });

  it('marks a date the member is already booked for as busy in the preview, not available', async () => {
    const seriesBuddy = await bookableBuddy('maria@example.com');
    const otherBuddy = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal();
    const secondOccurrence = anchor.plus({ weeks: 1 });
    await lessonFor(account.id, otherBuddy, secondOccurrence.toJSDate());
    const { app } = createTestApp();

    const res = await request(app)
      .post('/api/lessons/recurring/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({
        buddyId: seriesBuddy.id,
        startTime: anchor.toJSDate().toISOString(),
        frequency: { type: 'weekly' },
        includeWeekends: true,
        occurrenceCount: 2,
      });

    expect(res.status).toBe(200);
    expect(res.body.occurrences[0]).toMatchObject({ available: true, status: 'free' });
    // What the booking would do with it, so the calendar and the result agree.
    expect(res.body.occurrences[1]).toMatchObject({
      startTime: secondOccurrence.toJSDate().toISOString(),
      available: false,
      status: 'busy',
    });
  });
});

describe('a member can only be in one meeting at a time (PATCH /api/lessons/:id)', () => {
  it('refuses a move onto a time the member has another meeting, leaving the meeting where it was', async () => {
    const movingBuddy = await bookableBuddy('maria@example.com');
    const otherBuddy = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal();
    const taken = anchor.plus({ hours: 2 });
    const moving = await lessonFor(account.id, movingBuddy, anchor.toJSDate());
    await lessonFor(account.id, otherBuddy, taken.toJSDate());
    const { app } = createTestApp();

    const res = await request(app)
      .patch(`/api/lessons/${moving.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ startTime: taken.toJSDate().toISOString() });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already have another meeting/i);
    const unchanged = await Lesson.findById(moving.id);
    expect(unchanged!.startTime.toISOString()).toBe(anchor.toJSDate().toISOString());
  });

  it('still allows nudging a meeting onto a time that overlaps only itself', async () => {
    const buddy = await bookableBuddy('maria@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal();
    const moving = await lessonFor(account.id, buddy, anchor.toJSDate());
    const { app } = createTestApp();

    const res = await request(app)
      .patch(`/api/lessons/${moving.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ startTime: anchor.plus({ minutes: 5 }).toJSDate().toISOString() });

    expect(res.status).toBe(200);
    const moved = await Lesson.findById(moving.id);
    expect(moved!.startTime.toISOString()).toBe(anchor.plus({ minutes: 5 }).toJSDate().toISOString());
  });
});

describe('GET /api/buddies/:id/slots leaves out times the viewer is already booked for', () => {
  it('drops the clashing slot and keeps the rest of the day', async () => {
    const listed = await bookableBuddy('maria@example.com');
    const otherBuddy = await bookableBuddy('tom@example.com');
    const { account, token } = await member();
    const anchor = anchorLocal();
    await lessonFor(account.id, otherBuddy, anchor.toJSDate());
    const { app } = createTestApp();

    const res = await request(app)
      .get(`/api/buddies/${listed.id}/slots`)
      .query({ date: anchor.toISODate()!, viewerTimezone: TZ })
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.slots).not.toContain(anchor.toJSDate().toISOString());
    expect(res.body.slots).toContain(anchor.plus({ minutes: 30 }).toJSDate().toISOString());
    expect(res.body.slots).toContain(anchor.minus({ minutes: 30 }).toJSDate().toISOString());
  });

  it('offers the whole day to a member with nothing booked', async () => {
    const listed = await bookableBuddy('maria@example.com');
    const { token } = await member();
    const anchor = anchorLocal();
    const { app } = createTestApp();

    const res = await request(app)
      .get(`/api/buddies/${listed.id}/slots`)
      .query({ date: anchor.toISODate()!, viewerTimezone: TZ })
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.slots).toContain(anchor.toJSDate().toISOString());
  });
});
