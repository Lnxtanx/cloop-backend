const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

const prismaPath = require.resolve('../../lib/prisma');
const curriculumPath = require.resolve('../../services/curriculum-auto-trigger');
const resendPath = require.resolve('resend');

let usersStore = [];
let learnerProfilesStore = [];
let nextUserId = 200;
let sentEmails = [];
let mockResendResult = { data: { id: 're_msg_123' }, error: null };

require.cache[curriculumPath] = {
  id: curriculumPath,
  filename: curriculumPath,
  loaded: true,
  exports: {
    handleUserSignup: async () => {},
  },
};

require.cache[resendPath] = {
  id: resendPath,
  filename: resendPath,
  loaded: true,
  exports: {
    Resend: class MockResend {
      constructor(apiKey) {
        this.apiKey = apiKey;
        this.emails = {
          send: async (payload) => {
            sentEmails.push({ apiKey: this.apiKey, payload });
            if (mockResendResult instanceof Error) {
              throw mockResendResult;
            }
            return mockResendResult;
          },
        };
      }
    },
  },
};

require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    grade_levels: {
      findFirst: async ({ where }) => (where?.name ? { id: 1, name: where.name } : null),
    },
    boards: {
      findUnique: async ({ where }) => (where?.id ? { id: where.id, name: 'CBSE' } : null),
    },
    languages: {
      findUnique: async ({ where }) => (where?.id ? { id: where.id, name: 'English' } : null),
    },
    user_subjects: {
      createMany: async () => ({ count: 0 }),
    },
    subjects: {
      findMany: async () => [],
    },
    users: {
      findUnique: async ({ where }) => {
        return usersStore.find((u) => u.user_id === where.user_id) || null;
      },
      findFirst: async ({ where }) => {
        const matchUser = (u, cond) => {
          if (!cond) return false;
          if (cond.email?.equals) {
            return String(u.email || '').toLowerCase() === String(cond.email.equals).toLowerCase();
          }
          if (cond.guest_id?.equals) {
            return String(u.guest_id || '').toLowerCase() === String(cond.guest_id.equals).toLowerCase();
          }
          if (cond.phone?.in) {
            return cond.phone.in.includes(u.phone);
          }
          return false;
        };
        if (Array.isArray(where?.OR)) {
          return usersStore.find((u) => where.OR.some((cond) => matchUser(u, cond))) || null;
        }
        return usersStore.find((u) => matchUser(u, where)) || null;
      },
      create: async ({ data }) => {
        if (usersStore.some((u) => u.email.toLowerCase() === data.email.toLowerCase())) {
          const err = new Error('Unique email');
          err.code = 'P2002';
          err.meta = { target: ['email'] };
          throw err;
        }
        if (data.phone && usersStore.some((u) => u.phone === data.phone)) {
          const err = new Error('Unique phone');
          err.code = 'P2002';
          err.meta = { target: ['phone'] };
          throw err;
        }
        const created = {
          user_id: nextUserId++,
          name: data.name,
          email: data.email,
          phone: data.phone || null,
          guest_id: data.guest_id || null,
          preferred_language: data.preferred_language || null,
          second_language: data.second_language || null,
          created_at: new Date().toISOString(),
          num_chats: 0,
          num_lessons: 0,
        };
        usersStore.push(created);
        return created;
      },
      update: async ({ where, data }) => {
        const user = usersStore.find((u) => u.user_id === where.user_id);
        Object.assign(user, data);
        return user;
      },
    },
    learner_profiles: {
      upsert: async ({ where, update, create }) => {
        let lp = learnerProfilesStore.find((p) => p.user_id === where.user_id);
        if (lp) {
          Object.assign(lp, update);
        } else {
          lp = { id: learnerProfilesStore.length + 1, ...create };
          learnerProfilesStore.push(lp);
        }
        return lp;
      },
    },
  },
};

const signupRouter = require('./signup');
const { JWT_SECRET } = require('../../middleware/auth');

