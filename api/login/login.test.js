const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

// 1. Stub prisma before requiring router so tests are 100% offline and deterministic
const prismaPath = require.resolve('../../lib/prisma');
let deletedUserId = null;
let updatedUserId = null;

const mockUsers = [
  {
    user_id: 101,
    name: 'Test Student',
    email: 'student@example.com',
    phone: '+919876543210',
    guest_id: 'GUEST-77777',
    created_at: new Date().toISOString(),
    num_chats: 5,
    num_lessons: 2,
  },
];

require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    notifications: {
      create: async () => ({}),
    },
    users: {
      findFirst: async ({ where }) => {
        const matches = (u, cond) => {
          if (!cond) return false;
          if (cond.user_id !== undefined) return u.user_id === cond.user_id;
          if (cond.guest_id?.equals) return String(u.guest_id || '').toLowerCase() === String(cond.guest_id.equals).toLowerCase();
          if (cond.email?.equals) return String(u.email || '').toLowerCase() === String(cond.email.equals).toLowerCase();
          if (cond.phone?.equals) return String(u.phone || '').toLowerCase() === String(cond.phone.equals).toLowerCase();
          if (Array.isArray(cond.phone?.in)) return cond.phone.in.includes(u.phone);
          return false;
        };
        if (Array.isArray(where?.OR)) {
          return mockUsers.find((u) => where.OR.some((c) => matches(u, c))) || null;
        }
        return null;
      },
      findUnique: async ({ where }) => {
        return mockUsers.find((u) => u.user_id === where.user_id) || null;
      },
      update: async ({ where, data }) => {
        updatedUserId = where.user_id;
        return { user_id: where.user_id, ...data };
      },
      delete: async ({ where }) => {
        deletedUserId = where.user_id;
        return { user_id: where.user_id };
      },
    },
  },
};

const loginRouter = require('./login');
const { JWT_SECRET } = require('../../middleware/auth');

const app = express();
app.use(express.json());
app.use('/api/login', loginRouter);

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/api/login`;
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
  deletedUserId = null;
  updatedUserId = null;
});

test('DELETE /api/login/users/:id without token returns 401 Access token required', async () => {
  const res = await fetch(`${baseUrl}/users/101`, { method: 'DELETE' });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'Access token required');
  assert.equal(deletedUserId, null, 'User must not be deleted');
});

test('GET /api/login/users/:id without token returns 401 Access token required', async () => {
  const res = await fetch(`${baseUrl}/users/101`, { method: 'GET' });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'Access token required');
});

test('PUT /api/login/users/:id without token returns 401 Access token required', async () => {
  const res = await fetch(`${baseUrl}/users/101`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Hacker' }),
  });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'Access token required');
  assert.equal(updatedUserId, null, 'User must not be updated');
});

test('DELETE /api/login/users/:id with token for different user returns 403 Forbidden', async () => {
  const tokenAttacker = jwt.sign({ user_id: 999 }, JWT_SECRET);
  const res = await fetch(`${baseUrl}/users/101`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${tokenAttacker}` },
  });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.ok(body.error.includes('Forbidden'));
  assert.equal(deletedUserId, null, 'Target user must not be deleted');
});

test('GET /api/login/users/:id with token for different user returns 403 Forbidden', async () => {
  const tokenAttacker = jwt.sign({ user_id: 999 }, JWT_SECRET);
  const res = await fetch(`${baseUrl}/users/101`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${tokenAttacker}` },
  });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.ok(body.error.includes('Forbidden'));
});

test('DELETE /api/login/users/:id with valid owner token successfully deletes account', async () => {
  const tokenOwner = jwt.sign({ user_id: 101 }, JWT_SECRET);
  const res = await fetch(`${baseUrl}/users/101`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${tokenOwner}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(deletedUserId, 101, 'Owner user 101 was successfully deleted');
});

test('POST /api/login logs in via guest_id, email, and normalized phone variants', async () => {
  for (const identifier of ['guest-77777', 'STUDENT@EXAMPLE.COM', '9876543210', '+91 98765-43210']) {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrPhone: identifier }),
    });
    assert.equal(res.status, 200, `Expected 200 for ${identifier}`);
    const body = await res.json();
    assert.equal(body.user.user_id, 101);
    assert.equal(body.user.guest_id, 'GUEST-77777');
    assert.equal(body.user.phone, '+919876543210');
  }
});

test('POST /api/login rejects partial substrings and avoids GUEST-<user_id> collision', async () => {
  for (const badInput of ['example.com', 'Test Student', '9876', 'GUEST-101']) {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrPhone: badInput }),
    });
    assert.equal(res.status, 401, `Expected 401 for unsafe lookup "${badInput}"`);
  }
});
