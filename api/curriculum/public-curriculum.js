/**
 * Public SEO Curriculum Catalog & Sitemap API
 *
 * Read-only, unauthenticated endpoints exposing structured syllabus metadata
 * (boards, classes, subjects, chapters, and high-level learning goals) for
 * public search-engine indexable pages and XML sitemap generation.
 */

const express = require('express');
const defaultPrisma = require('../../lib/prisma');
const {
  getBoardAliases,
  compareGradeNames,
  extractGradeNumber,
} = require('../../lib/curriculum-aliases');

const CACHE_TTL_MS = 5 * 60 * 1000;
const PUBLIC_SITE_ORIGIN = (process.env.PUBLIC_SITE_URL || 'https://learn.cloopapp.com').replace(/\/+$/, '');

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}

function normalizeBoardMeta(boardName) {
  const raw = String(boardName || '').trim();
  const lower = raw.toLowerCase();

  if (lower.includes('central board') || lower === 'cbse') {
    return { slug: 'cbse', shortName: 'CBSE', name: 'Central Board of Secondary Education (CBSE)' };
  }
  if (lower.includes('indian certificate') || lower === 'icse') {
    return { slug: 'icse', shortName: 'ICSE', name: 'Indian Certificate of Secondary Education (ICSE)' };
  }
  if (lower.includes('international baccalaureate') || lower === 'ib') {
    return { slug: 'ib', shortName: 'IB', name: 'International Baccalaureate (IB)' };
  }
  if (lower.includes('cambridge') || lower.includes('igcse') || lower.includes('international general')) {
    return { slug: 'igcse', shortName: 'IGCSE', name: 'Cambridge IGCSE' };
  }
  return { slug: slugify(raw), shortName: raw, name: raw };
}

function boardSlugToAliases(boardSlug) {
  const clean = slugify(boardSlug);
  const map = {
    cbse: getBoardAliases('CBSE'),
    icse: getBoardAliases('ICSE'),
    ib: getBoardAliases('IB'),
    igcse: getBoardAliases('IGCSE'),
  };
  return map[clean] || getBoardAliases(boardSlug);
}