const app = express();
app.use(express.json());
app.use('/api/signup', signupRouter);

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/api/signup`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test.beforeEach(() => {
  usersStore = [];
  nextUserId = 200;
  sentEmails = [];
  mockResendResult = { data: { id: 're_msg_123' }, error: null };
  process.env.RESEND_API_KEY = 're_test_mock_key';
  process.env.RESEND_FROM_EMAIL = 'Cloop <vivek@cloopapp.com>';
  process.env.RESEND_REPLY_TO = 'vivek@cloopapp.com';
  process.env.SUPPORT_EMAIL = 'vivek@cloopapp.com';
});

test('POST /api/signup rejects missing or invalid email with 400', async () => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Aarav', email: 'not-an-email', phone: '9876543210' }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.field, 'email');
});

test('POST /api/signup rejects invalid phone with 400', async () => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Aarav', email: 'aarav@example.com', phone: '12345' }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.field, 'phone');
});

test('POST /api/signup creates user with real email, phone, guest_id, and emails Guest ID via Resend', async () => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '  Aarav Sharma  ',
      email: '  Aarav@Example.com ',
      phone: '+91 98765-43210',
      board: '1',
      grade_level: 'Grade 8',
    }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.ok(body.token);
  assert.match(body.guestId, /^GUEST-\d{5,6}$/);
  assert.equal(body.user.email, 'aarav@example.com');
  assert.equal(body.user.phone, '+919876543210');
  assert.equal(body.user.guest_id, body.guestId);
  assert.equal(body.emailSent, true);
  assert.equal(body.emailError, null);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].payload.from, 'Cloop <vivek@cloopapp.com>');
  assert.equal(sentEmails[0].payload.replyTo, 'vivek@cloopapp.com');
  assert.equal(sentEmails[0].payload.to, 'aarav@example.com');
  assert.ok(sentEmails[0].payload.html.includes('vivek@cloopapp.com'));
  assert.ok(sentEmails[0].payload.html.includes(body.guestId));
  assert.ok(sentEmails[0].payload.text.includes(body.guestId));
});

test('POST /api/signup returns 409 on duplicate email or normalized phone variant', async () => {
  usersStore.push({
    user_id: 1,
    name: 'Existing User',
    email: 'aarav@example.com',
    phone: '+919876543210',
    guest_id: 'GUEST-11111',
  });

  const dupEmail = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Other', email: 'AARAV@example.com', phone: '9999988888' }),
  });
  assert.equal(dupEmail.status, 409);

  const dupPhone = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Other', email: 'other@example.com', phone: '9876543210' }),
  });
  assert.equal(dupPhone.status, 409);
});

test('POST /api/signup succeeds even if Resend fails (non-blocking email delivery)', async () => {
  mockResendResult = { data: null, error: { message: 'Domain not verified' } };
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Riya', email: 'riya@example.com', phone: '9876500000' }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.guestId, /^GUEST-\d{5,6}$/);
  assert.equal(body.emailSent, false);
  assert.equal(body.emailError, 'Domain not verified');
});

test('POST /api/signup preserves legacy isEnglishApp quick signup without email/phone', async () => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'English Learner', isEnglishApp: true, skipCurriculumGeneration: true }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.guestId, /^GUEST-\d{5,6}$/);
  assert.equal(body.user.email, body.guestId);
  assert.equal(body.user.guest_id, body.guestId);
  assert.equal(body.emailSent, false);
  assert.equal(sentEmails.length, 0);
});

test('POST /api/signup with isEnglishApp + email/phone delivers Cloop English branded Guest ID email and stores second_language', async () => {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Neha',
      email: 'neha@example.com',
      phone: '+91 98111 22334',
      second_language: 'Marathi',
      isEnglishApp: true,
      skipCurriculumGeneration: true,
    }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.guestId, /^GUEST-\d{5,6}$/);
  assert.equal(body.user.email, 'neha@example.com');
  assert.equal(body.user.phone, '+919811122334');
  assert.equal(body.user.second_language, 'Marathi');
  assert.equal(learnerProfilesStore.find((p) => p.user_id === body.user.user_id)?.second_language, 'Marathi');
  assert.equal(body.emailSent, true);
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].payload.subject, /Cloop English/);
  assert.ok(sentEmails[0].payload.html.includes('https://english.cloopapp.com'));
  assert.ok(sentEmails[0].payload.html.includes(body.guestId));
});

test('POST /api/signup/resend-code resends Guest ID email and enforces cooldown', async () => {
  usersStore.push({
    user_id: 505,
    name: 'Kabir',
    email: 'kabir@example.com',
    phone: '9811122233',
    guest_id: 'GUEST-54321',
  });
  const token = jwt.sign({ user_id: 505 }, JWT_SECRET);

  const first = await fetch(`${baseUrl}/resend-code`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.emailSent, true);
  assert.equal(sentEmails.length, 1);
  assert.ok(sentEmails[0].payload.html.includes('GUEST-54321'));

  const second = await fetch(`${baseUrl}/resend-code`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(second.status, 429);
});
