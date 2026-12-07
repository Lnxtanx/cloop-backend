const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createPublicCurriculumRouter, slugUtils } = require('./public-curriculum');

function createMockPrisma() {
  const subjects = [
    {
      id: 1,
      board: 'Central Board of Secondary Education',
      grade: 'Class 8',
      name: 'Science',
      updated_at: new Date('2026-12-01T00:00:00Z'),
      chapters: [
        { id: 101, title: 'Force and Pressure', order: 1, created_at: new Date('2026-12-01T00:00:00Z') },
        { id: 102, title: 'Friction', order: 2, created_at: new Date('2026-12-01T00:00:00Z') },
      ],
    },
    {
      id: 2,
      board: 'Indian Certificate of Secondary Education',
      grade: 'Class 9',
      name: 'Mathematics',
      updated_at: new Date('2026-12-01T00:00:00Z'),
      chapters: [
        { id: 201, title: 'Quadratic Equations', order: 1, created_at: new Date('2026-12-01T00:00:00Z') },
      ],
    },
  ];

  const chapterById = {
    101: {
      id: 101,
      title: 'Force and Pressure',
      content: 'Force is a push or pull resulting from object interaction, while pressure is force per unit area.',
      order: 1,
      topics: [
        {
          id: 1001,
          title: 'What is Force?',
          order: 1,
          goals: [
            {
              id: 5001,
              title: 'Identify pushes and pulls',
              description: 'Students will explain everyday examples of push and pull forces.',
              order: 1,
            },
          ],
        },
      ],
    },
  };

  return {
    global_subjects: {
      findMany: async () => subjects,
    },
    global_chapters: {
      findUnique: async ({ where }) => chapterById[where.id] || null,
    },
  };
}

function requestJsonOrText(server, urlPath) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    http
      .get(`http://127.0.0.1:${addr.port}${urlPath}`, (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      })
      .on('error', reject);
  });
}

test('slugUtils normalizes board names and disambiguates duplicate chapter titles', () => {
  assert.equal(slugUtils.slugify('Force & Pressure'), 'force-and-pressure');
  assert.equal(slugUtils.normalizeBoardMeta('Indian Certificate of Secondary Education').slug, 'icse');
  const slugged = slugUtils.assignChapterSlugs([
    { id: 1, title: 'Revision' },
    { id: 2, title: 'Revision' },
    { id: 3, title: 'Motion' },
  ]);
  assert.deepEqual(
    slugged.map((x) => x.slug),
    ['revision-1', 'revision-2', 'motion']
  );
});

test('public curriculum endpoints serve catalog, chapter details, and valid XML sitemap without auth', async () => {
  const app = express();
  app.use('/api/public/curriculum', createPublicCurriculumRouter({ prisma: createMockPrisma() }));
  const server = app.listen(0);

  try {
    const catalogRes = await requestJsonOrText(server, '/api/public/curriculum');
    assert.equal(catalogRes.status, 200);
    const catalog = JSON.parse(catalogRes.body);
    assert.equal(catalog.stats.boards, 2);
    assert.equal(catalog.stats.chapters, 3);

    const chapterRes = await requestJsonOrText(
      server,
      '/api/public/curriculum/cbse/class-8/science/force-and-pressure'
    );
    assert.equal(chapterRes.status, 200);
    const chapterData = JSON.parse(chapterRes.body);
    assert.equal(chapterData.chapter.title, 'Force and Pressure');
    assert.equal(chapterData.chapter.topics[0].goals[0].knowledge_statement, undefined);
    assert.equal(chapterData.navigation.next.slug, 'friction');

    const sitemapRes = await requestJsonOrText(server, '/api/public/curriculum/sitemap.xml');
    assert.equal(sitemapRes.status, 200);
    assert.match(sitemapRes.headers['content-type'], /xml/);
    assert.match(sitemapRes.body, /<loc>https:\/\/learn\.cloopapp\.com\/curriculum\/cbse\/class-8\/science\/force-and-pressure<\/loc>/);
  } finally {
    server.close();
  }
});