function gradeSlugToAliases(gradeSlug) {
  const match = String(gradeSlug || '').match(/(\d+)/);
  if (match) {
    const n = match[1];
    return [`Class ${n}`, `Grade ${n}`, n];
  }
  return [String(gradeSlug || '').trim()];
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function assignChapterSlugs(chapters = []) {
  const counts = new Map();
  chapters.forEach((ch) => {
    const base = slugify(ch.title);
    counts.set(base, (counts.get(base) || 0) + 1);
  });

  return chapters.map((ch) => {
    const base = slugify(ch.title);
    const slug = (counts.get(base) || 0) > 1 ? `${base}-${ch.id}` : base;
    return {
      ...ch,
      slug,
    };
  });
}

function cleanSnippet(text, maxLen = 280) {
  const normalized = String(text || '')
    .replace(/[#*_`>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen).replace(/\s+\S*$/, '')}...`;
}

function createPublicCurriculumRouter(deps = {}) {
  const prisma = deps.prisma || defaultPrisma;
  const router = express.Router();

  let catalogCache = null;
  let catalogCachedAt = 0;

  async function loadCatalog() {
    if (!deps.prisma && catalogCache && Date.now() - catalogCachedAt < CACHE_TTL_MS) {
      return catalogCache;
    }

    const rawSubjects = await prisma.global_subjects.findMany({
      where: {
        chapters: { some: {} },
      },
      select: {
        id: true,
        board: true,
        grade: true,
        name: true,
        updated_at: true,
        chapters: {
          orderBy: [{ order: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            title: true,
            order: true,
            created_at: true,
          },
        },
      },
      orderBy: [{ board: 'asc' }, { grade: 'asc' }, { name: 'asc' }],
    });

    const enrichedSubjects = rawSubjects
      .filter((s) => Array.isArray(s.chapters) && s.chapters.length > 0)
      .map((s) => {
        const boardMeta = normalizeBoardMeta(s.board);
        const gradeSlug = slugify(s.grade);
        const subjectSlug = slugify(s.name);
        const chaptersWithSlugs = assignChapterSlugs(s.chapters).map((ch) => ({
          id: ch.id,
          title: ch.title,
          order: ch.order,
          slug: ch.slug,
          url: `/curriculum/${boardMeta.slug}/${gradeSlug}/${subjectSlug}/${ch.slug}`,
          lastmod: (ch.created_at || s.updated_at || new Date()).toISOString().slice(0, 10),
        }));

        return {
          id: s.id,
          board: s.board,
          board_slug: boardMeta.slug,
          board_short_name: boardMeta.shortName,
          board_display_name: boardMeta.name,
          grade: s.grade,
          grade_number: extractGradeNumber(s.grade),
          grade_slug: gradeSlug,
          name: s.name,
          slug: subjectSlug,
          url: `/curriculum/${boardMeta.slug}/${gradeSlug}/${subjectSlug}`,
          chapter_count: chaptersWithSlugs.length,
          chapters: chaptersWithSlugs,
          lastmod: (s.updated_at || new Date()).toISOString().slice(0, 10),
        };
      })
      .sort((a, b) => {
        if (a.board_slug !== b.board_slug) return a.board_slug.localeCompare(b.board_slug);
        const gDiff = compareGradeNames(a.grade, b.grade);
        if (gDiff !== 0) return gDiff;
        return a.name.localeCompare(b.name);
      });

    const boardMap = new Map();
    const gradeSet = new Set();

    for (const subj of enrichedSubjects) {
      gradeSet.add(subj.grade);
      if (!boardMap.has(subj.board_slug)) {
        boardMap.set(subj.board_slug, {
          slug: subj.board_slug,
          short_name: subj.board_short_name,
          name: subj.board_display_name,
          url: `/curriculum/${subj.board_slug}`,
          grades: new Map(),
          subject_count: 0,
          chapter_count: 0,
        });
      }
      const bEntry = boardMap.get(subj.board_slug);
      bEntry.subject_count += 1;
      bEntry.chapter_count += subj.chapter_count;

      if (!bEntry.grades.has(subj.grade_slug)) {
        bEntry.grades.set(subj.grade_slug, {
          grade: subj.grade,
          grade_slug: subj.grade_slug,
          grade_number: subj.grade_number,
          url: `/curriculum/${subj.board_slug}/${subj.grade_slug}`,
          subjects: [],
        });
      }
      bEntry.grades.get(subj.grade_slug).subjects.push({
        id: subj.id,
        name: subj.name,
        slug: subj.slug,
        url: subj.url,
        chapter_count: subj.chapter_count,
      });
    }

    const boards = Array.from(boardMap.values()).map((b) => ({
      slug: b.slug,
      short_name: b.short_name,
      name: b.name,
      url: b.url,
      subject_count: b.subject_count,
      chapter_count: b.chapter_count,
      grades: Array.from(b.grades.values()).sort((a, c) => compareGradeNames(a.grade, c.grade)),
    }));

    const result = {
      boards,
      grades: Array.from(gradeSet).sort(compareGradeNames),
      subjects: enrichedSubjects,
      stats: {
        boards: boards.length,
        subjects: enrichedSubjects.length,
        chapters: enrichedSubjects.reduce((sum, s) => sum + s.chapter_count, 0),
      },
    };

    if (!deps.prisma) {
      catalogCache = result;
      catalogCachedAt = Date.now();
    }
    return result;
  }

  function setPublicCacheHeaders(res, contentType = 'application/json') {
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    if (contentType) res.type(contentType);
  }

  function buildSitemapEntries(catalog) {
    const today = new Date().toISOString().slice(0, 10);
    const urls = [
      { loc: `${PUBLIC_SITE_ORIGIN}/`, changefreq: 'weekly', priority: '1.0', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/curriculum`, changefreq: 'weekly', priority: '0.9', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/about`, changefreq: 'monthly', priority: '0.8', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/support`, changefreq: 'monthly', priority: '0.6', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/contact`, changefreq: 'monthly', priority: '0.6', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/signup`, changefreq: 'monthly', priority: '0.7', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/privacy`, changefreq: 'yearly', priority: '0.3', lastmod: today },
      { loc: `${PUBLIC_SITE_ORIGIN}/terms`, changefreq: 'yearly', priority: '0.3', lastmod: today },
    ];

    for (const board of catalog.boards) {
      urls.push({
        loc: `${PUBLIC_SITE_ORIGIN}${board.url}`,
        changefreq: 'weekly',
        priority: '0.8',
        lastmod: today,
      });
      for (const grade of board.grades) {
        urls.push({
          loc: `${PUBLIC_SITE_ORIGIN}${grade.url}`,
          changefreq: 'weekly',
          priority: '0.8',
          lastmod: today,
        });
      }
    }

    for (const subj of catalog.subjects) {
      urls.push({
        loc: `${PUBLIC_SITE_ORIGIN}${subj.url}`,
        changefreq: 'weekly',
        priority: '0.8',
        lastmod: subj.lastmod || today,
      });
      for (const ch of subj.chapters) {
        urls.push({
          loc: `${PUBLIC_SITE_ORIGIN}${ch.url}`,
          changefreq: 'monthly',
          priority: '0.7',
          lastmod: ch.lastmod || today,
        });
      }
    }

    return urls;
  }

  router.get('/sitemap.xml', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      const entries = buildSitemapEntries(catalog);
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ...entries.map(
          (u) =>
            `  <url>\n    <loc>${escapeXml(u.loc)}</loc>\n    <lastmod>${escapeXml(u.lastmod)}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
        ),
        '</urlset>',
      ].join('\n');
      setPublicCacheHeaders(res, 'application/xml');
      return res.status(200).send(xml);
    } catch (err) {
      console.error('[public-curriculum] sitemap.xml error:', err);
      return res.status(500).send('Failed to generate sitemap');
    }
  });

  router.get('/sitemap-data', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      const entries = buildSitemapEntries(catalog);
      setPublicCacheHeaders(res);
      return res.json({ count: entries.length, stats: catalog.stats, entries });
    } catch (err) {
      console.error('[public-curriculum] sitemap-data error:', err);
      return res.status(500).json({ error: 'Failed to load sitemap data' });
    }
  });

  router.get('/', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      setPublicCacheHeaders(res);
      return res.json({
        boards: catalog.boards,
        grades: catalog.grades,
        stats: catalog.stats,
      });
    } catch (err) {
      console.error('[public-curriculum] index error:', err);
      return res.status(500).json({ error: 'Failed to load curriculum catalog' });
    }
  });

  router.get('/:boardSlug', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      const cleanBoardSlug = slugify(req.params.boardSlug);
      const boardAliasesLower = boardSlugToAliases(req.params.boardSlug).map((x) => x.toLowerCase());

      const board =
        catalog.boards.find(
          (b) => b.slug === cleanBoardSlug || boardAliasesLower.includes(b.name.toLowerCase()) || boardAliasesLower.includes(b.short_name.toLowerCase())
        ) || null;

      if (!board) {
        return res.status(404).json({ error: 'Board not found' });
      }

      setPublicCacheHeaders(res);
      return res.json({ board, stats: catalog.stats });
    } catch (err) {
      console.error('[public-curriculum] board error:', err);
      return res.status(500).json({ error: 'Failed to load board curriculum' });
    }
  });

  router.get('/:boardSlug/:gradeSlug', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      const cleanBoardSlug = slugify(req.params.boardSlug);
      const cleanGradeSlug = slugify(req.params.gradeSlug);
      const gradeAliasesLower = gradeSlugToAliases(req.params.gradeSlug).map((g) => g.toLowerCase());

      const subjects = catalog.subjects.filter(
        (s) =>
          s.board_slug === cleanBoardSlug &&
          (s.grade_slug === cleanGradeSlug || gradeAliasesLower.includes(s.grade.toLowerCase()))
      );

      if (!subjects.length) {
        return res.status(404).json({ error: 'Class curriculum not found' });
      }

      const first = subjects[0];
      setPublicCacheHeaders(res);
      return res.json({
        board: {
          slug: first.board_slug,
          short_name: first.board_short_name,
          name: first.board_display_name,
        },
        grade: first.grade,
        grade_slug: first.grade_slug,
        subjects: subjects.map((s) => ({
          id: s.id,
          name: s.name,
          slug: s.slug,
          url: s.url,
          chapter_count: s.chapter_count,
          chapters: s.chapters,
        })),
      });
    } catch (err) {
      console.error('[public-curriculum] grade error:', err);
      return res.status(500).json({ error: 'Failed to load class curriculum' });
    }
  });

  router.get('/:boardSlug/:gradeSlug/:subjectSlug', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      const cleanBoardSlug = slugify(req.params.boardSlug);
      const cleanGradeSlug = slugify(req.params.gradeSlug);
      const cleanSubjectSlug = slugify(req.params.subjectSlug);

      const subject = catalog.subjects.find(
        (s) => s.board_slug === cleanBoardSlug && s.grade_slug === cleanGradeSlug && s.slug === cleanSubjectSlug
      );

      if (!subject) {
        return res.status(404).json({ error: 'Subject curriculum not found' });
      }

      const siblingSubjects = catalog.subjects
        .filter((s) => s.board_slug === cleanBoardSlug && s.grade_slug === cleanGradeSlug)
        .map((s) => ({ name: s.name, slug: s.slug, url: s.url, chapter_count: s.chapter_count }));

      setPublicCacheHeaders(res);
      return res.json({
        board: {
          slug: subject.board_slug,
          short_name: subject.board_short_name,
          name: subject.board_display_name,
        },
        grade: subject.grade,
        grade_slug: subject.grade_slug,
        subject: {
          id: subject.id,
          name: subject.name,
          slug: subject.slug,
          url: subject.url,
          chapters: subject.chapters,
        },
        sibling_subjects: siblingSubjects,
      });
    } catch (err) {
      console.error('[public-curriculum] subject error:', err);
      return res.status(500).json({ error: 'Failed to load subject curriculum' });
    }
  });

  router.get('/:boardSlug/:gradeSlug/:subjectSlug/:chapterSlug', async (req, res) => {
    try {
      const catalog = await loadCatalog();
      const cleanBoardSlug = slugify(req.params.boardSlug);
      const cleanGradeSlug = slugify(req.params.gradeSlug);
      const cleanSubjectSlug = slugify(req.params.subjectSlug);
      const cleanChapterSlug = slugify(req.params.chapterSlug);

      const subject = catalog.subjects.find(
        (s) => s.board_slug === cleanBoardSlug && s.grade_slug === cleanGradeSlug && s.slug === cleanSubjectSlug
      );
      if (!subject) {
        return res.status(404).json({ error: 'Subject not found' });
      }

      const chIndex = subject.chapters.findIndex(
        (ch) =>
          ch.slug === cleanChapterSlug ||
          `${slugify(ch.title)}-${ch.id}` === cleanChapterSlug ||
          String(ch.id) === req.params.chapterSlug
      );

      if (chIndex === -1) {
        return res.status(404).json({ error: 'Chapter not found' });
      }

      const matchedChapter = subject.chapters[chIndex];
      const fullChapter = await prisma.global_chapters.findUnique({
        where: { id: matchedChapter.id },
        select: {
          id: true,
          title: true,
          content: true,
          order: true,
          topics: {
            orderBy: [{ order: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              title: true,
              order: true,
              goals: {
                orderBy: [{ order: 'asc' }, { id: 'asc' }],
                select: {
                  id: true,
                  title: true,
                  description: true,
                  order: true,
                },
              },
            },
          },
        },
      });

      if (!fullChapter) {
        return res.status(404).json({ error: 'Chapter not found' });
      }

      const prevChapter = chIndex > 0 ? subject.chapters[chIndex - 1] : null;
      const nextChapter = chIndex < subject.chapters.length - 1 ? subject.chapters[chIndex + 1] : null;

      setPublicCacheHeaders(res);
      return res.json({
        board: {
          slug: subject.board_slug,
          short_name: subject.board_short_name,
          name: subject.board_display_name,
        },
        grade: subject.grade,
        grade_slug: subject.grade_slug,
        subject: {
          id: subject.id,
          name: subject.name,
          slug: subject.slug,
          url: subject.url,
        },
        chapter: {
          id: fullChapter.id,
          title: fullChapter.title,
          slug: matchedChapter.slug,
          order: fullChapter.order,
          summary: cleanSnippet(fullChapter.content, 360),
          topics: (fullChapter.topics || []).map((t) => ({
            id: t.id,
            title: t.title,
            order: t.order,
            goals: (t.goals || []).map((g) => ({
              id: g.id,
              title: g.title,
              description: cleanSnippet(g.description, 220),
            })),
          })),
        },
        navigation: {
          prev: prevChapter,
          next: nextChapter,
        },
      });
    } catch (err) {
      console.error('[public-curriculum] chapter error:', err);
      return res.status(500).json({ error: 'Failed to load chapter curriculum' });
    }
  });

  return router;
}

const router = createPublicCurriculumRouter();
router.createPublicCurriculumRouter = createPublicCurriculumRouter;
router.slugUtils = {
  slugify,
  normalizeBoardMeta,
  boardSlugToAliases,
  gradeSlugToAliases,
  assignChapterSlugs,
};

module.exports = router;
